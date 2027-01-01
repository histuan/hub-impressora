import type { DatabaseSync } from "node:sqlite";
import {
  AppError,
  DEFAULT_BRAND_ID,
  getBrandProfile,
  isAdminRole,
  isMasterAdminRole,
  type BrandId,
  type ConfirmBedInput,
  type CreatePrinterInput,
  type PrinterConnectionConfig,
  type PrinterOperationalState,
  type PrinterProfile,
  type PrinterStatus,
  type SessionUser,
  type UpdatePrinterInput,
  type UserRole,
} from "@lapin/shared";
import { MarlinIpcAdapter } from "../adapters/marlin-ipc.adapter.js";
import { normalizeMoonrakerBaseUrl } from "../adapters/moonraker-protocol.js";
import { MoonrakerAdapter } from "../adapters/moonraker.adapter.js";
import type { MoonrakerPrintReading } from "../adapters/moonraker-print-ownership.js";
import type { AdapterRegistry } from "../adapters/registry.js";
import {
  computeBedConfirmExpiresAt,
  transitionToClearConfirmed,
  transitionToOccupied,
  transitionToUnknown,
} from "../core/bed-state.js";
import type { AuditEntry, AuditRepository } from "../db/audit.repo.js";
import {
  isSqliteUniqueConstraintError,
  withImmediateTransaction,
} from "../db/database.js";
import type { JobsRepository } from "../db/jobs.repo.js";
import type { PrintersRepository } from "../db/printers.repo.js";
import type { UsersRepository } from "../db/users.repo.js";
import type { HubEventBus } from "../events/event-bus.js";
import {
  externalPrintEvent,
  failedCancelEvent,
  type PrinterEventDelivery,
} from "./printer-event-delivery.js";

export interface PrinterWithStatus {
  profile: PrinterProfile;
  status: PrinterStatus;
  hasCamera: boolean;
}

export function sanitizePrinterProfile(
  profile: PrinterProfile,
  viewerRole: UserRole = "member",
): PrinterProfile {
  let safeConnection = profile.connectionConfig;
  if (safeConnection.type === "moonraker") {
    const { apiKey: _redacted, ...safeMoonraker } = safeConnection;
    safeConnection = safeMoonraker;
  }

  let safeCameraUrl = profile.cameraUrl;
  if (safeCameraUrl && !isAdminRole(viewerRole)) {
    // Strip any query string tokens from camera URLs when returning to non-admin users.
    try {
      const parsed = new URL(safeCameraUrl);
      parsed.search = "";
      parsed.hash = "";
      safeCameraUrl = parsed.toString();
    } catch {
      safeCameraUrl = null;
    }
  }

  return {
    ...profile,
    connectionConfig: safeConnection,
    cameraUrl: safeCameraUrl,
  };
}

export class PrinterService {
  private readonly externalEventVersions = new Map<string, number>();
  private readonly activeTransitionVersions = new Map<string, number>();
  private readonly offlineTransitionVersions = new Map<string, number>();
  private readonly lastObservedStates = new Map<string, PrinterOperationalState>();
  private readonly pendingOfflineBedRevocations = new Set<string>();
  /** What a K1 said about its last print when the bed was last confirmed, null if not asked. */
  private readonly confirmedPrintReadings = new Map<string, MoonrakerPrintReading | null>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly printersRepo: PrintersRepository,
    private readonly jobsRepo: JobsRepository,
    private readonly auditRepo: AuditRepository,
    private readonly registry: AdapterRegistry,
    private readonly eventBus: HubEventBus,
    private readonly printerLocks: Set<string>,
    private readonly usersRepo: UsersRepository,
    private readonly printerEvents: PrinterEventDelivery,
    private readonly bedConfirmTtlHours: number = 24,
    private readonly brand: BrandId = DEFAULT_BRAND_ID,
  ) {
    this.eventBus.subscribe((event) => {
      if (event.type !== "printer.status") {
        return;
      }
      this.observePrinterState(event.status.printerId, event.status.state);
    });
  }

  seedDefaultMockPrintersIfEmpty(): void {
    if (this.printersRepo.listAll().length > 0) {
      return;
    }

    const mockNames = getBrandProfile(this.brand).defaults.mockPrinters;

    this.printersRepo.create(
      {
        name: mockNames.k1MaxName,
        model: "Creality K1 Max",
        bedX: 300,
        bedY: 300,
        bedZ: 300,
        maxNozzleTemp: 300,
        maxBedTemp: 100,
        connectionConfig: {
          type: "mock",
          preset: "k1-max",
          speedMultiplier: 60,
        },
        cameraUrl: null,
        maintenanceMode: false,
      },
      "mock-k1-max",
    );

    this.printersRepo.create(
      {
        name: mockNames.ender3V2Name,
        model: "Creality Ender-3 V2",
        bedX: 220,
        bedY: 220,
        bedZ: 250,
        maxNozzleTemp: 250,
        maxBedTemp: 100,
        connectionConfig: {
          type: "mock",
          preset: "ender-3-v2",
          speedMultiplier: 60,
        },
        cameraUrl: null,
        maintenanceMode: false,
      },
      "mock-ender-3-v2",
    );
  }

  async listPrintersWithStatus(
    viewerRole: UserRole = "member",
  ): Promise<PrinterWithStatus[]> {
    const profiles = this.printersRepo.listAll();
    const resolved = await Promise.all(
      profiles.map(async (profile): Promise<PrinterWithStatus | null> => {
        const [status, probedHasCamera] = await Promise.all([
          this.safeGetStatus(profile),
          this.safeHasCamera(profile),
        ]);
        const fresh = this.printersRepo.findById(profile.id);
        if (!fresh) {
          return null;
        }
        const hadConfiguredCamera = Boolean(profile.cameraUrl?.trim());
        const hasConfiguredCamera = Boolean(fresh.cameraUrl?.trim());
        const hasCamera =
          hasConfiguredCamera ||
          (hadConfiguredCamera
            ? await this.safeHasCamera(fresh)
            : probedHasCamera);
        return {
          profile: this.presentProfile(fresh, viewerRole),
          status,
          hasCamera,
        };
      }),
    );
    return resolved.filter((item): item is PrinterWithStatus => item !== null);
  }

  async getPrinterWithStatus(
    printerId: string,
    viewerRole: UserRole = "member",
  ): Promise<PrinterWithStatus> {
    const profile = this.requirePrinter(printerId);
    const [status, probedHasCamera] = await Promise.all([
      this.safeGetStatus(profile),
      this.safeHasCamera(profile),
    ]);
    const fresh = this.printersRepo.findById(profile.id);
    if (!fresh) {
      throw new AppError("PRINTER_NOT_FOUND", 404, { printerId });
    }
    const hadConfiguredCamera = Boolean(profile.cameraUrl?.trim());
    const hasConfiguredCamera = Boolean(fresh.cameraUrl?.trim());
    const hasCamera =
      hasConfiguredCamera ||
      (hadConfiguredCamera
        ? await this.safeHasCamera(fresh)
        : probedHasCamera);
    return {
      profile: this.presentProfile(fresh, viewerRole),
      status,
      hasCamera,
    };
  }

  requirePrinter(printerId: string): PrinterProfile {
    const profile = this.printersRepo.findById(printerId);
    if (!profile) {
      throw new AppError("PRINTER_NOT_FOUND", 404, { printerId });
    }
    return profile;
  }

  async createPrinter(
    actor: SessionUser,
    input: CreatePrinterInput,
  ): Promise<PrinterProfile> {
    let created: PrinterProfile;
    try {
      created = this.printersRepo.create(input);
    } catch (err) {
      if (isSqliteUniqueConstraintError(err)) {
        throw new AppError("PRINTER_EXISTS", 409, { name: input.name });
      }
      throw err;
    }

    this.auditRepo.record({
      userId: actor.id,
      printerId: created.id,
      action: "printer.created",
      details: { name: created.name, adapterType: created.adapterType },
    });
    this.eventBus.emit({
      type: "printer.changed",
      printerId: created.id,
      action: "created",
    });
    return this.presentProfile(created, actor.role);
  }

  async updatePrinter(
    actor: SessionUser,
    printerId: string,
    patch: UpdatePrinterInput,
  ): Promise<PrinterProfile> {
    const existingPre = this.requirePrinter(printerId);

    // Allow harmless live toggles (maintenanceMode, cameraUrl) while printing,
    // but block changes to identity, connectionConfig, or physical limits during active jobs.
    const touchesLiveHardwareConfig =
      patch.name !== undefined ||
      patch.model !== undefined ||
      patch.connectionConfig !== undefined ||
      patch.bedX !== undefined ||
      patch.bedY !== undefined ||
      patch.bedZ !== undefined ||
      patch.maxNozzleTemp !== undefined ||
      patch.maxBedTemp !== undefined;

    if (touchesLiveHardwareConfig) {
      if (this.printerLocks.has(printerId)) {
        throw new AppError("PRINTER_BUSY", 409, { printerId });
      }
      this.printerLocks.add(printerId);
    }

    try {
      if (touchesLiveHardwareConfig) {
        await this.assertNotPrintingOrBusy(existingPre);
        // What this machine reported must not be saved later against another address.
        this.printerEvents.flush(printerId);
      }

      const { updated, bedResetToUnknown, sameMachine } = withImmediateTransaction(this.db, () => {
        this.assertFreshActor(actor, "admin");
        const existing = this.requirePrinter(printerId);
        if (
          touchesLiveHardwareConfig &&
          (existing.bedState === "printing" ||
            this.jobsRepo.findActiveForPrinter(printerId) !== null)
        ) {
          throw new AppError("PRINTER_BUSY", 409, { printerId });
        }

        // Preserve stored Moonraker apiKey ONLY when baseUrl origin+path has NOT changed
        // (prevents an admin from pointing baseUrl to an attacker host to exfiltrate write-only apiKey).
        let mergedPatch = patch;
        if (
          patch.connectionConfig?.type === "moonraker" &&
          patch.connectionConfig.apiKey === undefined &&
          existing.connectionConfig.type === "moonraker" &&
          existing.connectionConfig.apiKey !== undefined &&
          sameMoonrakerBaseUrl(
            patch.connectionConfig.baseUrl,
            existing.connectionConfig.baseUrl,
          )
        ) {
          mergedPatch = {
            ...patch,
            connectionConfig: {
              ...patch.connectionConfig,
              apiKey: existing.connectionConfig.apiKey,
            },
          };
        }

        let next: PrinterProfile | null;
        try {
          next = this.printersRepo.update(printerId, mergedPatch);
        } catch (err) {
          if (isSqliteUniqueConstraintError(err)) {
            throw new AppError("PRINTER_EXISTS", 409, { name: patch.name });
          }
          throw err;
        }
        if (!next) {
          throw new AppError("PRINTER_NOT_FOUND", 404, { printerId });
        }

        // Fail-closed: changing the physical hardware destination revokes any prior bed confirmation.
        const destinationChanged =
          patch.connectionConfig !== undefined &&
          hasPhysicalDestinationChanged(
            existing.connectionConfig,
            next.connectionConfig,
          );
        let finalProfile = next;
        let resetBed = false;
        if (
          destinationChanged &&
          (next.bedState !== "unknown" ||
            next.bedConfirmedBy !== null ||
            next.bedConfirmedAt !== null)
        ) {
          const unknown = transitionToUnknown();
          const savedBed = this.printersRepo.updateBedState(
            printerId,
            unknown.bedState,
            unknown.bedConfirmedBy,
            unknown.bedConfirmedAt,
          );
          if (savedBed) {
            finalProfile = savedBed;
            resetBed = true;
          }
        }

        this.auditRepo.record({
          userId: actor.id,
          printerId,
          action: "printer.updated",
          details: { maintenanceMode: finalProfile.maintenanceMode },
        });
        return {
          updated: finalProfile,
          bedResetToUnknown: resetBed,
          sameMachine: !destinationChanged,
        };
      });

      const adapterNeedsReset =
        patch.connectionConfig !== undefined ||
        patch.name !== undefined ||
        patch.bedX !== undefined ||
        patch.bedY !== undefined ||
        patch.bedZ !== undefined;

      const marlinRegistrationChanged =
        existingPre.connectionConfig.type === "marlin-serial" &&
        patch.connectionConfig !== undefined &&
        (patch.connectionConfig.type !== "marlin-serial" ||
          patch.connectionConfig.daemonUrl !==
            existingPre.connectionConfig.daemonUrl ||
          patch.connectionConfig.devicePath !==
            existingPre.connectionConfig.devicePath ||
          patch.connectionConfig.baudRate !==
            existingPre.connectionConfig.baudRate);
      if (marlinRegistrationChanged) {
        await this.unregisterMarlinPrinterBestEffort(existingPre);
      }

      if (adapterNeedsReset) {
        await this.registry.remove(printerId, { sameMachine });
      } else if (patch.cameraUrl !== undefined) {
        const existingAdapter = this.registry.get(printerId);
        if (existingAdapter instanceof MoonrakerAdapter) {
          existingAdapter.setFallbackCameraUrl(updated.cameraUrl);
        } else if (existingAdapter instanceof MarlinIpcAdapter) {
          existingAdapter.setCameraUrl(updated.cameraUrl);
        }
      }

      if (bedResetToUnknown) {
        this.lastObservedStates.delete(printerId);
        this.pendingOfflineBedRevocations.delete(printerId);
        this.eventBus.emit({
          type: "printer.bed_state",
          printerId,
          bedState: updated.bedState,
          bedConfirmedBy: updated.bedConfirmedBy,
          bedConfirmedAt: updated.bedConfirmedAt,
          bedConfirmExpiresAt: this.computeExpiresAt(updated),
        });
      }

      this.eventBus.emit({
        type: "printer.changed",
        printerId,
        action: "updated",
      });

      return this.presentProfile(updated, actor.role);
    } finally {
      if (touchesLiveHardwareConfig) {
        this.printerLocks.delete(printerId);
      }
    }
  }

  async deletePrinter(actor: SessionUser, printerId: string): Promise<void> {
    if (!isMasterAdminRole(actor.role)) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Only a master admin can delete printers",
      });
    }
    const existing = this.requirePrinter(printerId);
    if (this.printerLocks.has(printerId)) {
      throw new AppError("PRINTER_BUSY", 409, { printerId });
    }
    this.printerLocks.add(printerId);
    try {
      await this.assertNotPrintingOrBusy(existing);

      withImmediateTransaction(this.db, () => {
        this.assertFreshActor(actor, "master_admin");
        const fresh = this.requirePrinter(printerId);
        if (
          fresh.bedState === "printing" ||
          this.jobsRepo.findActiveForPrinter(printerId) !== null
        ) {
          throw new AppError("PRINTER_BUSY", 409, { printerId });
        }
        this.printersRepo.delete(printerId);
        this.auditRepo.record({
          userId: actor.id,
          printerId,
          action: "printer.deleted",
          details: { name: fresh.name },
        });
      });

      if (existing.adapterType === "marlin-serial") {
        await this.unregisterMarlinPrinterBestEffort(existing);
      }
      await this.registry.remove(printerId);
      this.externalEventVersions.delete(printerId);
      this.activeTransitionVersions.delete(printerId);
      this.offlineTransitionVersions.delete(printerId);
      this.lastObservedStates.delete(printerId);
      this.pendingOfflineBedRevocations.delete(printerId);
      this.confirmedPrintReadings.delete(printerId);
      this.eventBus.clearPrinterStatusRev(printerId);
      this.eventBus.emit({
        type: "printer.changed",
        printerId,
        action: "deleted",
      });
    } finally {
      this.printerLocks.delete(printerId);
    }
  }

  async confirmBedClear(
    actor: SessionUser,
    printerId: string,
    input: ConfirmBedInput,
  ): Promise<PrinterProfile> {
    const profile = this.requirePrinter(printerId);
    if (this.printerLocks.has(printerId)) {
      throw new AppError("PRINTER_BUSY", 409, { printerId });
    }
    this.printerLocks.add(printerId);
    try {
      // Saved after the confirmation, an earlier event would take it back.
      this.printerEvents.flush(printerId);
      const externalVersionBefore = this.externalEventVersions.get(printerId) ?? 0;
      const activeVersionBefore = this.activeTransitionVersions.get(printerId) ?? 0;
      const offlineVersionBefore = this.offlineTransitionVersions.get(printerId) ?? 0;
      const sawPrint = () =>
        (this.externalEventVersions.get(printerId) ?? 0) !== externalVersionBefore ||
        (this.activeTransitionVersions.get(printerId) ?? 0) !== activeVersionBefore;

      const status = await this.assertNotPrintingOrBusy(profile);
      if (input.mode === "remote_camera" && status.state === "offline") {
        throw new AppError("PRINTER_OFFLINE", 503, {
          printerId,
          reason: "Cannot confirm bed remotely while printer is offline",
        });
      }
      // A print seen by now refuses the confirmation below, so there is nothing left to ask.
      const adapter = this.registry.getOrCreate(profile);
      const printReading =
        adapter instanceof MoonrakerAdapter && !sawPrint()
          ? await adapter.checkNothingIsPrinting({ personAtPrinter: input.mode === "local" })
          : null;

      const { updated, offlineTransitioned } = withImmediateTransaction(this.db, () => {
        this.assertFreshActor(actor);
        const fresh = this.requirePrinter(printerId);
        const sawOfflineTransition =
          (this.offlineTransitionVersions.get(printerId) ?? 0) !== offlineVersionBefore;

        if (
          fresh.bedState === "printing" ||
          this.jobsRepo.findActiveForPrinter(printerId) !== null ||
          sawPrint()
        ) {
          throw new AppError("PRINTER_BUSY", 409, { printerId });
        }
        if (input.mode === "remote_camera" && sawOfflineTransition) {
          throw new AppError("PRINTER_OFFLINE", 503, {
            printerId,
            reason: "Cannot confirm bed remotely while printer is offline",
          });
        }

        const nowIso = new Date().toISOString();
        const next = transitionToClearConfirmed(actor.displayName, nowIso);
        const saved = this.printersRepo.updateBedState(
          printerId,
          next.bedState,
          next.bedConfirmedBy,
          next.bedConfirmedAt,
        );
        if (!saved) {
          throw new AppError("PRINTER_NOT_FOUND", 404, { printerId });
        }

        this.auditRepo.record({
          userId: actor.id,
          printerId,
          action: "bed.confirmed_clear",
          details: { mode: input.mode, confirmedBy: actor.displayName },
        });
        return { updated: saved, offlineTransitioned: sawOfflineTransition };
      });

      this.confirmedPrintReadings.set(printerId, printReading);
      this.pendingOfflineBedRevocations.delete(printerId);
      this.lastObservedStates.set(
        printerId,
        offlineTransitioned ? "offline" : status.state,
      );

      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: updated.bedState,
        bedConfirmedBy: updated.bedConfirmedBy,
        bedConfirmedAt: updated.bedConfirmedAt,
        bedConfirmExpiresAt: this.computeExpiresAt(updated),
      });

      return this.presentProfile(updated, actor.role);
    } finally {
      this.printerLocks.delete(printerId);
    }
  }

  /** Null if the printer was not asked at the last confirmation, as when it is out of reach. */
  getConfirmedPrintReading(printerId: string): MoonrakerPrintReading | null {
    return this.confirmedPrintReadings.get(printerId) ?? null;
  }

  setQueuePaused(
    actor: SessionUser,
    printerId: string,
    paused: boolean,
  ): PrinterProfile {
    const updated = withImmediateTransaction(this.db, () => {
      this.assertFreshActor(actor, "admin");
      this.requirePrinter(printerId);
      const saved = this.printersRepo.updateQueuePaused(printerId, paused);
      if (!saved) {
        throw new AppError("PRINTER_NOT_FOUND", 404, { printerId });
      }
      this.auditRepo.record({
        userId: actor.id,
        printerId,
        action: paused ? "queue.paused" : "queue.resumed",
        details: { paused },
      });
      return saved;
    });

    this.eventBus.emit({
      type: "printer.changed",
      printerId,
      action: "updated",
    });
    this.eventBus.emit({
      type: "queue.updated",
      action: "pause_changed",
      printerId,
    });
    return this.presentProfile(updated, actor.role);
  }

  async resetPrinterError(
    actor: SessionUser,
    printerId: string,
  ): Promise<PrinterWithStatus> {
    const profile = this.requirePrinter(printerId);
    if (this.printerLocks.has(printerId)) {
      throw new AppError("PRINTER_BUSY", 409, { printerId });
    }
    this.printerLocks.add(printerId);
    try {
      withImmediateTransaction(this.db, () => {
        this.assertFreshActor(actor);
        const fresh = this.requirePrinter(printerId);
        if (
          fresh.bedState === "printing" ||
          this.jobsRepo.findActiveForPrinter(printerId) !== null
        ) {
          throw new AppError("PRINTER_BUSY", 409, { printerId });
        }
      });

      const adapter = this.registry.getOrCreate(profile);
      if (!adapter.resetError) {
        throw new AppError("VALIDATION_ERROR", 400, {
          reason: "Printer adapter does not support remote error reset",
        });
      }
      await adapter.resetError();

      this.auditRepo.record({
        userId: actor.id,
        printerId,
        action: "printer.error_cleared",
        details: { clearedBy: actor.displayName },
      });

      return await this.getPrinterWithStatus(printerId, actor.role);
    } finally {
      this.printerLocks.delete(printerId);
    }
  }

  handleExternalPrintDetected(printerId: string, filename: string): void {
    this.externalEventVersions.set(
      printerId,
      (this.externalEventVersions.get(printerId) ?? 0) + 1,
    );
    this.printerEvents.deliver(printerId, externalPrintEvent(filename), () =>
      this.recordExternalPrint(printerId, filename),
    );
  }

  private recordExternalPrint(printerId: string, filename: string): void {
    const updated = withImmediateTransaction(this.db, () => {
      const next = transitionToOccupied();
      const saved = this.printersRepo.updateBedState(
        printerId,
        next.bedState,
        next.bedConfirmedBy,
        next.bedConfirmedAt,
      );
      if (saved) {
        this.auditRepo.record({
          userId: null,
          printerId,
          action: "printer.external_print_detected",
          details: { filename },
        });
      }
      return saved;
    });
    if (!updated) return;

    this.eventBus.emit({
      type: "printer.bed_state",
      printerId,
      bedState: updated.bedState,
      bedConfirmedBy: updated.bedConfirmedBy,
      bedConfirmedAt: updated.bedConfirmedAt,
      bedConfirmExpiresAt: this.computeExpiresAt(updated),
    });
  }

  /**
   * For a cancel that failed while the Hub had no job on the printer. The machine may have
   * stopped a print that the Hub never saw, and the adapter can take the end of that print for
   * the echo of the cancel and report nothing. A bed confirmed before it is no longer known clear.
   */
  revokeBedAfterFailedCancel(printerId: string, userId: string): void {
    this.printerEvents.deliver(printerId, failedCancelEvent, () =>
      this.revokeClearConfirmed(printerId, {
        userId,
        action: "bed.revoked_cancel_failed",
        details: { reason: "cancel_not_confirmed" },
      }),
    );
  }

  /**
   * Fail-closed retry hook invoked before authorizing a new print: if SQLite refused the end
   * of a print, an external print or an offline transition (I04), saves it now and propagates
   * any persistent DB error so a print can never start on a bed that only looks clear.
   */
  flushUnsavedReports(printerId: string): void {
    this.printerEvents.flush(printerId);
    if (!this.pendingOfflineBedRevocations.has(printerId)) {
      return;
    }
    this.revokeClearConfirmedOnOffline(printerId);
    this.pendingOfflineBedRevocations.delete(printerId);
  }

  /**
   * The profile to show or to plan the queue with. While SQLite refuses something the printer
   * reported, a saved `clear_confirmed` is out of date, so the bed reads `unknown`. It only
   * reads, so one printer that cannot be saved never fails the answer about the others.
   */
  withTrustedBed(profile: PrinterProfile): PrinterProfile {
    const outOfDate =
      profile.bedState === "clear_confirmed" &&
      (this.printerEvents.has(profile.id) ||
        this.pendingOfflineBedRevocations.has(profile.id));
    return outOfDate ? { ...profile, ...transitionToUnknown() } : profile;
  }

  /**
   * Records an offline observation detected outside the event bus (e.g. direct
   * `adapter.getStatus()` failure in `PrintService.startUploadedPrint()`) so
   * `clear_confirmed` is revoked fail-closed (I04).
   */
  recordOfflineObservation(printerId: string): void {
    this.observePrinterState(printerId, "offline");
  }

  private observePrinterState(
    printerId: string,
    state: PrinterOperationalState,
  ): void {
    const prevState = this.lastObservedStates.get(printerId);
    if (state !== "offline" && this.pendingOfflineBedRevocations.has(printerId)) {
      this.tryRevokeClearConfirmedOnOffline(printerId);
    }
    if (state === "printing" || state === "heating" || state === "paused") {
      this.lastObservedStates.set(printerId, state);
      this.activeTransitionVersions.set(
        printerId,
        (this.activeTransitionVersions.get(printerId) ?? 0) + 1,
      );
      return;
    }
    if (state === "offline") {
      this.offlineTransitionVersions.set(
        printerId,
        (this.offlineTransitionVersions.get(printerId) ?? 0) + 1,
      );
      if (
        prevState !== "offline" ||
        this.pendingOfflineBedRevocations.has(printerId)
      ) {
        this.tryRevokeClearConfirmedOnOffline(printerId);
        // Only record lastObservedStates="offline" once revocation succeeded so
        // a transient SQLite failure never suppresses future retries (I04).
        if (!this.pendingOfflineBedRevocations.has(printerId)) {
          this.lastObservedStates.set(printerId, "offline");
        }
        return;
      }
      this.lastObservedStates.set(printerId, "offline");
      return;
    }

    this.lastObservedStates.set(printerId, state);
  }

  private tryRevokeClearConfirmedOnOffline(printerId: string): void {
    this.pendingOfflineBedRevocations.add(printerId);
    try {
      this.revokeClearConfirmedOnOffline(printerId);
      this.pendingOfflineBedRevocations.delete(printerId);
    } catch (err) {
      console.error(
        `[printer-service] Failed to revoke clear_confirmed on offline for ${printerId}; keeping pending for retry`,
        err,
      );
    }
  }

  private revokeClearConfirmedOnOffline(printerId: string): void {
    // Fail-closed on runtime disconnect: an unmonitored offline gap can hide a full
    // external/SD print, so any idle `clear_confirmed` bed lock must be revoked to `unknown`.
    this.revokeClearConfirmed(printerId, {
      userId: null,
      action: "bed.revoked_offline",
      details: { reason: "printer_went_offline" },
    });
  }

  /** Active jobs (`printing`) and `occupied` states are preserved untouched. */
  private revokeClearConfirmed(
    printerId: string,
    audit: { userId: string | null; action: string; details: Record<string, unknown> },
  ): void {
    const revoked = withImmediateTransaction(this.db, () => {
      const fresh = this.printersRepo.findById(printerId);
      if (!fresh || fresh.bedState !== "clear_confirmed") {
        return null;
      }
      if (this.jobsRepo.findActiveForPrinter(printerId) !== null) {
        return null;
      }
      const unknown = transitionToUnknown();
      const saved = this.printersRepo.updateBedState(
        printerId,
        unknown.bedState,
        unknown.bedConfirmedBy,
        unknown.bedConfirmedAt,
      );
      if (!saved) {
        return null;
      }
      this.auditRepo.record({ printerId, ...audit });
      return saved;
    });

    if (revoked) {
      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: revoked.bedState,
        bedConfirmedBy: revoked.bedConfirmedBy,
        bedConfirmedAt: revoked.bedConfirmedAt,
        bedConfirmExpiresAt: this.computeExpiresAt(revoked),
      });
    }
  }

  getAuditLog(
    printerId: string,
    limit = 50,
    viewerRole: UserRole = "member",
  ): AuditEntry[] {
    if (!isAdminRole(viewerRole)) {
      this.requirePrinter(printerId);
    }
    return this.auditRepo.listRecent(limit, printerId);
  }

  private async assertNotPrintingOrBusy(
    profile: PrinterProfile,
  ): Promise<PrinterStatus> {
    if (this.jobsRepo.findActiveForPrinter(profile.id) !== null) {
      throw new AppError("PRINTER_BUSY", 409, { printerId: profile.id });
    }
    const status = await this.safeGetStatus(profile);
    if (
      status.state === "printing" ||
      status.state === "heating" ||
      status.state === "paused"
    ) {
      throw new AppError("PRINTER_BUSY", 409, { state: status.state });
    }
    return status;
  }

  private assertFreshActor(
    actor: SessionUser,
    requiredRole?: "admin" | "master_admin",
  ): void {
    if (!this.usersRepo) return;
    const fresh = this.usersRepo.findById(actor.id);
    if (!fresh || !fresh.active) {
      throw new AppError("UNAUTHORIZED", 401);
    }
    if (requiredRole === "master_admin" && !isMasterAdminRole(fresh.role)) {
      throw new AppError("FORBIDDEN", 403);
    }
    if (requiredRole === "admin" && !isAdminRole(fresh.role)) {
      throw new AppError("FORBIDDEN", 403);
    }
  }

  private async safeHasCamera(profile: PrinterProfile): Promise<boolean> {
    if (profile.cameraUrl !== null && profile.cameraUrl.trim().length > 0) {
      return true;
    }
    try {
      const adapter = this.registry.getOrCreate(profile);
      const source = await adapter.getCameraSource();
      // Match CameraProxyService.getSnapshot, which requires an actual snapshotUrl.
      return Boolean(source?.snapshotUrl);
    } catch {
      return false;
    }
  }

  private async unregisterMarlinPrinterBestEffort(
    profile: PrinterProfile,
  ): Promise<void> {
    if (profile.connectionConfig.type !== "marlin-serial") {
      return;
    }
    let detached: MarlinIpcAdapter | null = null;
    try {
      const cached = this.registry.get(profile.id);
      if (cached instanceof MarlinIpcAdapter) {
        await cached.unregisterFromDaemon();
        return;
      }
      const created = this.registry.createDetachedAdapter(profile);
      if (created instanceof MarlinIpcAdapter) {
        detached = created;
        await detached.unregisterFromDaemon();
      } else {
        await created.dispose();
      }
    } catch {
      // Best-effort cleanup; never fail admin delete/update if daemon is temporarily offline.
    } finally {
      if (detached) {
        await detached.dispose();
      }
    }
  }

  private computeExpiresAt(profile: PrinterProfile): string | null {
    return computeBedConfirmExpiresAt(
      {
        bedState: profile.bedState,
        bedConfirmedBy: profile.bedConfirmedBy,
        bedConfirmedAt: profile.bedConfirmedAt,
      },
      this.bedConfirmTtlHours,
    );
  }

  private presentProfile(
    saved: PrinterProfile,
    viewerRole: UserRole,
  ): PrinterProfile {
    const profile = this.withTrustedBed(saved);
    return {
      ...sanitizePrinterProfile(profile, viewerRole),
      bedConfirmExpiresAt: this.computeExpiresAt(profile),
    };
  }

  private async safeGetStatus(profile: PrinterProfile): Promise<PrinterStatus> {
    const offlineVersionBefore =
      this.offlineTransitionVersions.get(profile.id) ?? 0;
    try {
      const adapter = this.registry.getOrCreate(profile);
      const status = await adapter.getStatus();
      if (
        status.state === "offline" ||
        (this.offlineTransitionVersions.get(profile.id) ?? 0) ===
          offlineVersionBefore
      ) {
        this.observePrinterState(profile.id, status.state);
      }
      return this.eventBus.stampPrinterStatus(status);
    } catch {
      this.observePrinterState(profile.id, "offline");
      return this.eventBus.stampPrinterStatus({
        printerId: profile.id,
        state: "offline",
        temperatures: {
          nozzleCurrent: 0,
          nozzleTarget: 0,
          bedCurrent: 0,
          bedTarget: 0,
        },
        temperaturesAvailable: false,
        temperaturesUpdatedAt: null,
        nozzleTempAvailable: false,
        bedTempAvailable: false,
        nozzleTempUpdatedAt: null,
        bedTempUpdatedAt: null,
        progress: 0,
        currentFilename: null,
        printDurationSec: 0,
        estimatedTotalSec: null,
        message: null,
        updatedAt: new Date().toISOString(),
      });
    }
  }
}

function sameMoonrakerBaseUrl(a: string, b: string): boolean {
  try {
    return (
      normalizeMoonrakerBaseUrl(a).href === normalizeMoonrakerBaseUrl(b).href
    );
  } catch {
    return false;
  }
}

function sameOptionalUrl(a: string | undefined, b: string | undefined): boolean {
  const normA = a?.trim() ?? "";
  const normB = b?.trim() ?? "";
  if (normA === normB) return true;
  if (!normA || !normB) return false;
  try {
    return new URL(normA).href === new URL(normB).href;
  } catch {
    return normA === normB;
  }
}

function hasPhysicalDestinationChanged(
  prev: PrinterConnectionConfig,
  next: PrinterConnectionConfig,
): boolean {
  if (prev.type !== next.type) {
    return true;
  }
  if (prev.type === "moonraker" && next.type === "moonraker") {
    return !sameMoonrakerBaseUrl(prev.baseUrl, next.baseUrl);
  }
  if (prev.type === "marlin-serial" && next.type === "marlin-serial") {
    return (
      prev.devicePath !== next.devicePath ||
      !sameOptionalUrl(prev.daemonUrl, next.daemonUrl)
    );
  }
  return false;
}
