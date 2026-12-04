import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { validateGcodeForPrinter } from "@lapam/gcode";
import {
  AppError,
  type GcodeValidationResult,
  type PrintJob,
  type SessionUser,
} from "@lapam/shared";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { HubConfig } from "../config.js";
import {
  transitionToOccupied,
  transitionToPrinting,
  transitionToUnknown,
} from "../core/bed-state.js";
import { evaluatePrintStartGuard } from "../core/print-guard.js";
import {
  computeDedupCutoffIso,
  shouldRejectDuplicate,
} from "../core/queue-policy.js";
import type { AuditRepository } from "../db/audit.repo.js";
import { withImmediateTransaction } from "../db/database.js";
import { toPublicJob, type JobsRepository } from "../db/jobs.repo.js";
import type { PrintersRepository } from "../db/printers.repo.js";
import type { HubEventBus } from "../events/event-bus.js";
import type { GcodeStore } from "../storage/gcode-store.js";
import type { PrinterService } from "./printer.service.js";

export interface StartPrintOptions {
  confirmWarnings: boolean;
  allowDuplicate: boolean;
}

export class PrintService {
  private readonly startingLocks = new Set<string>();
  private readonly inflightShaRefs = new Map<string, number>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly printersRepo: PrintersRepository,
    private readonly jobsRepo: JobsRepository,
    private readonly auditRepo: AuditRepository,
    private readonly printerService: PrinterService,
    private readonly registry: AdapterRegistry,
    private readonly gcodeStore: GcodeStore,
    private readonly eventBus: HubEventBus,
    private readonly config: HubConfig,
  ) {}

  async validateUpload(
    printerId: string,
    filename: string,
    stream: Readable,
  ): Promise<{ filename: string; sha256: string; validation: GcodeValidationResult }> {
    const profile = this.printerService.requirePrinter(printerId);
    const { analysis } = await this.gcodeStore.ingestStream(stream, {
      persist: false,
    });
    const validation = validateGcodeForPrinter(analysis, {
      model: profile.model,
      bedX: profile.bedX,
      bedY: profile.bedY,
      bedZ: profile.bedZ,
      maxNozzleTemp: profile.maxNozzleTemp,
      maxBedTemp: profile.maxBedTemp,
    });

    return { filename, sha256: analysis.sha256, validation };
  }

  async startUploadedPrint(
    actor: SessionUser,
    printerId: string,
    filename: string,
    stream: Readable,
    options: StartPrintOptions,
  ): Promise<{ job: PrintJob; validation: GcodeValidationResult }> {
    const initialProfile = this.printerService.requirePrinter(printerId);

    // Stream upload to disk with native backpressure, then stream-analyze from disk.
    const { analysis, filePath, createdNewFile } =
      await this.gcodeStore.ingestStream(stream, { persist: true });

    const sha = analysis.sha256;
    this.inflightShaRefs.set(sha, (this.inflightShaRefs.get(sha) ?? 0) + 1);
    let shaRefReleased = false;
    const releaseShaRef = (): number => {
      if (shaRefReleased) {
        return this.inflightShaRefs.get(sha) ?? 0;
      }
      shaRefReleased = true;
      const next = (this.inflightShaRefs.get(sha) ?? 1) - 1;
      if (next <= 0) {
        this.inflightShaRefs.delete(sha);
        return 0;
      }
      this.inflightShaRefs.set(sha, next);
      return next;
    };

    const cleanupOrphanFile = async (): Promise<void> => {
      const remainingInflight = releaseShaRef();
      if (
        createdNewFile &&
        filePath &&
        remainingInflight === 0 &&
        this.jobsRepo.countBySha256(sha) === 0
      ) {
        await this.gcodeStore.removeFile(filePath);
      }
    };

    const validation = validateGcodeForPrinter(analysis, {
      model: initialProfile.model,
      bedX: initialProfile.bedX,
      bedY: initialProfile.bedY,
      bedZ: initialProfile.bedZ,
      maxNozzleTemp: initialProfile.maxNozzleTemp,
      maxBedTemp: initialProfile.maxBedTemp,
    });

    if (this.startingLocks.has(printerId)) {
      await cleanupOrphanFile();
      throw new AppError("PRINTER_START_CONFLICT", 409, { printerId });
    }

    this.startingLocks.add(printerId);
    let jobPersisted = false;
    try {
      const adapter = this.registry.getOrCreate(initialProfile);
      const status = await adapter.getStatus();

      if (
        adapter.checkStorage &&
        initialProfile.connectionConfig.type === "moonraker"
      ) {
        const storage = await adapter.checkStorage();
        const minBytes =
          initialProfile.connectionConfig.minFreeStorageMb * 1024 * 1024;
        if (storage && storage.freeBytes < minBytes) {
          throw new AppError("PRINTER_STORAGE_LOW", 409, {
            freeBytes: storage.freeBytes,
            requiredBytes: minBytes,
          });
        }
      }

      const nowMs = Date.now();
      const reserved = withImmediateTransaction(this.db, () => {
        const profile = this.printerService.requirePrinter(printerId);
        const activeJob = this.jobsRepo.findActiveForPrinter(printerId);

        const decision = evaluatePrintStartGuard({
          printer: profile,
          operationalState: status.state,
          validation,
          confirmWarnings: options.confirmWarnings,
          hasActiveJob: activeJob !== null,
          nowMs,
          bedConfirmTtlHours: this.config.bedConfirmTtlHours,
        });

        if (!decision.allowed) {
          throw new AppError(
            decision.code,
            decision.statusCode,
            decision.details,
          );
        }

        const cutoffIso = computeDedupCutoffIso(
          nowMs,
          this.config.dedupWindowSec,
        );
        const recentMatch = this.jobsRepo.findRecentBySha256(
          printerId,
          analysis.sha256,
          cutoffIso,
        );
        if (
          shouldRejectDuplicate(
            recentMatch !== null,
            options.allowDuplicate,
            this.config.dedupWindowSec,
          )
        ) {
          throw new AppError("GCODE_DUPLICATE_RECENT", 409, {
            previousJobId: recentMatch?.id,
          });
        }

        if (!filePath) {
          throw new AppError("INTERNAL_ERROR", 500);
        }

        const previousBed = {
          bedState: profile.bedState,
          bedConfirmedBy: profile.bedConfirmedBy,
          bedConfirmedAt: profile.bedConfirmedAt,
        };
        const nextBed = transitionToPrinting(previousBed);
        this.printersRepo.updateBedState(
          printerId,
          nextBed.bedState,
          nextBed.bedConfirmedBy,
          nextBed.bedConfirmedAt,
        );

        const job = this.jobsRepo.create({
          printerId,
          userId: actor.id,
          userDisplayName: actor.displayName,
          filename,
          sha256: analysis.sha256,
          filePath,
          state: "starting",
          metadata: validation.metadata,
        });

        return { job, previousBed };
      });
      jobPersisted = true;

      try {
        await adapter.startPrint({
          jobId: reserved.job.id,
          filename,
          filePath: reserved.job.filePath,
          sha256: reserved.job.sha256,
        });
      } catch (adapterErr) {
        const failedAt = new Date().toISOString();
        const errorCode =
          adapterErr instanceof AppError ? adapterErr.code : "ADAPTER_ERROR";

        const failedJob = this.jobsRepo.updateState(reserved.job.id, "failed", {
          finishedAt: failedAt,
          errorCode,
        });

        // Adapter failures are ambiguous (e.g., network timeout after printer started):
        // move bed to `unknown` so a human must re-confirm before retrying.
        const unknownBed = transitionToUnknown();
        const updatedPrinter = this.printersRepo.updateBedState(
          printerId,
          unknownBed.bedState,
          unknownBed.bedConfirmedBy,
          unknownBed.bedConfirmedAt,
        );

        this.auditRepo.record({
          userId: actor.id,
          printerId,
          action: "print.start_failed",
          details: { jobId: reserved.job.id, errorCode },
        });

        if (failedJob) {
          this.eventBus.emit({
            type: "job.updated",
            job: toPublicJob(failedJob),
          });
        }
        if (updatedPrinter) {
          this.eventBus.emit({
            type: "printer.bed_state",
            printerId,
            bedState: updatedPrinter.bedState,
            bedConfirmedBy: updatedPrinter.bedConfirmedBy,
            bedConfirmedAt: updatedPrinter.bedConfirmedAt,
          });
        }
        throw adapterErr;
      }

      const printingJob =
        this.jobsRepo.updateState(reserved.job.id, "printing", {
          startedAt: new Date().toISOString(),
        }) ?? reserved.job;

      this.auditRepo.record({
        userId: actor.id,
        printerId,
        action: "print.started",
        details: {
          jobId: printingJob.id,
          filename,
          sha256: printingJob.sha256,
        },
      });

      const publicJob = toPublicJob(printingJob);
      this.eventBus.emit({ type: "job.updated", job: publicJob });
      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: "printing",
        bedConfirmedBy: reserved.previousBed.bedConfirmedBy,
        bedConfirmedAt: reserved.previousBed.bedConfirmedAt,
      });

      return { job: publicJob, validation };
    } catch (err) {
      if (!jobPersisted) {
        await cleanupOrphanFile();
      }
      throw err;
    } finally {
      releaseShaRef();
      this.startingLocks.delete(printerId);
    }
  }

  async pausePrint(actor: SessionUser, printerId: string): Promise<void> {
    const profile = this.printerService.requirePrinter(printerId);
    const adapter = this.registry.getOrCreate(profile);
    await adapter.pause();

    const active = this.jobsRepo.findActiveForPrinter(printerId);
    if (active) {
      const updated = this.jobsRepo.updateState(active.id, "paused");
      if (updated) {
        this.eventBus.emit({ type: "job.updated", job: toPublicJob(updated) });
      }
    }

    this.auditRepo.record({
      userId: actor.id,
      printerId,
      action: "print.paused",
      details: { jobId: active?.id ?? null },
    });
  }

  async resumePrint(actor: SessionUser, printerId: string): Promise<void> {
    const profile = this.printerService.requirePrinter(printerId);
    const adapter = this.registry.getOrCreate(profile);
    await adapter.resume();

    const active = this.jobsRepo.findActiveForPrinter(printerId);
    if (active) {
      const updated = this.jobsRepo.updateState(active.id, "printing");
      if (updated) {
        this.eventBus.emit({ type: "job.updated", job: toPublicJob(updated) });
      }
    }

    this.auditRepo.record({
      userId: actor.id,
      printerId,
      action: "print.resumed",
      details: { jobId: active?.id ?? null },
    });
  }

  async cancelPrint(actor: SessionUser, printerId: string): Promise<void> {
    const profile = this.printerService.requirePrinter(printerId);
    const adapter = this.registry.getOrCreate(profile);
    await adapter.cancel();

    const nowIso = new Date().toISOString();
    const active = this.jobsRepo.findActiveForPrinter(printerId);
    if (active) {
      const updated = this.jobsRepo.updateState(active.id, "canceled", {
        finishedAt: nowIso,
      });
      if (updated) {
        this.eventBus.emit({ type: "job.updated", job: toPublicJob(updated) });
      }
    }

    this.markBedOccupied(printerId);
    this.auditRepo.record({
      userId: actor.id,
      printerId,
      action: "print.canceled",
      details: { jobId: active?.id ?? null },
    });
  }

  listJobs(limit = 50, printerId?: string): PrintJob[] {
    return this.jobsRepo.listRecent(limit, printerId);
  }

  handleAdapterJobCompleted(printerId: string, jobId: string): void {
    const updated = this.jobsRepo.updateState(jobId, "completed", {
      finishedAt: new Date().toISOString(),
    });
    this.markBedOccupied(printerId);
    if (updated) {
      this.eventBus.emit({ type: "job.updated", job: toPublicJob(updated) });
    }
    this.auditRepo.record({
      userId: null,
      printerId,
      action: "print.completed",
      details: { jobId },
    });
  }

  handleAdapterJobFailed(
    printerId: string,
    jobId: string,
    reason: string,
  ): void {
    const updated = this.jobsRepo.updateState(jobId, "failed", {
      finishedAt: new Date().toISOString(),
      errorCode: "ADAPTER_ERROR",
    });
    this.markBedOccupied(printerId);
    if (updated) {
      this.eventBus.emit({ type: "job.updated", job: toPublicJob(updated) });
    }
    this.auditRepo.record({
      userId: null,
      printerId,
      action: "print.failed",
      details: { jobId, reason },
    });
  }

  private markBedOccupied(printerId: string): void {
    const next = transitionToOccupied();
    const updated = this.printersRepo.updateBedState(
      printerId,
      next.bedState,
      next.bedConfirmedBy,
      next.bedConfirmedAt,
    );
    if (updated) {
      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: updated.bedState,
        bedConfirmedBy: updated.bedConfirmedBy,
        bedConfirmedAt: updated.bedConfirmedAt,
      });
    }
  }
}
