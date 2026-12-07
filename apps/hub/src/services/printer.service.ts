import type { DatabaseSync } from "node:sqlite";
import {
  AppError,
  isAdminRole,
  isMasterAdminRole,
  type ConfirmBedInput,
  type CreatePrinterInput,
  type PrinterProfile,
  type PrinterStatus,
  type SessionUser,
  type UpdatePrinterInput,
  type UserRole,
} from "@lapin/shared";
import { MarlinIpcAdapter } from "../adapters/marlin-ipc.adapter.js";
import { normalizeMoonrakerBaseUrl } from "../adapters/moonraker-protocol.js";
import { MoonrakerAdapter } from "../adapters/moonraker.adapter.js";
import type { AdapterRegistry } from "../adapters/registry.js";
import {
  transitionToClearConfirmed,
  transitionToOccupied,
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
  constructor(
    private readonly db: DatabaseSync,
    private readonly printersRepo: PrintersRepository,
    private readonly jobsRepo: JobsRepository,
    private readonly auditRepo: AuditRepository,
    private readonly registry: AdapterRegistry,
    private readonly eventBus: HubEventBus,
    private readonly printerLocks: Set<string>,
    private readonly usersRepo?: UsersRepository,
  ) {}

  seedDefaultMockPrintersIfEmpty(): void {
    if (this.printersRepo.listAll().length > 0) {
      return;
    }

    this.printersRepo.create(
      {
        name: "LAPIN K1 Max (Simulada)",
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
        name: "LAPIN Ender-3 V2 (Simulada)",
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
    return Promise.all(
      profiles.map(async (profile) => ({
        profile: sanitizePrinterProfile(profile, viewerRole),
        status: await this.safeGetStatus(profile),
        hasCamera: await this.safeHasCamera(profile),
      })),
    );
  }

  async getPrinterWithStatus(
    printerId: string,
    viewerRole: UserRole = "member",
  ): Promise<PrinterWithStatus> {
    const profile = this.requirePrinter(printerId);
    const status = await this.safeGetStatus(profile);
    const hasCamera = await this.safeHasCamera(profile);
    return {
      profile: sanitizePrinterProfile(profile, viewerRole),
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
    return sanitizePrinterProfile(created, actor.role);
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
      }

      const updated = withImmediateTransaction(this.db, () => {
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

        this.auditRepo.record({
          userId: actor.id,
          printerId,
          action: "printer.updated",
          details: { maintenanceMode: next.maintenanceMode },
        });
        return next;
      });

      const adapterNeedsReset =
        patch.connectionConfig !== undefined ||
        patch.name !== undefined ||
        patch.bedX !== undefined ||
        patch.bedY !== undefined ||
        patch.bedZ !== undefined;

      const marlinDaemonChanged =
        existingPre.connectionConfig.type === "marlin-serial" &&
        patch.connectionConfig !== undefined &&
        (patch.connectionConfig.type !== "marlin-serial" ||
          patch.connectionConfig.daemonUrl !==
            existingPre.connectionConfig.daemonUrl);
      if (marlinDaemonChanged) {
        await this.unregisterMarlinPrinterBestEffort(existingPre);
      }

      if (adapterNeedsReset) {
        await this.registry.remove(printerId);
      } else if (patch.cameraUrl !== undefined) {
        const existingAdapter = this.registry.get(printerId);
        if (existingAdapter instanceof MoonrakerAdapter) {
          existingAdapter.setFallbackCameraUrl(updated.cameraUrl);
        } else if (existingAdapter instanceof MarlinIpcAdapter) {
          existingAdapter.setCameraUrl(updated.cameraUrl);
        }
      }

      this.eventBus.emit({
        type: "printer.changed",
        printerId,
        action: "updated",
      });

      return sanitizePrinterProfile(updated, actor.role);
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
      await this.assertNotPrintingOrBusy(profile);

      const updated = withImmediateTransaction(this.db, () => {
        this.assertFreshActor(actor);
        const fresh = this.requirePrinter(printerId);
        if (
          fresh.bedState === "printing" ||
          this.jobsRepo.findActiveForPrinter(printerId) !== null
        ) {
          throw new AppError("PRINTER_BUSY", 409, { printerId });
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
        return saved;
      });

      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: updated.bedState,
        bedConfirmedBy: updated.bedConfirmedBy,
        bedConfirmedAt: updated.bedConfirmedAt,
      });

      return sanitizePrinterProfile(updated, actor.role);
    } finally {
      this.printerLocks.delete(printerId);
    }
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
    const next = transitionToOccupied();
    const updated = this.printersRepo.updateBedState(
      printerId,
      next.bedState,
      next.bedConfirmedBy,
      next.bedConfirmedAt,
    );
    if (!updated) return;

    this.auditRepo.record({
      userId: null,
      printerId,
      action: "printer.external_print_detected",
      details: { filename },
    });

    this.eventBus.emit({
      type: "printer.bed_state",
      printerId,
      bedState: updated.bedState,
      bedConfirmedBy: updated.bedConfirmedBy,
      bedConfirmedAt: updated.bedConfirmedAt,
    });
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

  private async assertNotPrintingOrBusy(profile: PrinterProfile): Promise<void> {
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
    try {
      const adapter = this.registry.getOrCreate(profile);
      if (adapter instanceof MarlinIpcAdapter) {
        await adapter.unregisterFromDaemon();
      }
    } catch {
      // Best-effort cleanup; never fail admin delete/update if daemon is temporarily offline.
    }
  }

  private async safeGetStatus(profile: PrinterProfile): Promise<PrinterStatus> {
    try {
      const adapter = this.registry.getOrCreate(profile);
      return await adapter.getStatus();
    } catch {
      return {
        printerId: profile.id,
        state: "offline",
        temperatures: {
          nozzleCurrent: 0,
          nozzleTarget: 0,
          bedCurrent: 0,
          bedTarget: 0,
        },
        progress: 0,
        currentFilename: null,
        printDurationSec: 0,
        estimatedTotalSec: null,
        message: null,
        updatedAt: new Date().toISOString(),
      };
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
