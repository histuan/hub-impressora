import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { analyzeGcodeFile, validateGcodeForPrinter, type GcodeAnalysis } from "@lapin/gcode";
import {
  AppError,
  isAdminRole,
  type GcodeValidationResult,
  type PrintJob,
  type PrinterProfile,
  type QueueItem,
  type SessionUser,
} from "@lapin/shared";
import { MarlinIpcAdapter } from "../adapters/marlin-ipc.adapter.js";
import { matchesMoonrakerLapinFilename } from "../adapters/moonraker-protocol.js";
import { MoonrakerAdapter } from "../adapters/moonraker.adapter.js";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { HubConfig } from "../config.js";
import {
  computeBedConfirmExpiresAt,
  transitionToOccupied,
  transitionToPrinting,
  transitionToUnknown,
} from "../core/bed-state.js";
import { evaluatePrintStartGuard } from "../core/print-guard.js";
import { evaluatePrinterBedReadiness } from "../core/printer-readiness.js";
import {
  checkDirectPrintQueueOverride,
  computeDedupCutoffIso,
  doesQueueItemMatchPrinter,
  findNextEligibleItemForPrinter,
  isQueueItemExpired,
  shouldBlockDirectPrintForQueue,
  shouldRejectDuplicate,
} from "../core/queue-policy.js";
import { isRefusedBeforeSending, markSentToPrinter } from "../core/sent-to-printer.js";
import { toValidationProfile } from "../core/validation-profile.js";
import type { AuditRepository } from "../db/audit.repo.js";
import { withImmediateTransaction } from "../db/database.js";
import { toPublicJob, type JobsRepository, type StoredJob } from "../db/jobs.repo.js";
import type { PrintersRepository } from "../db/printers.repo.js";
import {
  toPublicQueueItem,
  type QueueRepository,
  type StoredQueueItem,
} from "../db/queue.repo.js";
import type { SessionsRepository } from "../db/sessions.repo.js";
import type { UsersRepository } from "../db/users.repo.js";
import type { HubEventBus } from "../events/event-bus.js";
import { reportCleanupFailure } from "../storage/cleanup-failure.js";
import type { GcodeStore } from "../storage/gcode-store.js";
import type { StagedUploadStore } from "../storage/staged-upload.store.js";
import {
  cancelWithoutJobEvent,
  jobEndEvent,
  queueItemEvent,
  startRefusedEvent,
  type PrinterEventDelivery,
} from "./printer-event-delivery.js";
import type { PrinterService } from "./printer.service.js";

const MAX_CONCURRENT_PERSIST_UPLOADS = 4;
const MAX_CONCURRENT_VALIDATE_UPLOADS = 4;

type JobOutcome = "completed" | "canceled" | "failed";

/** Everything needed to record the end of a print. */
interface PrintEnd {
  printerId: string;
  jobId: string | null;
  outcome: JobOutcome;
  finishedAt: string;
  actorId: string | null;
  details: Record<string, unknown>;
}

/** A start that the adapter did not complete, kept as it was when it failed. */
interface FailedStart {
  actor: SessionUser;
  printerId: string;
  jobId: string;
  queueItemId: string | undefined;
  error: unknown;
  failedAt: string;
}

/** What changed. Null where the job, the bed or the item was already past this start. */
interface SavedFailedStart {
  job: StoredJob | null;
  printer: PrinterProfile | null;
  queueItem: StoredQueueItem | null;
}

export interface StartPrintOptions {
  confirmWarnings: boolean;
  allowDuplicate: boolean;
  overrideQueue?: boolean | undefined;
  sessionTokenHash?: string | undefined;
}

export interface DispatchPreparedGcodeInput {
  actor: SessionUser;
  printerId: string;
  filename: string;
  filePath: string;
  analysis: GcodeAnalysis;
  confirmWarnings: boolean;
  allowDuplicate: boolean;
  overrideQueue?: boolean | undefined;
  sessionTokenHash?: string | undefined;
  queueItemId?: string | undefined;
}

export interface DispatchPreparedGcodeResult {
  job: PrintJob;
  validation: GcodeValidationResult;
  queueItem?: QueueItem | undefined;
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
    private readonly usersRepo: UsersRepository,
    private readonly sessionsRepo: SessionsRepository,
    private readonly queueRepo: QueueRepository,
    private readonly stagedUploadStore: StagedUploadStore,
    private readonly printerEvents: PrinterEventDelivery,
  ) {}

  /**
   * Reconciles active DB jobs after a Hub restart or crash so a printer is never
   * permanently locked as PRINTER_BUSY when the adapter is no longer printing.
   */
  async reconcileInterruptedJobsOnStartup(): Promise<void> {
    const activeJobs = this.jobsRepo.listActiveJobs();

    for (const job of activeJobs) {
      const profile = this.printersRepo.findById(job.printerId);
      let adapterActive = false;
      let reconciledOutcome: JobOutcome | null = null;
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
              if (
                !freshJob ||
                !ACTIVE_JOB_STATES.has(freshJob.state) ||
                this.printerEvents.has(job.printerId, jobEndEvent(job.id))
              ) {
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
        } catch (err) {
          // A refused SQLite write says nothing about the printer, so it must not be treated as missing proof.
          if ((err as { code?: string } | null)?.code === "ERR_SQLITE_ERROR") {
            throw err;
          }
          if (adapter instanceof MoonrakerAdapter) {
            adapter.detachActiveJob(job.id);
          }
          adapterActive = false;
        }
      }

      if (reconciledViaCallback) {
        continue;
      }

      // Kept and retried if SQLite refuses it, so one printer's end does not block booting
      // or controlling other printers. The job stays active until committed.
      const finishedAt = new Date().toISOString();
      const details = { jobId: job.id, reason: "hub_restarted_reconciled" };
      if (reconciledOutcome !== null) {
        const outcome = reconciledOutcome;
        this.printerEvents.deliver(job.printerId, jobEndEvent(job.id), () => {
          this.recordPrinterReportedEnd({
            printerId: job.printerId,
            jobId: job.id,
            outcome,
            finishedAt,
            actorId: null,
            details,
          });
        });
      } else if (!adapterActive) {
        this.printerEvents.deliver(job.printerId, jobEndEvent(job.id), () => {
          this.recordEndWithoutProof({
            printerId: job.printerId,
            jobId: job.id,
            outcome: "failed",
            finishedAt,
            actorId: null,
            details,
          });
        });
        if (externalPrintFilenameOnBoot !== null) {
          this.printerService.handleExternalPrintDetected(
            job.printerId,
            externalPrintFilenameOnBoot,
          );
        }
      }
    }

    // Fail-closed on Hub boot: any printer without an active job that was `printing` or
    // `clear_confirmed` moves to `unknown`.
    for (const profile of this.printersRepo.listAll()) {
      const hasActive = this.jobsRepo.findActiveForPrinter(profile.id) !== null;
      if (
        !hasActive &&
        (profile.bedState === "printing" || profile.bedState === "clear_confirmed")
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

    // Fail-closed on Hub boot: reset any orphan `dispatching` queue rows (without a linked job)
    // back to `queued`, and expire stale queued items before pruning stored `.gcode` files.
    if (this.queueRepo) {
      this.queueRepo.resetOrphanDispatchingOnStartup();
      this.expireStaleQueueItems();
    }

    await this.pruneStoredGcodeFiles();
  }

  expireStaleQueueItems(nowIso = new Date(Date.now()).toISOString()): StoredQueueItem[] {
    if (!this.queueRepo) {
      return [];
    }
    const expired = withImmediateTransaction(this.db, () => {
      const rows = this.queueRepo.expireStaleItems(nowIso);
      this.recordExpiredQueueAudit(rows);
      return rows;
    });
    if (expired.length > 0) {
      this.eventBus.emit({ type: "queue.updated", action: "expired" });
    }
    return expired;
  }

  private recordExpiredQueueAudit(items: readonly StoredQueueItem[]): void {
    for (const item of items) {
      this.auditRepo.record({
        userId: null,
        printerId: item.targetPrinterId,
        action: "queue.expired",
        details: {
          queueItemId: item.id,
          filename: item.filename,
          targetModel: item.targetModel,
        },
      });
    }
  }

  private expireItemsInTx(
    items: readonly StoredQueueItem[],
    nowIso: string,
  ): StoredQueueItem[] {
    if (!this.queueRepo || items.length === 0) {
      return [];
    }
    const expired = this.queueRepo.expireItems(items, nowIso);
    this.recordExpiredQueueAudit(expired);
    return expired;
  }

  private persistExpiredQueueItems(
    items: readonly StoredQueueItem[],
    nowIso: string,
  ): StoredQueueItem[] {
    if (!this.queueRepo || items.length === 0) {
      return [];
    }
    const expired = withImmediateTransaction(this.db, () =>
      this.expireItemsInTx(items, nowIso),
    );
    if (expired.length > 0) {
      this.eventBus.emit({ type: "queue.updated", action: "expired" });
    }
    return expired;
  }

  isSha256ReferencedAnywhere(sha: string): boolean {
    if (this.jobsRepo.countBySha256(sha) > 0) {
      return true;
    }
    if (this.queueRepo.hasActiveSha256(sha)) {
      return true;
    }
    if (this.stagedUploadStore.hasActiveSha256(sha)) {
      return true;
    }
    return false;
  }

  async runWithPersistUploadSlot<T>(
    fn: (activeUploads: number) => Promise<T>,
  ): Promise<T> {
    if (this.activePersistUploads >= MAX_CONCURRENT_PERSIST_UPLOADS) {
      throw new AppError("RATE_LIMITED", 429, {
        reason: "Too many concurrent G-code uploads in progress",
      });
    }
    this.activePersistUploads += 1;
    const activeUploads = this.activePersistUploads;
    try {
      return await fn(activeUploads);
    } finally {
      this.activePersistUploads = Math.max(0, this.activePersistUploads - 1);
    }
  }

  /** Rejects when the cleanup fails, so start-up and the disk space check can decide what to do. */
  async pruneStoredGcodeFiles(keepRecentCount = 25): Promise<number> {
    this.expireStaleQueueItems();
    if (this.stagedUploadStore) {
      await this.stagedUploadStore.sweepExpired();
    }
    const dedupCutoff = computeDedupCutoffIso(
      Date.now(),
      this.config.dedupWindowSec,
    );
    return this.gcodeStore.pruneOldGcodeFiles(
      (sha) =>
        this.jobsRepo.isSha256Protected(sha, dedupCutoff) ||
        this.queueRepo.hasActiveSha256(sha) ||
        this.stagedUploadStore.hasActiveSha256(sha),
      keepRecentCount,
      (sha) => this.jobsRepo.countBySha256(sha) > 0,
    );
  }

  /** For actions that are already saved: a failed cleanup is reported and goes no further. */
  pruneStoredGcodeFilesInBackground(): void {
    void this.pruneStoredGcodeFiles().catch(reportCleanupFailure);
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
      const validation = validateGcodeForPrinter(analysis, toValidationProfile(profile));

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
    // against locked, busy, or maintenance printers). Save anything the printer reported that is
    // still unsaved first (fail-closed if SQLite is still failing) while draining the upload stream cleanly.
    let preProfile: ReturnType<PrinterService["requirePrinter"]>;
    try {
      this.printerService.flushUnsavedReports(printerId);
      preProfile = this.printerService.requirePrinter(printerId);
    } catch (err) {
      await drainStreamQuietly(stream);
      throw err;
    }
    const preFailure = this.checkFastPreconditions(preProfile, actor, options);
    if (preFailure) {
      await drainStreamQuietly(stream);
      throw preFailure;
    }

    let stored: Awaited<ReturnType<GcodeStore["ingestStream"]>>;
    try {
      stored = await this.runWithPersistUploadSlot(async (activeUploads) => {
        try {
          return await this.gcodeStore.ingestStream(stream, {
            persist: true,
            activeUploads,
            onBeforeDiskFull: () => this.pruneStoredGcodeFiles(0),
          });
        } catch (err) {
          if (!stream.readableEnded && !stream.destroyed) {
            stream.resume();
          }
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof AppError && err.code === "RATE_LIMITED") {
        await drainStreamQuietly(stream);
      }
      throw err;
    }

    const { analysis, filePath, releaseRef } = stored;
    const sha = analysis.sha256;

    const cleanupOrphanFile = async (): Promise<void> => {
      await releaseRef({
        cleanupIfOrphan: true,
        cleanupThumbnail: true,
        isReferencedInDb: () => this.isSha256ReferencedAnywhere(sha),
      });
    };

    if (!filePath) {
      await cleanupOrphanFile();
      // Binary G-code returns filePath: null from ingestStream; run validation to emit GCODE_BINARY_UNSUPPORTED.
      const validation = validateGcodeForPrinter(analysis, toValidationProfile(preProfile));
      const firstError = validation.errors[0];
      throw new AppError(firstError?.code ?? "GCODE_BINARY_UNSUPPORTED", 422, {
        errors: validation.errors,
        warnings: validation.warnings,
      });
    }

    let dispatched = false;
    try {
      const result = await this.dispatchPreparedGcode({
        actor,
        printerId,
        filename,
        filePath,
        analysis,
        confirmWarnings: options.confirmWarnings,
        allowDuplicate: options.allowDuplicate,
        overrideQueue: options.overrideQueue,
        sessionTokenHash: options.sessionTokenHash,
      });
      dispatched = true;
      return { job: result.job, validation: result.validation };
    } catch (err) {
      if (!dispatched) {
        await cleanupOrphanFile();
      }
      throw err;
    } finally {
      await releaseRef();
    }
  }

  async startStagedPrint(
    actor: SessionUser,
    printerId: string,
    stagedUploadId: string,
    options: StartPrintOptions,
  ): Promise<{ job: PrintJob; validation: GcodeValidationResult }> {
    if (!this.stagedUploadStore) {
      throw new AppError("STAGED_UPLOAD_EXPIRED", 409, { stagedUploadId });
    }

    // Acquire staged ref synchronously BEFORE touching printer locks or disk.
    // Missing/expired throws deterministic 409 STAGED_UPLOAD_EXPIRED before any printer mutation.
    const acquired = this.stagedUploadStore.acquireForConsume(
      stagedUploadId,
      actor.id,
    );
    let consumeStaged = false;
    let used = false;
    try {
      let analysis: GcodeAnalysis;
      try {
        analysis = await analyzeGcodeFile(acquired.entry.filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          consumeStaged = true;
          throw new AppError("STAGED_UPLOAD_EXPIRED", 409, { stagedUploadId });
        }
        throw err;
      }

      if (analysis.sha256 !== acquired.entry.sha256) {
        consumeStaged = true;
        throw new AppError("GCODE_CHECKSUM_MISMATCH", 409, { stagedUploadId });
      }

      // Used from here on, before anything is saved or sent. Only a refusal before sending undoes it.
      used = true;
      const result = await this.dispatchPreparedGcode({
        actor,
        printerId,
        filename: acquired.entry.filename,
        filePath: acquired.entry.filePath,
        analysis,
        confirmWarnings: options.confirmWarnings,
        allowDuplicate: options.allowDuplicate,
        overrideQueue: options.overrideQueue,
        sessionTokenHash: options.sessionTokenHash,
      });
      return { job: result.job, validation: result.validation };
    } catch (err) {
      if (isRefusedBeforeSending(err)) {
        used = false;
      }
      throw err;
    } finally {
      await acquired.release({ consume: consumeStaged, used });
    }
  }

  async dispatchPreparedGcode(
    input: DispatchPreparedGcodeInput,
  ): Promise<DispatchPreparedGcodeResult> {
    const {
      actor,
      printerId,
      filename,
      filePath,
      analysis,
      confirmWarnings,
      allowDuplicate,
      overrideQueue,
      sessionTokenHash,
      queueItemId,
    } = input;
    const sha = analysis.sha256;

    if (this.printerLocks.has(printerId)) {
      throw new AppError("PRINTER_START_CONFLICT", 409, { printerId, sentToPrinter: false });
    }

    this.printerLocks.add(printerId);
    let sentToPrinter = false;
    // The job that was sent, until its queue item is saved and announced as dispatched.
    let unsettledJobId: string | null = null;
    try {
      this.printerService.flushUnsavedReports(printerId);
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

      const startOptions: StartPrintOptions = {
        confirmWarnings,
        allowDuplicate: queueItemId ? true : allowDuplicate,
        overrideQueue,
        sessionTokenHash,
      };

      // Pre-validate G-code bounds, print guards, queue guards, and dedup BEFORE writing
      // thumbnail PNG so 422/409 rejections never leave orphan files or waste Pi 4 microSD writes.
      this.printerService.flushUnsavedReports(printerId);
      const latestAfterStatus = this.printerService.requirePrinter(printerId);
      const preCheckNowMs = Date.now();
      const preGuard = this.checkStartGuards(
        actor,
        latestAfterStatus,
        status.state,
        analysis,
        startOptions,
        preCheckNowMs,
        queueItemId,
      );
      if (!preGuard.ok) {
        if (preGuard.expiredQueueItems.length > 0) {
          this.persistExpiredQueueItems(
            preGuard.expiredQueueItems,
            new Date(preCheckNowMs).toISOString(),
          );
        }
        throw preGuard.error;
      }

      const candidateThumbnailBase64 =
        analysis.metadata.thumbnail?.dataBase64 ?? null;
      const thumbnailSaved =
        candidateThumbnailBase64 !== null
          ? await this.gcodeStore.saveThumbnail(sha, candidateThumbnailBase64)
          : false;

      // Flush again right before entering the SQLite write transaction in case a printer
      // event arrived during thumbnail persistence.
      this.printerService.flushUnsavedReports(printerId);
      const reservation = withImmediateTransaction(this.db, () => {
        // Sample one single instant AFTER BEGIN IMMEDIATE acquires the write lock so every
        // expiration, session, bed TTL, and claim check decides against the reservation instant.
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const profile = this.printerService.requirePrinter(printerId);
        // Re-validate against the FRESH printer profile & actor inside the transaction so
        // concurrent admin limit/model/user/queue changes can never be bypassed.
        const guard = this.checkStartGuards(
          actor,
          profile,
          status.state,
          analysis,
          startOptions,
          nowMs,
          queueItemId,
        );
        const expired = this.expireItemsInTx(guard.expiredQueueItems, nowIso);
        if (!guard.ok) {
          if (expired.length > 0) {
            return { ok: false as const, error: guard.error, expired };
          }
          throw guard.error;
        }
        const { validation, queueItemHasThumbnail } = guard;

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
          hasThumbnail: thumbnailSaved || queueItemHasThumbnail,
        });

        if (queueItemId) {
          const claimedQueueItem = this.queueRepo.claimForDispatch(
            queueItemId,
            printerId,
            job.id,
            nowIso,
          );
          if (!claimedQueueItem) {
            throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { queueItemId });
          }
        }

        return { ok: true as const, job, previousBed, validation, expired };
      });

      if (reservation.expired.length > 0) {
        this.eventBus.emit({ type: "queue.updated", action: "expired" });
      }
      if (!reservation.ok) {
        throw reservation.error;
      }
      const reserved = reservation;

      sentToPrinter = true;
      unsettledJobId = reserved.job.id;
      try {
        await adapter.startPrint({
          jobId: reserved.job.id,
          filename,
          filePath: reserved.job.filePath,
          sha256: reserved.job.sha256,
          sizeBytes: analysis.sizeBytes,
        });
      } catch (adapterErr) {
        sentToPrinter = !isRefusedBeforeSending(adapterErr);
        // An end that the printer already reported says more about this job than the error does.
        this.printerEvents.flush(printerId, jobEndEvent(reserved.job.id));
        const failed: FailedStart = {
          actor,
          printerId,
          jobId: reserved.job.id,
          queueItemId,
          error: adapterErr,
          failedAt: new Date().toISOString(),
        };
        if (isDeterministicPreStartError(adapterErr)) {
          unsettledJobId = null;
          this.deliverRefusedStart(failed);
        } else {
          this.announceFailedStart(failed, this.writeFailedStart(failed, false));
          unsettledJobId = null;
        }
        throw adapterErr;
      }

      // If the print already ended, it is saved as ended before anyone is told that it is printing.
      this.printerEvents.flush(printerId, jobEndEvent(reserved.job.id));

      let dispatchedQueueItem: StoredQueueItem | null = null;
      const startedIso = new Date().toISOString();
      if (queueItemId && this.queueRepo) {
        dispatchedQueueItem = this.queueRepo.markDispatched(
          queueItemId,
          reserved.job.id,
          startedIso,
        );
      }

      // Only transition `starting -> printing` if not already canceled/completed/failed concurrently.
      const printingJob =
        this.jobsRepo.updateStateIfCurrent(
          reserved.job.id,
          "starting",
          "printing",
          { startedAt: startedIso },
        ) ??
        this.jobsRepo.findById(reserved.job.id) ??
        reserved.job;

      const publicJob = toPublicJob(printingJob);
      if (printingJob.state === "printing" || printingJob.state === "paused") {
        this.eventBus.emit({ type: "job.updated", job: publicJob });
        this.auditRepo.record({
          userId: actor.id,
          printerId,
          action: queueItemId ? "queue.dispatched" : "print.started",
          details: {
            jobId: printingJob.id,
            filename,
            sha256: printingJob.sha256,
            ...(queueItemId ? { queueItemId } : {}),
          },
        });
        this.eventBus.emit({
          type: "printer.bed_state",
          printerId,
          bedState: "printing",
          bedConfirmedBy: reserved.previousBed.bedConfirmedBy,
          bedConfirmedAt: reserved.previousBed.bedConfirmedAt,
          bedConfirmExpiresAt: null,
        });
      }
      if (queueItemId) {
        this.eventBus.emit({
          type: "queue.updated",
          action: "dispatched",
          itemId: queueItemId,
          printerId,
        });
      }

      return {
        job: publicJob,
        validation: reserved.validation,
        ...(dispatchedQueueItem
          ? { queueItem: toPublicQueueItem(dispatchedQueueItem) }
          : {}),
      };
    } catch (err) {
      if (queueItemId && unsettledJobId) {
        this.settleQueueItem(printerId, queueItemId, unsettledJobId);
      }
      // Queue starts keep their errors as they are: the queue has its own rule for them.
      throw queueItemId ? err : markSentToPrinter(err, sentToPrinter);
    } finally {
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
    await this.controlRunningPrint(actor, printerId, {
      send: (adapter) => adapter.pause(),
      nextState: "paused",
      auditAction: "print.paused",
    });
  }

  async resumePrint(actor: SessionUser, printerId: string): Promise<void> {
    await this.controlRunningPrint(actor, printerId, {
      send: (adapter) => adapter.resume(),
      nextState: "printing",
      auditAction: "print.resumed",
    });
  }

  private async controlRunningPrint(
    actor: SessionUser,
    printerId: string,
    control: {
      send: (adapter: ReturnType<AdapterRegistry["getOrCreate"]>) => Promise<void>;
      nextState: "paused" | "printing";
      auditAction: "print.paused" | "print.resumed";
    },
  ): Promise<void> {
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
      if (capturedJob && this.printerEvents.flushPendingJobEnd(printerId, capturedJob.id)) {
        // The job ended before we sent anything. A new print may already be on the machine.
        throw new AppError("PRINT_JOB_NOT_ACTIVE", 409, { printerId });
      }
      const adapter = this.registry.getOrCreate(profile);
      await control.send(adapter);
      if (capturedJob && this.printerEvents.flushPendingJobEnd(printerId, capturedJob.id)) {
        return;
      }

      const updated = withImmediateTransaction(this.db, () => {
        if (
          this.cancelingPrinters.has(printerId) ||
          (this.cancelEpochs.get(printerId) ?? 0) !== cancelEpoch
        ) {
          return null;
        }
        const nextJob = capturedJob
          ? this.jobsRepo.updateStateIfActive(capturedJob.id, control.nextState)
          : null;
        if (!capturedJob || nextJob) {
          this.auditRepo.record({
            userId: actor.id,
            printerId,
            action: control.auditAction,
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
      // The command goes first. SQLite can refuse a write or hold it for seconds.
      try {
        await adapter.cancel();
      } catch (err) {
        if (!capturedJob) this.printerService.revokeBedAfterFailedCancel(printerId, actor.id);
        throw err;
      }

      const finishedAt = new Date().toISOString();
      const save = () =>
        this.recordManualCancelEnd({
          printerId,
          jobId: capturedJob?.id ?? null,
          outcome: "canceled",
          finishedAt,
          actorId: actor.id,
          details: { jobId: capturedJob?.id ?? null },
        });
      if (capturedJob) {
        this.printerEvents.saveJobCancelOrKeep(
          printerId,
          capturedJob.id,
          actor.id,
          save,
        );
      } else {
        this.printerEvents.saveOrKeep(printerId, cancelWithoutJobEvent(actor.id), save);
      }
      this.pruneStoredGcodeFilesInBackground();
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
    if (this.printerEvents.flushPendingJobEnd(printerId, jobId)) {
      return;
    }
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
    if (this.printerEvents.flushPendingJobEnd(printerId, jobId)) {
      return;
    }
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
    this.finishJobFromPrinter(printerId, jobId, "completed", { jobId });
  }

  handleAdapterJobCanceled(printerId: string, jobId: string): void {
    this.finishJobFromPrinter(printerId, jobId, "canceled", {
      jobId,
      source: "printer_or_daemon",
    });
  }

  handleAdapterJobFailed(
    printerId: string,
    jobId: string,
    reason: string,
  ): void {
    this.finishJobFromPrinter(printerId, jobId, "failed", { jobId, reason });
  }

  private finishJobFromPrinter(
    printerId: string,
    jobId: string,
    outcome: JobOutcome,
    details: Record<string, unknown>,
  ): void {
    const finishedAt = new Date().toISOString();
    this.printerEvents.deliver(printerId, jobEndEvent(jobId), () => {
      if (
        this.recordPrinterReportedEnd({
          printerId,
          jobId,
          outcome,
          finishedAt,
          actorId: null,
          details,
        })
      ) {
        this.pruneStoredGcodeFilesInBackground();
      }
    });
  }

  /**
   * For a start with proof that nothing was printed. Everything about it is saved together, now
   * or once SQLite accepts it, and only the write is repeated. The item goes back to the queue,
   * where starting it again takes a new bed confirmation and a new request.
   */
  private deliverRefusedStart(failed: FailedStart): void {
    const { printerId, jobId } = failed;
    const cancelEpoch = this.cancelEpochs.get(printerId) ?? 0;
    this.printerEvents.deliver(printerId, startRefusedEvent(jobId), () => {
      // Before this is saved, the printer may still report an end and someone may still cancel.
      this.printerEvents.flush(printerId, jobEndEvent(jobId));
      const mayRequeue = (this.cancelEpochs.get(printerId) ?? 0) === cancelEpoch;
      this.announceFailedStart(
        failed,
        withImmediateTransaction(this.db, () => this.writeFailedStart(failed, mayRequeue)),
      );
    });
  }

  private writeFailedStart(failed: FailedStart, mayRequeue: boolean): SavedFailedStart {
    const { actor, printerId, jobId, queueItemId, error, failedAt } = failed;
    const errorCode = error instanceof AppError ? error.code : "ADAPTER_ERROR";
    const job = this.jobsRepo.updateStateIfActive(jobId, "failed", {
      finishedAt: failedAt,
      errorCode,
    });

    // Adapter failures are ambiguous unless proven pre-start; always fail-closed on bed state.
    // Preserve `occupied` when an early terminal event already finalized the job.
    const keepsBed =
      job === null && this.printersRepo.findById(printerId)?.bedState === "occupied";
    const unknownBed = transitionToUnknown();
    const printer = keepsBed
      ? null
      : this.printersRepo.updateBedState(
          printerId,
          unknownBed.bedState,
          unknownBed.bedConfirmedBy,
          unknownBed.bedConfirmedAt,
        );

    // R1: Revert dispatching -> queued ONLY on deterministic pre-start failures.
    // Ambiguous timeouts / 5xx / ADAPTER_ERROR NEVER auto-requeue (fail-closed against
    // double physical print); instead associate with the failed job for human inspection.
    let queueItem: StoredQueueItem | null = null;
    if (queueItemId) {
      queueItem =
        mayRequeue && job
          ? this.queueRepo.revertDispatchToQueued(queueItemId, jobId, failedAt)
          : this.queueRepo.markDispatched(queueItemId, jobId, failedAt);
    }

    this.auditRepo.record({
      userId: actor.id,
      printerId,
      action: "print.start_failed",
      details: {
        jobId,
        errorCode,
        ...(error instanceof AppError && error.details?.["moonrakerPrintQueued"] === true
          ? { moonrakerPrintQueued: true }
          : {}),
        ...(queueItemId
          ? { queueItemId, requeuedPreStart: queueItem?.status === "queued" }
          : {}),
      },
    });
    return { job, printer, queueItem };
  }

  private announceFailedStart(
    { printerId }: FailedStart,
    { job, printer, queueItem }: SavedFailedStart,
  ): void {
    if (job) {
      this.eventBus.emit({ type: "job.updated", job: toPublicJob(job) });
    }
    if (printer) {
      this.eventBus.emit({
        type: "printer.bed_state",
        printerId,
        bedState: printer.bedState,
        bedConfirmedBy: printer.bedConfirmedBy,
        bedConfirmedAt: printer.bedConfirmedAt,
        bedConfirmExpiresAt: null,
      });
    }
    if (queueItem) {
      this.eventBus.emit({
        type: "queue.updated",
        action: queueItem.status === "queued" ? "updated" : "dispatched",
        itemId: queueItem.id,
        printerId,
      });
    }
    this.pruneStoredGcodeFilesInBackground();
  }

  /**
   * Marks the queue item of a print that was sent as dispatched, now or once SQLite accepts it.
   * It never goes back to `queued`, and an item that belongs to another job is left alone.
   */
  private settleQueueItem(printerId: string, queueItemId: string, jobId: string): void {
    const nowIso = new Date().toISOString();
    this.printerEvents.deliver(printerId, queueItemEvent(jobId), () => {
      const item =
        this.queueRepo.markDispatched(queueItemId, jobId, nowIso) ??
        this.queueRepo.findById(queueItemId);
      if (item?.status !== "dispatched" || item.dispatchedJobId !== jobId) return;
      this.eventBus.emit({
        type: "queue.updated",
        action: "dispatched",
        itemId: queueItemId,
        printerId,
      });
    });
  }

  /**
   * Records a cancel requested by a person. Always marks the bed occupied and writes
   * the audit entry, even without a Hub job or when the job has already ended.
   */
  private recordManualCancelEnd(
    end: PrintEnd & { outcome: "canceled"; actorId: string },
  ): void {
    const { updatedJob, updatedPrinter } = withImmediateTransaction(
      this.db,
      () => {
        const updatedJob = this.closeActiveJob(end);
        const updatedPrinter = this.writeOccupiedBedAndAudit(end);
        return { updatedJob, updatedPrinter };
      },
    );
    this.announcePrintEnd(end.printerId, updatedJob, updatedPrinter);
  }

  /**
   * Records a print end reported by the printer or daemon. Only updates the bed,
   * writes the audit entry, and notifies listeners if the job was still active.
   */
  private recordPrinterReportedEnd(
    end: PrintEnd & { jobId: string; actorId: null },
  ): boolean {
    const saved = withImmediateTransaction(this.db, () => {
      const updatedJob = this.closeActiveJob(end);
      if (!updatedJob) {
        return null;
      }
      const updatedPrinter = this.writeOccupiedBedAndAudit(end);
      return { updatedJob, updatedPrinter };
    });

    if (!saved) {
      return false;
    }
    this.announcePrintEnd(end.printerId, saved.updatedJob, saved.updatedPrinter);
    return true;
  }

  /**
   * Records a job found active at start-up with no proof of how it ended. Marks the job failed,
   * resets the bed to `unknown` (never `occupied`), and writes the audit entry in one transaction.
   */
  private recordEndWithoutProof(
    end: PrintEnd & { jobId: string; outcome: "failed"; actorId: null },
  ): void {
    const saved = withImmediateTransaction(this.db, () => {
      const updatedJob = this.closeActiveJob(end);
      if (!updatedJob) {
        return null;
      }
      const unknown = transitionToUnknown();
      const updatedPrinter = this.printersRepo.updateBedState(
        end.printerId,
        unknown.bedState,
        unknown.bedConfirmedBy,
        unknown.bedConfirmedAt,
      );
      this.auditRepo.record({
        userId: null,
        printerId: end.printerId,
        action: "print.failed",
        details: end.details,
      });
      return { updatedJob, updatedPrinter };
    });
    if (saved) {
      this.announcePrintEnd(end.printerId, saved.updatedJob, saved.updatedPrinter);
    }
  }

  private closeActiveJob(end: PrintEnd): StoredJob | null {
    if (!end.jobId) {
      return null;
    }
    return this.jobsRepo.updateStateIfActive(end.jobId, end.outcome, {
      finishedAt: end.finishedAt,
      ...(end.outcome === "failed" ? { errorCode: "ADAPTER_ERROR" } : {}),
    });
  }

  private writeOccupiedBedAndAudit(end: PrintEnd): PrinterProfile | null {
    const nextBed = transitionToOccupied();
    const updatedPrinter = this.printersRepo.updateBedState(
      end.printerId,
      nextBed.bedState,
      nextBed.bedConfirmedBy,
      nextBed.bedConfirmedAt,
    );
    this.auditRepo.record({
      userId: end.actorId,
      printerId: end.printerId,
      action: `print.${end.outcome}`,
      details: end.details,
    });
    return updatedPrinter;
  }

  private announcePrintEnd(
    printerId: string,
    updatedJob: StoredJob | null,
    updatedPrinter: PrinterProfile | null,
  ): void {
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
        bedConfirmExpiresAt: computeBedConfirmExpiresAt(
          updatedPrinter,
          this.config.bedConfirmTtlHours,
        ),
      });
    }
  }

  private checkStartGuards(
    actor: SessionUser,
    profile: ReturnType<PrinterService["requirePrinter"]>,
    operationalState: Parameters<typeof evaluatePrintStartGuard>[0]["operationalState"],
    analysis: Awaited<ReturnType<GcodeStore["ingestStream"]>>["analysis"],
    options: StartPrintOptions,
    nowMs: number,
    queueItemId?: string | undefined,
  ):
    | {
        ok: true;
        validation: GcodeValidationResult;
        queueItemHasThumbnail: boolean;
        expiredQueueItems: StoredQueueItem[];
      }
    | {
        ok: false;
        error: AppError;
        expiredQueueItems: StoredQueueItem[];
      } {
    const nowIso = new Date(nowMs).toISOString();
    let actorRole = actor.role;
    if (this.usersRepo) {
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        return {
          ok: false,
          error: new AppError("UNAUTHORIZED", 401),
          expiredQueueItems: [],
        };
      }
      actorRole = freshActor.role;
    }
    // Re-check session validity after streaming upload (which can take 30-180s over Wi-Fi)
    // so logout, password change, or TTL expiration mid-upload NEVER starts a physical print.
    if (this.sessionsRepo && options.sessionTokenHash) {
      const validSession = this.sessionsRepo.findValidSession(
        options.sessionTokenHash,
        nowIso,
      );
      if (!validSession || validSession.user.id !== actor.id) {
        return {
          ok: false,
          error: new AppError("UNAUTHORIZED", 401),
          expiredQueueItems: [],
        };
      }
    }

    let queueItemHasThumbnail = false;
    const expiredQueueItems: StoredQueueItem[] = [];
    if (queueItemId) {
      if (profile.queuePaused) {
        return {
          ok: false,
          error: new AppError("QUEUE_PAUSED", 409, { printerId: profile.id }),
          expiredQueueItems,
        };
      }
      const item = this.queueRepo.findById(queueItemId);
      if (!item) {
        return {
          ok: false,
          error: new AppError("QUEUE_ITEM_NOT_FOUND", 404, { queueItemId }),
          expiredQueueItems,
        };
      }
      if (isQueueItemExpired(item, nowMs)) {
        expiredQueueItems.push(item);
        return {
          ok: false,
          error: new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { queueItemId }),
          expiredQueueItems,
        };
      }
      if (item.status !== "queued" || item.skipped) {
        return {
          ok: false,
          error: new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { queueItemId }),
          expiredQueueItems,
        };
      }
      if (!doesQueueItemMatchPrinter(item, profile)) {
        return {
          ok: false,
          error: new AppError("QUEUE_PRINTER_INCOMPATIBLE", 422, {
            queueItemId,
            printerId: profile.id,
          }),
          expiredQueueItems,
        };
      }
      const activeItems = this.queueRepo.listActive();
      let nonExpiredActiveItems: StoredQueueItem[] | null = null;
      for (let i = 0; i < activeItems.length; i += 1) {
        const activeItem = activeItems[i]!;
        if (isQueueItemExpired(activeItem, nowMs)) {
          if (nonExpiredActiveItems === null) {
            nonExpiredActiveItems = activeItems.slice(0, i);
          }
          expiredQueueItems.push(activeItem);
        } else if (nonExpiredActiveItems !== null) {
          nonExpiredActiveItems.push(activeItem);
        }
      }
      const headItem = findNextEligibleItemForPrinter(
        nonExpiredActiveItems ?? activeItems,
        profile,
      );
      if (!headItem || headItem.id !== queueItemId) {
        return {
          ok: false,
          error: new AppError("QUEUE_NOT_HEAD", 409, {
            nextQueueItemId: headItem?.id ?? null,
            nextFilename: headItem?.filename ?? null,
            requestedQueueItemId: queueItemId,
          }),
          expiredQueueItems,
        };
      }
      queueItemHasThumbnail = item.hasThumbnail;
    } else if (this.queueRepo) {
      const queueDecision = shouldBlockDirectPrintForQueue({
        printer: profile,
        activeQueueItems: this.queueRepo.listActive(),
        overrideQueue: Boolean(options.overrideQueue),
        actorIsAdmin: isAdminRole(actorRole),
      });
      if (queueDecision.blocked) {
        return {
          ok: false,
          error: new AppError(
            queueDecision.code ?? "QUEUE_NOT_HEAD",
            queueDecision.statusCode ?? 409,
            queueDecision.details,
          ),
          expiredQueueItems,
        };
      }
    }

    const activeJob = this.jobsRepo.findActiveForPrinter(profile.id);
    const validation = validateGcodeForPrinter(analysis, toValidationProfile(profile));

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
      return {
        ok: false,
        error: new AppError(decision.code, decision.statusCode, decision.details),
        expiredQueueItems,
      };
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
      return {
        ok: false,
        error: new AppError("GCODE_DUPLICATE_RECENT", 409, {
          previousJobId: recentMatch?.id,
        }),
        expiredQueueItems,
      };
    }

    return { ok: true, validation, queueItemHasThumbnail, expiredQueueItems };
  }

  private checkFastPreconditions(
    profile: ReturnType<PrinterService["requirePrinter"]>,
    actor: SessionUser,
    options: StartPrintOptions,
  ): AppError | null {
    const overrideBlock = checkDirectPrintQueueOverride(
      Boolean(options.overrideQueue),
      isAdminRole(actor.role),
    );
    if (overrideBlock) {
      return new AppError(
        overrideBlock.code ?? "FORBIDDEN",
        overrideBlock.statusCode ?? 403,
        overrideBlock.details,
      );
    }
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
    const bed = evaluatePrinterBedReadiness(
      profile,
      Date.now(),
      this.config.bedConfirmTtlHours,
    );
    if (!bed.ready) {
      return new AppError(bed.code, 409, {
        bedState: profile.bedState,
        bedConfirmedAt: profile.bedConfirmedAt,
      });
    }
    if (this.queueRepo) {
      const queueDecision = shouldBlockDirectPrintForQueue({
        printer: profile,
        activeQueueItems: this.queueRepo.listActive(),
        overrideQueue: Boolean(options.overrideQueue),
        actorIsAdmin: isAdminRole(actor.role),
      });
      if (queueDecision.blocked) {
        return new AppError(
          queueDecision.code ?? "QUEUE_NOT_HEAD",
          queueDecision.statusCode ?? 409,
          queueDecision.details,
        );
      }
    }
    return null;
  }
}

const DETERMINISTIC_PRE_START_ERROR_CODES = new Set([
  "BED_NOT_CONFIRMED",
  "BED_CONFIRMATION_EXPIRED",
  "PRINTER_STORAGE_LOW",
  "PRINTER_OFFLINE",
  "PRINTER_BUSY",
  "PRINTER_MAINTENANCE",
  "GCODE_CHECKSUM_MISMATCH",
]);

function isDeterministicPreStartError(err: unknown): boolean {
  if (!(err instanceof AppError)) {
    return false;
  }
  if (
    err.details?.["preStartConfirmedNotStarted"] === false ||
    err.details?.["moonrakerPrintQueued"] === true
  ) {
    return false;
  }
  if (DETERMINISTIC_PRE_START_ERROR_CODES.has(err.code)) {
    return true;
  }
  // Only revert to queued when the adapter explicitly confirmed the print was neither
  // started nor queued (e.g. pre-dispatch Moonraker checkStorage or Marlin /ensure failure,
  // Moonraker 401/403 auth rejection, or print_started:false + print_queued:false).
  // Arbitrary 4xx (such as 408/409), 5xx, network errors, and print_queued:true/missing stay conservative.
  return err.details?.["preStartConfirmedNotStarted"] === true;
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
