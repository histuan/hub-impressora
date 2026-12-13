import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { validateGcodeForPrinter } from "@lapin/gcode";
import {
  AppError,
  type GcodeValidationResult,
  type PrintJob,
  type SessionUser,
} from "@lapin/shared";
import { MarlinIpcAdapter } from "../adapters/marlin-ipc.adapter.js";
import { matchesMoonrakerLapinFilename } from "../adapters/moonraker-protocol.js";
import { MoonrakerAdapter } from "../adapters/moonraker.adapter.js";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { HubConfig } from "../config.js";
import {
  evaluateBedForPrint,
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
import type { SessionsRepository } from "../db/sessions.repo.js";
import type { UsersRepository } from "../db/users.repo.js";
import type { HubEventBus } from "../events/event-bus.js";
import type { GcodeStore } from "../storage/gcode-store.js";
import type { PrinterService } from "./printer.service.js";

const MAX_CONCURRENT_PERSIST_UPLOADS = 4;
const MAX_CONCURRENT_VALIDATE_UPLOADS = 4;

export interface StartPrintOptions {
  confirmWarnings: boolean;
  allowDuplicate: boolean;
  sessionTokenHash?: string;
}

export class PrintService {
  private activePersistUploads = 0;
  private activeValidateUploads = 0;
  private readonly pauseResumeLocks = new Set<string>();
  private readonly cancelingPrinters = new Set<string>();
  private readonly cancelEpochs = new Map<string, number>();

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
    private readonly printerLocks: Set<string>,
    private readonly usersRepo?: UsersRepository,
    private readonly sessionsRepo?: SessionsRepository,
  ) {}

  /**
   * Reconciles active DB jobs after a Hub restart or crash so a printer is never
   * permanently locked as PRINTER_BUSY when the adapter is no longer printing.
   */
  async reconcileInterruptedJobsOnStartup(): Promise<void> {
    const activeJobs = this.jobsRepo.listActiveJobs();
    const reconciledPrinters = new Set<string>();

    for (const job of activeJobs) {
      const profile = this.printersRepo.findById(job.printerId);
      let adapterActive = false;
      let reconciledOutcome: "completed" | "canceled" | "failed" | null = null;
      let reconciledViaCallback = false;
      let externalPrintFilenameOnBoot: string | null = null;

      if (profile) {
        let adapter: ReturnType<AdapterRegistry["getOrCreate"]> | null = null;
        try {
          adapter = this.registry.getOrCreate(profile);
          if (adapter instanceof MarlinIpcAdapter) {
            const snap = await retryOnTransientBootError(() =>
              (adapter as MarlinIpcAdapter).getReconciliationSnapshot(),
            );
            if (snap.activeJobId === job.id) {
              adapterActive = true;
              const targetState =
                snap.status.state === "paused" ? "paused" : "printing";
              if (job.state === "starting") {
                this.jobsRepo.updateStateIfCurrent(
                  job.id,
                  "starting",
                  targetState,
                  { startedAt: new Date().toISOString() },
                );
              } else if (job.state !== targetState) {
                this.jobsRepo.updateStateIfCurrent(
                  job.id,
                  job.state,
                  targetState,
                );
              }
            } else if (snap.lastTerminalJob?.jobId === job.id) {
              reconciledOutcome = snap.lastTerminalJob.outcome;
            }
          } else if (adapter instanceof MoonrakerAdapter) {
            if (job.state !== "starting") {
              // Re-attach synchronously BEFORE polling (without pre-confirming printing)
              // so matching live telemetry tracks completion while swapped/non-lapin files are rejected.
              adapter.attachActiveJob(job.id, job.filename);
              const status = await retryMoonrakerStatusOnBoot(adapter);
              const freshJob = this.jobsRepo.findById(job.id);
              if (!freshJob || !ACTIVE_JOB_STATES.has(freshJob.state)) {
                reconciledViaCallback = true;
              } else {
                const isActivelyPrinting =
                  status.state === "printing" ||
                  status.state === "heating" ||
                  status.state === "paused";
                const matchesFile = matchesMoonrakerLapinFilename(
                  status.currentFilename,
                  job.filename,
                );
                if (isActivelyPrinting && matchesFile) {
                  adapterActive = true;
                  const targetState =
                    status.state === "paused" ? "paused" : "printing";
                  if (freshJob.state !== targetState) {
                    this.jobsRepo.updateStateIfCurrent(
                      job.id,
                      freshJob.state,
                      targetState,
                    );
                  }
                } else {
                  adapter.detachActiveJob(job.id);
                  if (isActivelyPrinting) {
                    externalPrintFilenameOnBoot =
                      status.currentFilename ?? "external.gcode";
                  }
                }
              }
            } else {
              // For `starting` jobs (crash mid-upload), only re-attach when Moonraker is
              // actively printing this exact `lapin/<safeFilename>` upload.
              const status = await retryMoonrakerStatusOnBoot(adapter);
              const isActivelyPrinting =
                status.state === "printing" ||
                status.state === "heating" ||
                status.state === "paused";
              if (
                isActivelyPrinting &&
                matchesMoonrakerLapinFilename(
                  status.currentFilename,
                  job.filename,
                )
              ) {
                adapter.attachActiveJob(job.id, job.filename, {
                  confirmedPrinting: true,
                });
                adapterActive = true;
                const targetState =
                  status.state === "paused" ? "paused" : "printing";
                this.jobsRepo.updateStateIfCurrent(
                  job.id,
                  "starting",
                  targetState,
                  { startedAt: new Date().toISOString() },
                );
                this.printersRepo.updateBedState(
                  job.printerId,
                  "printing",
                  profile.bedConfirmedBy,
                  profile.bedConfirmedAt,
                );
              } else if (isActivelyPrinting) {
                externalPrintFilenameOnBoot =
                  status.currentFilename ?? "external.gcode";
              }
            }
          } else if (job.state !== "starting") {
            const status = await adapter.getStatus();
            adapterActive =
              status.state === "printing" ||
              status.state === "heating" ||
              status.state === "paused";
          }
        } catch {
          if (adapter instanceof MoonrakerAdapter) {
            adapter.detachActiveJob(job.id);
          }
          adapterActive = false;
        }
      }

      if (reconciledViaCallback) {
        continue;
      }

      if (reconciledOutcome !== null) {
        const finishedAt = new Date().toISOString();
        this.jobsRepo.updateState(job.id, reconciledOutcome, {
          finishedAt,
          ...(reconciledOutcome === "failed"
            ? { errorCode: "ADAPTER_ERROR" }
            : {}),
        });
        this.markBedOccupied(job.printerId);
        this.auditRepo.record({
          userId: null,
          printerId: job.printerId,
          action:
            reconciledOutcome === "completed"
              ? "print.completed"
              : reconciledOutcome === "canceled"
                ? "print.canceled"
                : "print.failed",
          details: { jobId: job.id, reason: "hub_restarted_reconciled" },
        });
      } else if (!adapterActive) {
        const finishedAt = new Date().toISOString();
        this.jobsRepo.updateState(job.id, "failed", {
          finishedAt,
          errorCode: "ADAPTER_ERROR",
        });
        this.auditRepo.record({
          userId: null,
          printerId: job.printerId,
          action: "print.failed",
          details: { jobId: job.id, reason: "hub_restarted_reconciled" },
        });
        if (externalPrintFilenameOnBoot !== null) {
          this.printerService.handleExternalPrintDetected(
            job.printerId,
            externalPrintFilenameOnBoot,
          );
        } else {
          reconciledPrinters.add(job.printerId);
        }
      }
    }

    // Fail-closed on Hub boot: any printer without an active job that was `printing`,
    // `clear_confirmed`, or failed reconciliation moves to `unknown`.
    for (const profile of this.printersRepo.listAll()) {
      const hasActive = this.jobsRepo.findActiveForPrinter(profile.id) !== null;
      if (
        !hasActive &&
        (profile.bedState === "printing" ||
          profile.bedState === "clear_confirmed" ||
          reconciledPrinters.has(profile.id))
      ) {
        const unknown = transitionToUnknown();
        this.printersRepo.updateBedState(
          profile.id,
          unknown.bedState,
          unknown.bedConfirmedBy,
          unknown.bedConfirmedAt,
        );
      }
    }

    await this.pruneStoredGcodeFiles();
  }

  async pruneStoredGcodeFiles(keepRecentCount = 25): Promise<number> {
    return this.gcodeStore.pruneOldGcodeFiles(
      (sha) =>
        this.jobsRepo.isSha256Protected(
          sha,
          computeDedupCutoffIso(Date.now(), this.config.dedupWindowSec),
        ),
      keepRecentCount,
    );
  }

  async validateUpload(
    printerId: string,
    filename: string,
    stream: Readable,
  ): Promise<{ filename: string; sha256: string; validation: GcodeValidationResult }> {
    const profile = this.printerService.requirePrinter(printerId);
    if (this.activeValidateUploads >= MAX_CONCURRENT_VALIDATE_UPLOADS) {
      stream.destroy();
      throw new AppError("RATE_LIMITED", 429, {
        reason: "Too many concurrent G-code validations in progress",
      });
    }

    this.activeValidateUploads += 1;
    try {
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
    } catch (err) {
      if (!stream.readableEnded && !stream.destroyed) {
        stream.destroy();
      }
      throw err;
    } finally {
      this.activeValidateUploads = Math.max(0, this.activeValidateUploads - 1);
    }
  }

  async startUploadedPrint(
    actor: SessionUser,
    printerId: string,
    filename: string,
    stream: Readable,
    options: StartPrintOptions,
  ): Promise<{ job: PrintJob; validation: GcodeValidationResult }> {
    // Fast pre-check BEFORE streaming up to 200 MB to disk (prevents disk-exhaustion DoS
    // against locked, busy, or maintenance printers). Flush any deferred offline bed
    // revocation first (fail-closed if SQLite is still failing) while draining the upload stream cleanly.
    let preProfile: ReturnType<PrinterService["requirePrinter"]>;
    try {
      this.printerService.flushPendingOfflineBedRevocation(printerId);
      preProfile = this.printerService.requirePrinter(printerId);
    } catch (err) {
      await drainStreamQuietly(stream);
      throw err;
    }
    const preFailure = this.checkFastPreconditions(preProfile);
    if (preFailure) {
      await drainStreamQuietly(stream);
      throw preFailure;
    }

    if (this.activePersistUploads >= MAX_CONCURRENT_PERSIST_UPLOADS) {
      await drainStreamQuietly(stream);
      throw new AppError("RATE_LIMITED", 429, {
        reason: "Too many concurrent G-code uploads in progress",
      });
    }

    // Stream upload to disk with native backpressure, then stream-analyze from disk.
    this.activePersistUploads += 1;
    const activeUploads = this.activePersistUploads;
    let stored: Awaited<ReturnType<GcodeStore["ingestStream"]>>;
    try {
      stored = await this.gcodeStore.ingestStream(stream, {
        persist: true,
        activeUploads,
        onBeforeDiskFull: () => this.pruneStoredGcodeFiles(0),
      });
    } catch (err) {
      if (!stream.readableEnded && !stream.destroyed) {
        stream.resume();
      }
      throw err;
    } finally {
      this.activePersistUploads = Math.max(0, this.activePersistUploads - 1);
    }
    const { analysis, filePath, releaseRef } = stored;
    const sha = analysis.sha256;

    const cleanupOrphanFile = async (): Promise<void> => {
      await releaseRef({
        cleanupIfOrphan: true,
        cleanupThumbnail: true,
        isReferencedInDb: () => this.jobsRepo.countBySha256(sha) > 0,
      });
    };

    if (this.printerLocks.has(printerId)) {
      await cleanupOrphanFile();
      throw new AppError("PRINTER_START_CONFLICT", 409, { printerId });
    }

    this.printerLocks.add(printerId);
    let jobPersisted = false;
    try {
      const latestBeforeAdapter = this.printerService.requirePrinter(printerId);
      const adapter = this.registry.getOrCreate(latestBeforeAdapter);
      let status: Awaited<ReturnType<typeof adapter.getStatus>>;
      try {
        status = await adapter.getStatus();
      } catch (statusErr) {
        this.printerService.recordOfflineObservation(printerId);
        throw statusErr;
      }
      if (status.state === "offline") {
        this.printerService.recordOfflineObservation(printerId);
      }

      if (
        adapter.checkStorage &&
        latestBeforeAdapter.connectionConfig.type === "moonraker"
      ) {
        const storage = await adapter.checkStorage();
        const minBytes =
          latestBeforeAdapter.connectionConfig.minFreeStorageMb * 1024 * 1024 +
          analysis.sizeBytes;
        if (storage && storage.freeBytes < minBytes) {
          throw new AppError("PRINTER_STORAGE_LOW", 409, {
            freeBytes: storage.freeBytes,
            requiredBytes: minBytes,
          });
        }
      }

      // Pre-validate G-code bounds, print guards, and dedup BEFORE writing thumbnail PNG
      // so 422/409 rejections never leave orphan files or waste Pi 4 microSD writes.
      // Flush any offline bed revocation triggered during upload/status poll first.
      this.printerService.flushPendingOfflineBedRevocation(printerId);
      const latestAfterStatus = this.printerService.requirePrinter(printerId);
      const preCheckNowMs = Date.now();
      this.assertStartGuardsOrThrow(
        actor,
        latestAfterStatus,
        status.state,
        analysis,
        options,
        preCheckNowMs,
      );

      const candidateThumbnailBase64 = analysis.metadata.thumbnail?.dataBase64 ?? null;
      const thumbnailSaved =
        candidateThumbnailBase64 !== null
          ? await this.gcodeStore.saveThumbnail(sha, candidateThumbnailBase64)
          : false;

      // Flush again right before entering the SQLite write transaction in case an offline
      // event arrived during thumbnail persistence.
      this.printerService.flushPendingOfflineBedRevocation(printerId);
      const nowMs = Date.now();
      const reserved = withImmediateTransaction(this.db, () => {
        const profile = this.printerService.requirePrinter(printerId);
        // Re-validate against the FRESH printer profile & actor inside the transaction so
        // concurrent admin limit/model/user changes can never be bypassed.
        const validation = this.assertStartGuardsOrThrow(
          actor,
          profile,
          status.state,
          analysis,
          options,
          nowMs,
        );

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
          printerName: profile.name,
          userId: actor.id,
          userDisplayName: actor.displayName,
          filename,
          sha256: analysis.sha256,
          filePath,
          state: "starting",
          metadata: validation.metadata,
          hasThumbnail: thumbnailSaved,
        });

        return { job, previousBed, validation };
      });
      jobPersisted = true;

      try {
        await adapter.startPrint({
          jobId: reserved.job.id,
          filename,
          filePath: reserved.job.filePath,
          sha256: reserved.job.sha256,
          sizeBytes: analysis.sizeBytes,
        });
      } catch (adapterErr) {
        const failedAt = new Date().toISOString();
        const errorCode =
          adapterErr instanceof AppError ? adapterErr.code : "ADAPTER_ERROR";

        // Use updateStateIfActive (not updateStateIfCurrent("starting")) so if an early WS
        // `paused` event arrived before adapter.startPrint threw, the job still transitions to failed
        // instead of staying permanently stuck in "paused" / PRINTER_BUSY.
        const failedJob =
          this.jobsRepo.updateStateIfActive(reserved.job.id, "failed", {
            finishedAt: failedAt,
            errorCode,
          }) ?? this.jobsRepo.findById(reserved.job.id);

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
        void this.pruneStoredGcodeFiles();
        throw adapterErr;
      }

      // Only transition `starting -> printing` if not already canceled/completed/failed concurrently.
      const printingJob =
        this.jobsRepo.updateStateIfCurrent(
          reserved.job.id,
          "starting",
          "printing",
          { startedAt: new Date().toISOString() },
        ) ??
        this.jobsRepo.findById(reserved.job.id) ??
        reserved.job;

      const publicJob = toPublicJob(printingJob);
      this.eventBus.emit({ type: "job.updated", job: publicJob });
      if (printingJob.state === "printing" || printingJob.state === "paused") {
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
        this.eventBus.emit({
          type: "printer.bed_state",
          printerId,
          bedState: "printing",
          bedConfirmedBy: reserved.previousBed.bedConfirmedBy,
          bedConfirmedAt: reserved.previousBed.bedConfirmedAt,
        });
      }

      return { job: publicJob, validation: reserved.validation };
    } catch (err) {
      if (!jobPersisted) {
        await cleanupOrphanFile();
      }
      throw err;
    } finally {
      await releaseRef();
      this.printerLocks.delete(printerId);
    }
  }

  async getJobThumbnail(jobId: string): Promise<Buffer | null> {
    const job = this.jobsRepo.findById(jobId);
    if (!job || !job.hasThumbnail) {
      return null;
    }
    return this.gcodeStore.readThumbnail(job.sha256);
  }

  async pausePrint(actor: SessionUser, printerId: string): Promise<void> {
    if (
      this.cancelingPrinters.has(printerId) ||
      this.pauseResumeLocks.has(printerId) ||
      this.printerLocks.has(printerId)
    ) {
      throw new AppError("PRINTER_START_CONFLICT", 409, { printerId });
    }
    this.pauseResumeLocks.add(printerId);
    this.printerLocks.add(printerId);
    const cancelEpoch = this.cancelEpochs.get(printerId) ?? 0;
    try {
      const profile = this.printerService.requirePrinter(printerId);
      const capturedJob = this.jobsRepo.findActiveForPrinter(printerId);
      const adapter = this.registry.getOrCreate(profile);
      await adapter.pause();

      const updated = withImmediateTransaction(this.db, () => {
        if (
          this.cancelingPrinters.has(printerId) ||
          (this.cancelEpochs.get(printerId) ?? 0) !== cancelEpoch
        ) {
          return null;
        }
        const nextJob = capturedJob
          ? this.jobsRepo.updateStateIfActive(capturedJob.id, "paused")
          : null;
        if (!capturedJob || nextJob) {
          this.auditRepo.record({
            userId: actor.id,
            printerId,
            action: "print.paused",
            details: { jobId: capturedJob?.id ?? null },
          });
        }
        return nextJob;
      });
      if (updated) {
        this.eventBus.emit({ type: "job.updated", job: toPublicJob(updated) });
      }
    } finally {
      this.pauseResumeLocks.delete(printerId);
      if (!this.cancelingPrinters.has(printerId)) {
        this.printerLocks.delete(printerId);
      }
    }
  }

  async resumePrint(actor: SessionUser, printerId: string): Promise<void> {
    if (
      this.cancelingPrinters.has(printerId) ||
      this.pauseResumeLocks.has(printerId) ||
      this.printerLocks.has(printerId)
    ) {
      throw new AppError("PRINTER_START_CONFLICT", 409, { printerId });
    }
    this.pauseResumeLocks.add(printerId);
    this.printerLocks.add(printerId);
    const cancelEpoch = this.cancelEpochs.get(printerId) ?? 0;
    try {
      const profile = this.printerService.requirePrinter(printerId);
      const capturedJob = this.jobsRepo.findActiveForPrinter(printerId);
      const adapter = this.registry.getOrCreate(profile);
      await adapter.resume();

      const updated = withImmediateTransaction(this.db, () => {
        if (
          this.cancelingPrinters.has(printerId) ||
          (this.cancelEpochs.get(printerId) ?? 0) !== cancelEpoch
        ) {
          return null;
        }
        const nextJob = capturedJob
          ? this.jobsRepo.updateStateIfActive(capturedJob.id, "printing")
          : null;
        if (!capturedJob || nextJob) {
          this.auditRepo.record({
            userId: actor.id,
            printerId,
            action: "print.resumed",
            details: { jobId: capturedJob?.id ?? null },
          });
        }
        return nextJob;
      });
      if (updated) {
        this.eventBus.emit({ type: "job.updated", job: toPublicJob(updated) });
      }
    } finally {
      this.pauseResumeLocks.delete(printerId);
      if (!this.cancelingPrinters.has(printerId)) {
        this.printerLocks.delete(printerId);
      }
    }
  }

  async cancelPrint(actor: SessionUser, printerId: string): Promise<void> {
    // Allow emergency cancel to preempt an in-flight pause/resume (which may block for
    // minutes during M190/M109 reheat or G28/G29), while still rejecting double-cancel
    // and conflicting start/admin mutations.
    if (
      this.cancelingPrinters.has(printerId) ||
      (this.printerLocks.has(printerId) && !this.pauseResumeLocks.has(printerId))
    ) {
      throw new AppError("PRINTER_START_CONFLICT", 409, { printerId });
    }
    this.cancelingPrinters.add(printerId);
    this.cancelEpochs.set(printerId, (this.cancelEpochs.get(printerId) ?? 0) + 1);
    this.printerLocks.add(printerId);
    try {
      const profile = this.printerService.requirePrinter(printerId);
      // Capture active job BEFORE awaiting hardware cancel so a concurrent start can never be clobbered.
      const capturedJob = this.jobsRepo.findActiveForPrinter(printerId);
      const adapter = this.registry.getOrCreate(profile);
      await adapter.cancel();

      const nowIso = new Date().toISOString();
      const { updatedJob, updatedPrinter } = withImmediateTransaction(
        this.db,
        () => {
          const nextJob = capturedJob
            ? this.jobsRepo.updateStateIfActive(capturedJob.id, "canceled", {
                finishedAt: nowIso,
              })
            : null;
          const nextBed = transitionToOccupied();
          const printerRow = this.printersRepo.updateBedState(
            printerId,
            nextBed.bedState,
            nextBed.bedConfirmedBy,
            nextBed.bedConfirmedAt,
          );
          this.auditRepo.record({
            userId: actor.id,
            printerId,
            action: "print.canceled",
            details: { jobId: capturedJob?.id ?? null },
          });
          return { updatedJob: nextJob, updatedPrinter: printerRow };
        },
      );

      if (updatedJob) {
        this.eventBus.emit({ type: "job.updated", job: toPublicJob(updatedJob) });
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
      void this.pruneStoredGcodeFiles();
    } finally {
      this.cancelingPrinters.delete(printerId);
      if (!this.pauseResumeLocks.has(printerId)) {
        this.printerLocks.delete(printerId);
      }
    }
  }

  listJobs(limit = 50, printerId?: string): PrintJob[] {
    return this.jobsRepo.listRecent(limit, printerId);
  }

  handleAdapterJobPaused(printerId: string, jobId: string): void {
    const updatedJob = withImmediateTransaction(this.db, () => {
      const existing = this.jobsRepo.findById(jobId);
      if (
        !existing ||
        existing.printerId !== printerId ||
        (existing.state !== "printing" && existing.state !== "starting")
      ) {
        return null;
      }
      const next = this.jobsRepo.updateStateIfCurrent(
        jobId,
        existing.state,
        "paused",
        existing.state === "starting" && !existing.startedAt
          ? { startedAt: new Date().toISOString() }
          : undefined,
      );
      if (!next) {
        return null;
      }
      this.auditRepo.record({
        userId: null,
        printerId,
        action: "print.paused",
        details: { jobId, source: "printer_or_daemon" },
      });
      return next;
    });

    if (!updatedJob) return;
    this.eventBus.emit({
      type: "job.updated",
      job: toPublicJob(updatedJob),
    });
  }

  handleAdapterJobResumed(printerId: string, jobId: string): void {
    const updatedJob = withImmediateTransaction(this.db, () => {
      const existing = this.jobsRepo.findById(jobId);
      if (
        !existing ||
        existing.printerId !== printerId ||
        existing.state !== "paused"
      ) {
        return null;
      }
      const next = this.jobsRepo.updateStateIfCurrent(
        jobId,
        "paused",
        "printing",
      );
      if (!next) {
        return null;
      }
      this.auditRepo.record({
        userId: null,
        printerId,
        action: "print.resumed",
        details: { jobId, source: "printer_or_daemon" },
      });
      return next;
    });

    if (!updatedJob) return;
    this.eventBus.emit({
      type: "job.updated",
      job: toPublicJob(updatedJob),
    });
  }

  handleAdapterJobCompleted(printerId: string, jobId: string): void {
    const result = withImmediateTransaction(this.db, () => {
      const updatedJob = this.jobsRepo.updateStateIfActive(jobId, "completed", {
        finishedAt: new Date().toISOString(),
      });
      if (!updatedJob) {
        return null;
      }
      const nextBed = transitionToOccupied();
      const updatedPrinter = this.printersRepo.updateBedState(
        printerId,
        nextBed.bedState,
        nextBed.bedConfirmedBy,
        nextBed.bedConfirmedAt,
      );
      this.auditRepo.record({
        userId: null,
        printerId,
        action: "print.completed",
        details: { jobId },
      });
      return { updatedJob, updatedPrinter };
    });

    if (!result) return;
    this.eventBus.emit({
      type: "job.updated",
      job: toPublicJob(result.updatedJob),
    });
    if (result.updatedPrinter) {
      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: result.updatedPrinter.bedState,
        bedConfirmedBy: result.updatedPrinter.bedConfirmedBy,
        bedConfirmedAt: result.updatedPrinter.bedConfirmedAt,
      });
    }
    void this.pruneStoredGcodeFiles();
  }

  handleAdapterJobCanceled(printerId: string, jobId: string): void {
    const result = withImmediateTransaction(this.db, () => {
      const updatedJob = this.jobsRepo.updateStateIfActive(jobId, "canceled", {
        finishedAt: new Date().toISOString(),
      });
      if (!updatedJob) {
        return null;
      }
      const nextBed = transitionToOccupied();
      const updatedPrinter = this.printersRepo.updateBedState(
        printerId,
        nextBed.bedState,
        nextBed.bedConfirmedBy,
        nextBed.bedConfirmedAt,
      );
      this.auditRepo.record({
        userId: null,
        printerId,
        action: "print.canceled",
        details: { jobId, source: "printer_or_daemon" },
      });
      return { updatedJob, updatedPrinter };
    });

    if (!result) return;
    this.eventBus.emit({
      type: "job.updated",
      job: toPublicJob(result.updatedJob),
    });
    if (result.updatedPrinter) {
      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: result.updatedPrinter.bedState,
        bedConfirmedBy: result.updatedPrinter.bedConfirmedBy,
        bedConfirmedAt: result.updatedPrinter.bedConfirmedAt,
      });
    }
    void this.pruneStoredGcodeFiles();
  }

  handleAdapterJobFailed(
    printerId: string,
    jobId: string,
    reason: string,
  ): void {
    const result = withImmediateTransaction(this.db, () => {
      const updatedJob = this.jobsRepo.updateStateIfActive(jobId, "failed", {
        finishedAt: new Date().toISOString(),
        errorCode: "ADAPTER_ERROR",
      });
      if (!updatedJob) {
        return null;
      }
      const nextBed = transitionToOccupied();
      const updatedPrinter = this.printersRepo.updateBedState(
        printerId,
        nextBed.bedState,
        nextBed.bedConfirmedBy,
        nextBed.bedConfirmedAt,
      );
      this.auditRepo.record({
        userId: null,
        printerId,
        action: "print.failed",
        details: { jobId, reason },
      });
      return { updatedJob, updatedPrinter };
    });

    if (!result) return;
    this.eventBus.emit({
      type: "job.updated",
      job: toPublicJob(result.updatedJob),
    });
    if (result.updatedPrinter) {
      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: result.updatedPrinter.bedState,
        bedConfirmedBy: result.updatedPrinter.bedConfirmedBy,
        bedConfirmedAt: result.updatedPrinter.bedConfirmedAt,
      });
    }
    void this.pruneStoredGcodeFiles();
  }

  private assertStartGuardsOrThrow(
    actor: SessionUser,
    profile: ReturnType<PrinterService["requirePrinter"]>,
    operationalState: Parameters<typeof evaluatePrintStartGuard>[0]["operationalState"],
    analysis: Awaited<ReturnType<GcodeStore["ingestStream"]>>["analysis"],
    options: StartPrintOptions,
    nowMs: number,
  ): GcodeValidationResult {
    if (this.usersRepo) {
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }
    }
    // Re-check session validity after streaming upload (which can take 30-180s over Wi-Fi)
    // so logout, password change, or TTL expiration mid-upload NEVER starts a physical print.
    if (this.sessionsRepo && options.sessionTokenHash) {
      const validSession = this.sessionsRepo.findValidSession(
        options.sessionTokenHash,
        new Date(nowMs).toISOString(),
      );
      if (!validSession || validSession.user.id !== actor.id) {
        throw new AppError("UNAUTHORIZED", 401);
      }
    }

    const activeJob = this.jobsRepo.findActiveForPrinter(profile.id);
    const validation = validateGcodeForPrinter(analysis, {
      model: profile.model,
      bedX: profile.bedX,
      bedY: profile.bedY,
      bedZ: profile.bedZ,
      maxNozzleTemp: profile.maxNozzleTemp,
      maxBedTemp: profile.maxBedTemp,
    });

    const decision = evaluatePrintStartGuard({
      printer: profile,
      operationalState,
      validation,
      confirmWarnings: options.confirmWarnings,
      hasActiveJob: activeJob !== null,
      nowMs,
      bedConfirmTtlHours: this.config.bedConfirmTtlHours,
    });

    if (!decision.allowed) {
      throw new AppError(decision.code, decision.statusCode, decision.details);
    }

    const cutoffIso = computeDedupCutoffIso(nowMs, this.config.dedupWindowSec);
    const recentMatch = this.jobsRepo.findRecentBySha256(
      profile.id,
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

    return validation;
  }

  private checkFastPreconditions(
    profile: ReturnType<PrinterService["requirePrinter"]>,
  ): AppError | null {
    if (profile.maintenanceMode) {
      return new AppError("PRINTER_MAINTENANCE", 409, { printerId: profile.id });
    }
    if (this.printerLocks.has(profile.id)) {
      return new AppError("PRINTER_START_CONFLICT", 409, { printerId: profile.id });
    }
    if (
      profile.bedState === "printing" ||
      this.jobsRepo.findActiveForPrinter(profile.id) !== null
    ) {
      return new AppError("PRINTER_BUSY", 409, { printerId: profile.id });
    }
    const bedCheck = evaluateBedForPrint(
      {
        bedState: profile.bedState,
        bedConfirmedBy: profile.bedConfirmedBy,
        bedConfirmedAt: profile.bedConfirmedAt,
      },
      Date.now(),
      this.config.bedConfirmTtlHours,
    );
    if (!bedCheck.ok) {
      return new AppError(bedCheck.code, 409, {
        bedState: profile.bedState,
        bedConfirmedAt: profile.bedConfirmedAt,
      });
    }
    return null;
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

const ACTIVE_JOB_STATES = new Set(["queued", "starting", "printing", "paused"]);

async function retryOnTransientBootError<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  delayMs = 120,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw lastErr;
}

async function retryMoonrakerStatusOnBoot(
  adapter: MoonrakerAdapter,
  maxAttempts = 2,
  delayMs = 120,
): Promise<Awaited<ReturnType<MoonrakerAdapter["getStatus"]>>> {
  let status = await adapter.getStatus({ bypassCooldown: true });
  for (let attempt = 1; attempt < maxAttempts && status.state === "offline"; attempt += 1) {
    await new Promise((r) => setTimeout(r, delayMs));
    status = await adapter.getStatus({ bypassCooldown: true });
  }
  return status;
}

async function drainStreamQuietly(stream: Readable): Promise<void> {
  try {
    stream.resume();
    for await (const _chunk of stream) {
      // Drain remaining request body so HTTP connection closes cleanly
    }
  } catch {
    stream.destroy();
  }
}
