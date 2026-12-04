import {
  AppError,
  type ConfirmBedInput,
  type CreatePrinterInput,
  type PrinterProfile,
  type PrinterStatus,
  type SessionUser,
  type UpdatePrinterInput,
} from "@lapam/shared";
import type { AdapterRegistry } from "../adapters/registry.js";
import {
  transitionToClearConfirmed,
  transitionToOccupied,
} from "../core/bed-state.js";
import type { AuditEntry, AuditRepository } from "../db/audit.repo.js";
import type { PrintersRepository } from "../db/printers.repo.js";
import type { HubEventBus } from "../events/event-bus.js";

export interface PrinterWithStatus {
  profile: PrinterProfile;
  status: PrinterStatus;
}

export class PrinterService {
  constructor(
    private readonly printersRepo: PrintersRepository,
    private readonly auditRepo: AuditRepository,
    private readonly registry: AdapterRegistry,
    private readonly eventBus: HubEventBus,
  ) {}

  seedDefaultMockPrintersIfEmpty(): void {
    if (this.printersRepo.listAll().length > 0) {
      return;
    }

    this.printersRepo.create(
      {
        name: "LAPAM K1 Max (Simulada)",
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
        name: "LAPAM Ender-3 V2 (Simulada)",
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

  async listPrintersWithStatus(): Promise<PrinterWithStatus[]> {
    const profiles = this.printersRepo.listAll();
    return Promise.all(
      profiles.map(async (profile) => ({
        profile,
        status: await this.safeGetStatus(profile),
      })),
    );
  }

  async getPrinterWithStatus(printerId: string): Promise<PrinterWithStatus> {
    const profile = this.requirePrinter(printerId);
    const status = await this.safeGetStatus(profile);
    return { profile, status };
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
    const created = this.printersRepo.create(input);
    this.auditRepo.record({
      userId: actor.id,
      printerId: created.id,
      action: "printer.created",
      details: { name: created.name, adapterType: created.adapterType },
    });
    return created;
  }

  async updatePrinter(
    actor: SessionUser,
    printerId: string,
    patch: UpdatePrinterInput,
  ): Promise<PrinterProfile> {
    const updated = this.printersRepo.update(printerId, patch);
    if (!updated) {
      throw new AppError("PRINTER_NOT_FOUND", 404, { printerId });
    }

    if (patch.connectionConfig !== undefined || patch.name !== undefined) {
      await this.registry.remove(printerId);
    }

    this.auditRepo.record({
      userId: actor.id,
      printerId,
      action: "printer.updated",
      details: { maintenanceMode: updated.maintenanceMode },
    });

    return updated;
  }

  async deletePrinter(actor: SessionUser, printerId: string): Promise<void> {
    this.requirePrinter(printerId);
    await this.registry.remove(printerId);
    this.printersRepo.delete(printerId);
    this.auditRepo.record({
      userId: actor.id,
      printerId,
      action: "printer.deleted",
    });
  }

  async confirmBedClear(
    actor: SessionUser,
    printerId: string,
    input: ConfirmBedInput,
  ): Promise<PrinterProfile> {
    const profile = this.requirePrinter(printerId);
    const status = await this.safeGetStatus(profile);
    if (status.state === "printing" || status.state === "heating" || status.state === "paused") {
      throw new AppError("PRINTER_BUSY", 409, { state: status.state });
    }

    const nowIso = new Date().toISOString();
    const next = transitionToClearConfirmed(actor.displayName, nowIso);
    const updated = this.printersRepo.updateBedState(
      printerId,
      next.bedState,
      next.bedConfirmedBy,
      next.bedConfirmedAt,
    );
    if (!updated) {
      throw new AppError("PRINTER_NOT_FOUND", 404, { printerId });
    }

    this.auditRepo.record({
      userId: actor.id,
      printerId,
      action: "bed.confirmed_clear",
      details: { mode: input.mode, confirmedBy: actor.displayName },
    });

    this.eventBus.emit({
      type: "printer.bed_state",
      printerId,
      bedState: updated.bedState,
      bedConfirmedBy: updated.bedConfirmedBy,
      bedConfirmedAt: updated.bedConfirmedAt,
    });

    return updated;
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

  getAuditLog(printerId: string, limit = 50): AuditEntry[] {
    this.requirePrinter(printerId);
    return this.auditRepo.listRecent(limit, printerId);
  }

  private async safeGetStatus(profile: PrinterProfile): Promise<PrinterStatus> {
    try {
      const adapter = this.registry.getOrCreate(profile);
      return await adapter.getStatus();
    } catch (err) {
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
        message: err instanceof Error ? err.message : "Adapter unavailable",
        updatedAt: new Date().toISOString(),
      };
    }
  }
}
