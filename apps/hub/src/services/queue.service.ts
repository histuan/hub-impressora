import { stat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import {
  analyzeGcodeFile,
  validateGcodeForPrinter,
  type GcodeAnalysis,
} from "@lapin/gcode";
import {
  AppError,
  isAdminRole,
  normalizePrinterModel,
  printerModelsMatch,
  type EnqueueFromJobInput,
  type EnqueueStagedInput,
  type EventCursor,
  type GcodeMultiAnalyzeResponse,
  type PatchQueueAdminInput,
  type PrintJob,
  type PrinterProfile,
  type QueueItem,
  type QueueSnapshotResponse,
  type QueueTargetScope,
  type SessionUser,
  type StagedUnavailableReason,
  type StartQueuedItemInput,
  type UserRole,
} from "@lapin/shared";
import type { HubConfig } from "../config.js";
import {
  doesQueueItemMatchPrinter,
  estimateQueueTimeline,
  rankPrintersForGcodeAnalysis,
  type QueuePrinterSnapshot,
} from "../core/queue-policy.js";
import type { AuditRepository } from "../db/audit.repo.js";
import { withImmediateTransaction } from "../db/database.js";
import type { JobsRepository, StoredJob } from "../db/jobs.repo.js";
import type { PrintersRepository } from "../db/printers.repo.js";
import {
  toPublicQueueItem,
  type QueueRepository,
  type StoredQueueItem,
} from "../db/queue.repo.js";
import type { SessionsRepository } from "../db/sessions.repo.js";
import type { UsersRepository } from "../db/users.repo.js";
import type { HubEventBus } from "../events/event-bus.js";
import type { GcodeStore } from "../storage/gcode-store.js";
import type { StagedUploadStore } from "../storage/staged-upload.store.js";
import type { PrintService } from "./print.service.js";
import type { PrinterService } from "./printer.service.js";

export interface EnqueueUploadedInput {
  targetScope: QueueTargetScope;
  targetPrinterId?: string | null | undefined;
  copies: number;
  note?: string | null | undefined;
  confirmWarnings: boolean;
  sessionTokenHash?: string | undefined;
}

export class QueueService {
  // Async serialization queue shared across all enqueue paths so optional
  // `LAPIN_QUEUE_MAX_STORAGE_MB` quota checks stay atomic without synchronous disk I/O inside SQLite transactions (M01).
  private quotaSerializationChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: DatabaseSync,
    private readonly printersRepo: PrintersRepository,
    private readonly jobsRepo: JobsRepository,
    private readonly queueRepo: QueueRepository,
    private readonly auditRepo: AuditRepository,
    private readonly printerService: PrinterService,
    private readonly printService: PrintService,
    private readonly gcodeStore: GcodeStore,
    private readonly stagedUploadStore: StagedUploadStore,
    private readonly eventBus: HubEventBus,
    private readonly config: HubConfig,
    private readonly usersRepo: UsersRepository,
    private readonly sessionsRepo: SessionsRepository,
  ) {}

  async analyzeMultiPrinterUpload(
    actor: SessionUser,
    filename: string,
    stream: Readable,
    options?: {
      replaceStagedId?: string | undefined;
      sessionTokenHash?: string | undefined;
      onCursor?: ((cursor: EventCursor) => void) | undefined;
    },
  ): Promise<GcodeMultiAnalyzeResponse> {
    this.assertFreshSession(actor, options?.sessionTokenHash);

    let stored: Awaited<ReturnType<GcodeStore["ingestStream"]>>;
    try {
      stored = await this.printService.runWithPersistUploadSlot(
        async (activeUploads) => {
          try {
            return await this.gcodeStore.ingestStream(stream, {
              persist: true,
              activeUploads,
              onBeforeDiskFull: () => this.printService.pruneStoredGcodeFiles(0),
            });
          } catch (err) {
            if (!stream.readableEnded && !stream.destroyed) {
              stream.resume();
            }
            throw err;
          }
        },
      );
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
        isReferencedInDb: () =>
          this.printService.isSha256ReferencedAnywhere(sha),
      });
    };

    try {
      this.assertFreshSession(actor, options?.sessionTokenHash);
      this.printService.expireStaleQueueItems();

      const cursor = this.eventBus.getCursor();
      options?.onCursor?.(cursor);
      const nowMs = Date.now();
      const snapshots = await this.loadPrinterSnapshots(actor.role);
      const activeItems = this.queueRepo.listActive();
      const timeline = estimateQueueTimeline(
        activeItems,
        snapshots,
        nowMs,
        this.config.bedConfirmTtlHours,
      );
      const ranked = rankPrintersForGcodeAnalysis(
        analysis,
        snapshots,
        activeItems,
        nowMs,
        this.config.bedConfirmTtlHours,
      );

      const eligibleDup =
        timeline.items.find(
          (item) =>
            item.sha256 === sha &&
            (item.status === "queued" || item.status === "dispatching") &&
            !item.skipped,
        ) ?? null;
      const skippedDup =
        eligibleDup === null
          ? (timeline.items.find(
              (item) =>
                item.sha256 === sha &&
                item.status === "queued" &&
                item.skipped,
            ) ?? null)
          : null;

      let stagedUploadId: string | null = null;
      let stagedExpiresAt: string | null = null;
      let stagedUnavailableReason: StagedUnavailableReason | null = null;

      const releasePriorStagedIfAny = async (): Promise<void> => {
        if (!options?.replaceStagedId) return;
        try {
          await this.stagedUploadStore.releaseByUser(
            options.replaceStagedId,
            actor.id,
          );
        } catch {
          // Ignore foreign or already-expired replaceStagedId when cleaning up replaced tab preview
        }
      };

      const hasCompatiblePrinter = ranked.matches.some((m) => m.compatible);
      if (!analysis.isBinary && filePath !== null && hasCompatiblePrinter) {
        const stagedResult = await this.stagedUploadStore.stageWithReason(
          {
            userId: actor.id,
            filename,
            sha256: sha,
            filePath,
            sizeBytes: analysis.sizeBytes,
            replaceStagedId: options?.replaceStagedId,
          },
          nowMs,
        );
        if (stagedResult.entry) {
          stagedUploadId = stagedResult.entry.id;
          stagedExpiresAt = new Date(stagedResult.entry.expiresAtMs).toISOString();
          // Release transient ingest ref while keeping the file protected by StagedUploadStore.
          await releaseRef();
        } else {
          stagedUnavailableReason = stagedResult.unavailableReason;
          await cleanupOrphanFile();
        }
      } else {
        // Invalid / binary / universally incompatible files are never staged and unlinked immediately.
        // Also release any replaced staging entry from the same tab so it does not linger until TTL.
        await releasePriorStagedIfAny();
        await cleanupOrphanFile();
      }

      return {
        filename,
        sha256: sha,
        sizeBytes: analysis.sizeBytes,
        metadata: analysis.metadata,
        detectedModel: ranked.detectedModel,
        detectedModelLabel: ranked.detectedModelLabel,
        duplicateInQueuePosition: eligibleDup?.positionInModel ?? null,
        duplicateInQueueSkipped: eligibleDup === null && skippedDup !== null,
        duplicateInQueueModelLabel:
          eligibleDup?.targetModelLabel ?? skippedDup?.targetModelLabel ?? null,
        stagedUploadId,
        stagedExpiresAt,
        stagedUnavailableReason,
        matches: ranked.matches,
        recommendedMode: ranked.recommendedMode,
        recommendedPrinterId: ranked.recommendedPrinterId,
      };
    } catch (err) {
      if (options?.replaceStagedId) {
        try {
          await this.stagedUploadStore.releaseByUser(
            options.replaceStagedId,
            actor.id,
          );
        } catch {
          // Best-effort cleanup of replaced tab preview on error
        }
      }
      await cleanupOrphanFile();
      throw err;
    }
  }

  async releaseStagedUpload(
    actor: SessionUser,
    stagedUploadId: string,
  ): Promise<boolean> {
    this.assertFreshSession(actor);
    return this.stagedUploadStore.releaseByUser(stagedUploadId, actor.id);
  }

  async getQueueSnapshot(viewerRole: UserRole): Promise<QueueSnapshotResponse> {
    this.printService.expireStaleQueueItems();
    const nowMs = Date.now();
    const snapshots = await this.loadPrinterSnapshots(viewerRole);
    const activeItems = this.queueRepo.listActive().map(toPublicQueueItem);
    const timeline = estimateQueueTimeline(
      activeItems,
      snapshots,
      nowMs,
      this.config.bedConfirmTtlHours,
    );
    return {
      items: timeline.items,
      modelSummaries: timeline.modelSummaries,
      nextByPrinterId: timeline.nextByPrinterId,
      serverTime: new Date(nowMs).toISOString(),
    };
  }

  async getQueueThumbnail(queueItemId: string): Promise<Buffer | null> {
    const item = this.queueRepo.findById(queueItemId);
    if (!item || !item.hasThumbnail) {
      return null;
    }
    return this.gcodeStore.readThumbnail(item.sha256);
  }

  async enqueueUploaded(
    actor: SessionUser,
    filename: string,
    stream: Readable,
    input: EnqueueUploadedInput,
  ): Promise<QueueItem[]> {
    this.assertFreshSession(actor, input.sessionTokenHash);

    let stored: Awaited<ReturnType<GcodeStore["ingestStream"]>>;
    try {
      stored = await this.printService.runWithPersistUploadSlot(
        async (activeUploads) => {
          try {
            return await this.gcodeStore.ingestStream(stream, {
              persist: true,
              activeUploads,
              onBeforeDiskFull: () => this.printService.pruneStoredGcodeFiles(0),
            });
          } catch (err) {
            if (!stream.readableEnded && !stream.destroyed) {
              stream.resume();
            }
            throw err;
          }
        },
      );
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
        isReferencedInDb: () =>
          this.printService.isSha256ReferencedAnywhere(sha),
      });
    };

    if (!filePath || analysis.isBinary) {
      await cleanupOrphanFile();
      throw new AppError("GCODE_BINARY_UNSUPPORTED", 422);
    }

    let persisted = false;
    try {
      const items = await this.persistValidatedQueueBatch({
        actor,
        filename,
        filePath,
        analysis,
        targetScope: input.targetScope,
        targetPrinterId: input.targetPrinterId ?? null,
        copies: input.copies,
        note: input.note ?? null,
        confirmWarnings: input.confirmWarnings,
        sourceJobId: null,
        auditAction: "queue.enqueued",
        sessionTokenHash: input.sessionTokenHash,
      });
      persisted = true;
      return items;
    } catch (err) {
      if (!persisted) {
        await cleanupOrphanFile();
      }
      throw err;
    } finally {
      await releaseRef();
    }
  }

  async enqueueStaged(
    actor: SessionUser,
    input: EnqueueStagedInput,
    sessionTokenHash?: string,
  ): Promise<QueueItem[]> {
    this.assertFreshSession(actor, sessionTokenHash);

    const acquired = this.stagedUploadStore.acquireForConsume(
      input.stagedUploadId,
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
          throw new AppError("STAGED_UPLOAD_EXPIRED", 409, {
            stagedUploadId: input.stagedUploadId,
          });
        }
        throw err;
      }

      if (analysis.sha256 !== acquired.entry.sha256) {
        consumeStaged = true;
        throw new AppError("GCODE_CHECKSUM_MISMATCH", 409, {
          stagedUploadId: input.stagedUploadId,
        });
      }

      // Used from here on: a failure while saving may still have saved the items.
      used = true;
      return await this.persistValidatedQueueBatch({
        actor,
        filename: acquired.entry.filename,
        filePath: acquired.entry.filePath,
        analysis,
        targetScope: input.targetScope,
        targetPrinterId: input.targetPrinterId ?? null,
        copies: input.copies,
        note: input.note ?? null,
        confirmWarnings: input.confirmWarnings,
        sourceJobId: null,
        auditAction: "queue.enqueued",
        sessionTokenHash,
      });
    } catch (err) {
      // An AppError is a refusal: it rolls back before anything is saved.
      if (err instanceof AppError) {
        used = false;
      }
      throw err;
    } finally {
      await acquired.release({ consume: consumeStaged, used });
    }
  }

  async enqueueFromJob(
    actor: SessionUser,
    jobId: string,
    input: EnqueueFromJobInput,
    sessionTokenHash?: string,
  ): Promise<QueueItem[]> {
    const freshActor = this.assertFreshSession(actor, sessionTokenHash);
    const job = this.jobsRepo.findById(jobId);
    if (!job) {
      throw new AppError("VALIDATION_ERROR", 404, {
        reason: "Job not found",
        jobId,
      });
    }
    if (!isAdminRole(freshActor.role) && job.userId !== freshActor.id) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Only the job owner or an admin can requeue this job",
      });
    }

    // Nothing else protects the file of an old finished job until its new queue items are saved.
    return this.gcodeStore.runWithShaHeld(job.sha256, () =>
      this.enqueueHeldJobFile(actor, job, input, sessionTokenHash),
    );
  }

  /** Second half of `enqueueFromJob`: the caller has authorized the actor and holds the file. */
  private async enqueueHeldJobFile(
    actor: SessionUser,
    job: StoredJob,
    input: EnqueueFromJobInput,
    sessionTokenHash?: string,
  ): Promise<QueueItem[]> {
    let analysis: GcodeAnalysis;
    try {
      analysis = await analyzeGcodeFile(job.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        throw new AppError("QUEUE_FILE_MISSING", 409, { jobId: job.id });
      }
      throw err;
    }

    if (analysis.sha256 !== job.sha256) {
      throw new AppError("GCODE_CHECKSUM_MISMATCH", 409, { jobId: job.id });
    }

    const detectedModel =
      analysis.metadata.printerModel !== null
        ? normalizePrinterModel(analysis.metadata.printerModel) || null
        : null;
    const allPrinters = this.printersRepo.listAll();
    const hasMatchingModelPrinter =
      detectedModel !== null &&
      allPrinters.some(
        (p) => normalizePrinterModel(p.model) === detectedModel,
      );

    let targetScope: QueueTargetScope;
    let targetPrinterId: string | null;
    if (input.targetScope) {
      targetScope = input.targetScope;
      targetPrinterId =
        targetScope === "printer"
          ? (input.targetPrinterId ?? job.printerId)
          : null;
    } else if (detectedModel !== null && hasMatchingModelPrinter) {
      targetScope = "model";
      targetPrinterId = null;
    } else {
      targetScope = "printer";
      targetPrinterId = input.targetPrinterId ?? job.printerId;
    }

    // Re-enqueuing a previously authorized job preserves confirmation for GCODE_MODEL_UNKNOWN
    // when the user explicitly triggers re-enqueue (unless explicitly passed as false).
    const confirmWarnings = input.confirmWarnings ?? true;

    return this.persistValidatedQueueBatch({
      actor,
      filename: job.filename,
      filePath: job.filePath,
      analysis,
      targetScope,
      targetPrinterId,
      copies: input.copies,
      note: input.note ?? null,
      confirmWarnings,
      sourceJobId: job.id,
      auditAction: "queue.reenqueued_from_job",
      sessionTokenHash,
    });
  }

  async startQueuedItem(
    actor: SessionUser,
    itemId: string,
    input: StartQueuedItemInput,
    sessionTokenHash?: string,
  ): Promise<{ job: PrintJob; item: QueueItem }> {
    this.assertFreshSession(actor, sessionTokenHash);
    this.printService.expireStaleQueueItems();

    const item = this.queueRepo.findById(itemId);
    if (!item) {
      throw new AppError("QUEUE_ITEM_NOT_FOUND", 404, { itemId });
    }
    if (item.status !== "queued" || item.skipped) {
      throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
    }

    const printer = this.printerService.requirePrinter(input.printerId);
    if (printer.queuePaused) {
      throw new AppError("QUEUE_PAUSED", 409, { printerId: printer.id });
    }
    if (!doesQueueItemMatchPrinter(item, printer)) {
      throw new AppError("QUEUE_PRINTER_INCOMPATIBLE", 422, {
        itemId,
        printerId: printer.id,
      });
    }

    // R2: ALWAYS re-read & verify SHA-256 + validateGcodeForPrinter against live printer profile on disk.
    let analysis: GcodeAnalysis;
    try {
      analysis = await analyzeGcodeFile(item.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        throw new AppError("QUEUE_FILE_MISSING", 409, { itemId });
      }
      throw err;
    }

    if (analysis.sha256 !== item.sha256) {
      throw new AppError("GCODE_CHECKSUM_MISMATCH", 409, { itemId });
    }

    const result = await this.printService.dispatchPreparedGcode({
      actor,
      printerId: input.printerId,
      filename: item.filename,
      filePath: item.filePath,
      analysis,
      confirmWarnings: item.confirmWarnings || input.confirmWarnings,
      allowDuplicate: true,
      sessionTokenHash,
      queueItemId: item.id,
    });

    const updatedItem =
      result.queueItem ??
      (() => {
        const refreshed = this.queueRepo.findById(item.id);
        return refreshed ? toPublicQueueItem(refreshed) : toPublicQueueItem(item);
      })();

    return { job: result.job, item: updatedItem };
  }

  updateNote(
    actor: SessionUser,
    itemId: string,
    note: string | null,
    sessionTokenHash?: string,
  ): QueueItem {
    const updated = withImmediateTransaction(this.db, () => {
      const freshActor = this.assertFreshSession(actor, sessionTokenHash);
      const existing = this.queueRepo.findById(itemId);
      if (!existing) {
        throw new AppError("QUEUE_ITEM_NOT_FOUND", 404, { itemId });
      }
      if (existing.status !== "queued") {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      if (!isAdminRole(freshActor.role) && existing.userId !== freshActor.id) {
        throw new AppError("FORBIDDEN", 403, {
          reason: "Only the owner or an admin can edit this queue note",
        });
      }
      const saved = this.queueRepo.updateNote(itemId, note);
      if (!saved) {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      this.auditRepo.record({
        userId: freshActor.id,
        printerId: saved.targetPrinterId,
        action: "queue.note_updated",
        details: { queueItemId: itemId },
      });
      return saved;
    });

    this.eventBus.emit({
      type: "queue.updated",
      action: "updated",
      itemId: updated.id,
    });
    return toPublicQueueItem(updated);
  }

  deleteItem(
    actor: SessionUser,
    itemId: string,
    reason?: string,
    sessionTokenHash?: string,
  ): QueueItem {
    const resolved = withImmediateTransaction(this.db, () => {
      const freshActor = this.assertFreshSession(actor, sessionTokenHash);
      const existing = this.queueRepo.findById(itemId);
      if (!existing) {
        throw new AppError("QUEUE_ITEM_NOT_FOUND", 404, { itemId });
      }
      if (existing.status !== "queued") {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      const isOwner = existing.userId === freshActor.id;
      if (!isAdminRole(freshActor.role) && !isOwner) {
        throw new AppError("FORBIDDEN", 403, {
          reason: "Only the owner or an admin can remove this queue item",
        });
      }
      const nextStatus = isOwner ? "canceled" : "removed";
      const saved = this.queueRepo.resolveStatus(
        itemId,
        nextStatus,
        freshActor.displayName,
        reason ?? null,
      );
      if (!saved) {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      this.auditRepo.record({
        userId: freshActor.id,
        printerId: saved.targetPrinterId,
        action: nextStatus === "canceled" ? "queue.canceled" : "queue.removed",
        details: {
          queueItemId: itemId,
          filename: saved.filename,
          reason: reason ?? null,
        },
      });
      return saved;
    });

    this.eventBus.emit({
      type: "queue.updated",
      action: "removed",
      itemId: resolved.id,
    });
    // R3: Never directly unlink `.gcode`; delegate to prune which checks jobs + print_queue + staging.
    this.printService.pruneStoredGcodeFilesInBackground();
    return toPublicQueueItem(resolved);
  }

  bulkDelete(
    actor: SessionUser,
    rawIds: readonly string[],
    reason?: string,
    sessionTokenHash?: string,
  ): string[] {
    const uniqueIds = Array.from(new Set(rawIds));
    const removedIds = withImmediateTransaction(this.db, () => {
      const freshActor = this.assertFreshSession(actor, sessionTokenHash);
      const admin = isAdminRole(freshActor.role);
      const found = this.queueRepo.findByIds(uniqueIds);

      // R5: Fail-closed atomic check — if a non-admin includes even 1 item owned by another user,
      // abort the entire batch with 403 FORBIDDEN without deleting any row.
      if (!admin) {
        for (const item of found) {
          if (item.userId !== freshActor.id) {
            throw new AppError("FORBIDDEN", 403, {
              reason: "Cannot delete queue items belonging to another user",
              queueItemId: item.id,
            });
          }
        }
      }

      const activeIds = found
        .filter((item) => item.status === "queued")
        .map((item) => item.id);
      if (activeIds.length === 0) {
        return [];
      }

      const status = admin ? "removed" : "canceled";
      const deleted = this.queueRepo.bulkResolveStatus(
        activeIds,
        status,
        freshActor.displayName,
        reason ?? null,
      );

      this.auditRepo.record({
        userId: freshActor.id,
        printerId: null,
        action: "queue.bulk_removed",
        details: {
          count: deleted.length,
          ids: deleted,
          reason: reason ?? null,
        },
      });

      return deleted;
    });

    if (removedIds.length > 0) {
      this.eventBus.emit({ type: "queue.updated", action: "removed" });
      this.printService.pruneStoredGcodeFilesInBackground();
    }
    return removedIds;
  }

  promoteItem(
    actor: SessionUser,
    itemId: string,
    sessionTokenHash?: string,
  ): QueueItem {
    const promoted = withImmediateTransaction(this.db, () => {
      const freshActor = this.assertFreshSession(actor, sessionTokenHash, "admin");
      const existing = this.queueRepo.findById(itemId);
      if (!existing) {
        throw new AppError("QUEUE_ITEM_NOT_FOUND", 404, { itemId });
      }
      if (existing.status !== "queued") {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      const saved = this.queueRepo.promoteToTop(itemId);
      if (!saved) {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      this.auditRepo.record({
        userId: freshActor.id,
        printerId: saved.targetPrinterId,
        action: "queue.promoted",
        details: { queueItemId: itemId, sortOrder: saved.sortOrder },
      });
      return saved;
    });

    this.eventBus.emit({
      type: "queue.updated",
      action: "reordered",
      itemId: promoted.id,
    });
    return toPublicQueueItem(promoted);
  }

  reorderModel(
    actor: SessionUser,
    rawTargetModel: string,
    orderedIds: readonly string[],
    sessionTokenHash?: string,
  ): void {
    // R6: Reject duplicate IDs immediately.
    const uniqueSet = new Set(orderedIds);
    if (uniqueSet.size !== orderedIds.length) {
      throw new AppError("QUEUE_REORDER_INVALID", 400, {
        reason: "Duplicate IDs in reorder payload",
      });
    }

    const normalizedModel =
      normalizePrinterModel(rawTargetModel) || rawTargetModel.trim().toLowerCase();
    if (!normalizedModel) {
      throw new AppError("QUEUE_REORDER_INVALID", 400, {
        reason: "Invalid targetModel",
      });
    }

    withImmediateTransaction(this.db, () => {
      const freshActor = this.assertFreshSession(actor, sessionTokenHash, "admin");
      const referenced = this.queueRepo.findByIds(orderedIds);
      for (const item of referenced) {
        if (item.targetModel !== normalizedModel) {
          throw new AppError("QUEUE_REORDER_INVALID", 400, {
            reason: "Reorder payload contains items from a different model",
            queueItemId: item.id,
          });
        }
      }

      this.queueRepo.reorderModel(normalizedModel, orderedIds);
      this.auditRepo.record({
        userId: freshActor.id,
        printerId: null,
        action: "queue.reordered",
        details: { targetModel: normalizedModel, count: orderedIds.length },
      });
    });

    this.eventBus.emit({ type: "queue.updated", action: "reordered" });
  }

  async updateAdminItem(
    actor: SessionUser,
    itemId: string,
    patch: PatchQueueAdminInput,
    sessionTokenHash?: string,
  ): Promise<QueueItem> {
    this.assertFreshSession(actor, sessionTokenHash, "admin");

    const preExisting = this.queueRepo.findById(itemId);
    if (!preExisting) {
      throw new AppError("QUEUE_ITEM_NOT_FOUND", 404, { itemId });
    }
    if (preExisting.status !== "queued") {
      throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
    }

    const targetChanged =
      patch.targetScope !== undefined || patch.targetPrinterId !== undefined;
    const nextScope = patch.targetScope ?? preExisting.targetScope;
    const nextPrinterId =
      nextScope === "model"
        ? null
        : patch.targetPrinterId !== undefined
          ? patch.targetPrinterId
          : preExisting.targetPrinterId;

    if (nextScope === "model" && preExisting.modelUnknown) {
      throw new AppError("QUEUE_MODEL_POOL_FORBIDDEN", 400, {
        reason: "Items with GCODE_MODEL_UNKNOWN cannot be released to a model pool",
      });
    }

    if (nextScope === "printer" && !nextPrinterId) {
      throw new AppError("VALIDATION_ERROR", 400, {
        reason: "targetPrinterId is required when targetScope is 'printer'",
      });
    }

    // R2: If retargeting a queued item, ALWAYS re-read & revalidate the `.gcode` file on disk.
    let revalidatedModel = preExisting.targetModel;
    let revalidatedModelLabel = preExisting.targetModelLabel;
    let revalidatedAnalysis: GcodeAnalysis | null = null;
    if (targetChanged) {
      try {
        revalidatedAnalysis = await analyzeGcodeFile(preExisting.filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          throw new AppError("QUEUE_FILE_MISSING", 409, { itemId });
        }
        throw err;
      }
      if (revalidatedAnalysis.sha256 !== preExisting.sha256) {
        throw new AppError("GCODE_CHECKSUM_MISMATCH", 409, { itemId });
      }
    }

    const updated = withImmediateTransaction(this.db, () => {
      const freshActor = this.assertFreshSession(actor, sessionTokenHash, "admin");
      const existing = this.queueRepo.findById(itemId);
      if (!existing) {
        throw new AppError("QUEUE_ITEM_NOT_FOUND", 404, { itemId });
      }
      if (existing.status !== "queued") {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      if (nextScope === "model" && existing.modelUnknown) {
        throw new AppError("QUEUE_MODEL_POOL_FORBIDDEN", 400);
      }

      if (targetChanged && revalidatedAnalysis) {
        if (nextScope === "printer" && nextPrinterId) {
          const targetPrinter = this.printerService.requirePrinter(nextPrinterId);
          const validation = validateGcodeForPrinter(revalidatedAnalysis, {
            model: targetPrinter.model,
            bedX: targetPrinter.bedX,
            bedY: targetPrinter.bedY,
            bedZ: targetPrinter.bedZ,
            maxNozzleTemp: targetPrinter.maxNozzleTemp,
            maxBedTemp: targetPrinter.maxBedTemp,
          });
          if (!validation.ok) {
            throw new AppError("QUEUE_PRINTER_INCOMPATIBLE", 422, {
              errors: validation.errors,
              printerId: targetPrinter.id,
            });
          }
          revalidatedModel =
            normalizePrinterModel(targetPrinter.model) ||
            targetPrinter.model.toLowerCase();
          revalidatedModelLabel = targetPrinter.model;
        } else if (nextScope === "model") {
          const matchingPrinters = this.printersRepo
            .listAll()
            .filter(
              (p) => normalizePrinterModel(p.model) === existing.targetModel,
            );
          const anyCompatible = matchingPrinters.some(
            (p) =>
              validateGcodeForPrinter(revalidatedAnalysis!, {
                model: p.model,
                bedX: p.bedX,
                bedY: p.bedY,
                bedZ: p.bedZ,
                maxNozzleTemp: p.maxNozzleTemp,
                maxBedTemp: p.maxBedTemp,
              }).ok,
          );
          if (!anyCompatible) {
            throw new AppError("QUEUE_PRINTER_INCOMPATIBLE", 422, {
              targetModel: existing.targetModel,
            });
          }
          revalidatedModelLabel =
            matchingPrinters[0]?.model ?? existing.targetModelLabel;
        }
      }

      const saved = this.queueRepo.updateAdminFields(itemId, {
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.skipped !== undefined ? { skipped: patch.skipped } : {}),
        ...(patch.skipReason !== undefined
          ? { skipReason: patch.skipReason }
          : {}),
        ...(targetChanged
          ? {
              targetScope: nextScope,
              targetPrinterId: nextPrinterId,
              targetModel: revalidatedModel,
              targetModelLabel: revalidatedModelLabel,
            }
          : {}),
        ...(patch.note !== undefined ? { note: patch.note } : {}),
      });
      if (!saved) {
        throw new AppError("QUEUE_ITEM_NOT_ACTIVE", 409, { itemId });
      }
      this.auditRepo.record({
        userId: freshActor.id,
        printerId: saved.targetPrinterId,
        action: "queue.updated",
        details: {
          queueItemId: itemId,
          priority: saved.priority,
          skipped: saved.skipped,
          targetScope: saved.targetScope,
          targetPrinterId: saved.targetPrinterId,
        },
      });
      return saved;
    });

    this.eventBus.emit({
      type: "queue.updated",
      action: "updated",
      itemId: updated.id,
    });
    return toPublicQueueItem(updated);
  }

  private async persistValidatedQueueBatch(input: {
    actor: SessionUser;
    filename: string;
    filePath: string;
    analysis: GcodeAnalysis;
    targetScope: QueueTargetScope;
    targetPrinterId: string | null;
    copies: number;
    note: string | null;
    confirmWarnings: boolean;
    sourceJobId: string | null;
    auditAction: "queue.enqueued" | "queue.reenqueued_from_job";
    sessionTokenHash?: string | undefined;
  }): Promise<QueueItem[]> {
    const copies = Math.trunc(input.copies);
    if (!Number.isFinite(copies) || copies < 1 || copies > 10) {
      throw new AppError("VALIDATION_ERROR", 400, {
        reason: "copies must be an integer between 1 and 10",
      });
    }

    const persistBatch = async (): Promise<QueueItem[]> => {
      // Optional queue storage limit check (for new unique sha256 only).
      if (
        this.config.queueMaxStorageMb > 0 &&
        !this.queueRepo.hasActiveSha256(input.analysis.sha256)
      ) {
        const currentBytes = await this.computeCurrentQueueUniqueBytes();
        const maxBytes = this.config.queueMaxStorageMb * 1024 * 1024;
        if (currentBytes + input.analysis.sizeBytes > maxBytes) {
          throw new AppError("QUEUE_STORAGE_LIMIT_EXCEEDED", 409, {
            currentBytes,
            incomingBytes: input.analysis.sizeBytes,
            maxBytes,
          });
        }
      }

      // Validate before persisting thumbnail PNG so rejected enqueues never write orphan thumbs.
      const preTarget = this.resolveAndValidateTarget(
        input.analysis,
        input.targetScope,
        input.targetPrinterId,
        input.confirmWarnings,
      );

      const candidateThumb = input.analysis.metadata.thumbnail?.dataBase64 ?? null;
      const thumbnailSaved =
        candidateThumb !== null
          ? await this.gcodeStore.saveThumbnail(
              input.analysis.sha256,
              candidateThumb,
            )
          : false;

      const created = withImmediateTransaction(this.db, () => {
        const freshActor = this.assertFreshSession(
          input.actor,
          input.sessionTokenHash,
        );
        // Re-validate against live printers inside the transaction to prevent concurrent admin edits bypass.
        const target = this.resolveAndValidateTarget(
          input.analysis,
          input.targetScope,
          input.targetPrinterId,
          input.confirmWarnings,
        );

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresAt =
          this.config.queueExpireDays > 0
            ? new Date(
                nowMs + this.config.queueExpireDays * 24 * 3600 * 1000,
              ).toISOString()
            : null;

        const items = this.queueRepo.createBatch({
          copies,
          targetScope: target.targetScope,
          targetModel: target.targetModel,
          targetModelLabel: target.targetModelLabel,
          targetPrinterId: target.targetPrinterId,
          modelUnknown: target.modelUnknown,
          userId: freshActor.id,
          userDisplayName: freshActor.displayName,
          filename: input.filename,
          sha256: input.analysis.sha256,
          filePath: input.filePath,
          metadata: input.analysis.metadata,
          hasThumbnail: thumbnailSaved,
          confirmWarnings: input.confirmWarnings,
          note: input.note,
          sourceJobId: input.sourceJobId,
          expiresAt,
          nowIso,
        });

        this.auditRepo.record({
          userId: freshActor.id,
          printerId: target.targetPrinterId,
          action: input.auditAction,
          details: {
            count: items.length,
            firstQueueItemId: items[0]?.id ?? null,
            filename: input.filename,
            targetScope: target.targetScope,
            targetModel: target.targetModel,
            ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
          },
        });

        return items;
      });

      // Silence unused variable warning (preTarget validated before thumbnail disk write).
      void preTarget;

      this.eventBus.emit({
        type: "queue.updated",
        action: "enqueued",
        ...(created[0] ? { itemId: created[0].id } : {}),
      });

      return created.map(toPublicQueueItem);
    };

    return this.config.queueMaxStorageMb > 0
      ? this.runSerializedForQuota(persistBatch)
      : persistBatch();
  }

  private async runSerializedForQuota<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.quotaSerializationChain;
    let release!: () => void;
    this.quotaSerializationChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private resolveAndValidateTarget(
    analysis: GcodeAnalysis,
    targetScope: QueueTargetScope,
    targetPrinterId: string | null,
    confirmWarnings: boolean,
  ): {
    targetScope: QueueTargetScope;
    targetPrinterId: string | null;
    targetModel: string;
    targetModelLabel: string;
    modelUnknown: boolean;
  } {
    const modelUnknown = analysis.metadata.printerModel === null;

    if (targetScope === "model") {
      if (modelUnknown) {
        throw new AppError("QUEUE_MODEL_POOL_FORBIDDEN", 400, {
          reason:
            "Files without a detected printer model must target a specific printer",
        });
      }
      const detectedLabel = analysis.metadata.printerModel!;
      const detectedKey = normalizePrinterModel(detectedLabel);
      const matchingPrinters = this.printersRepo
        .listAll()
        .filter((p) => printerModelsMatch(detectedLabel, p.model));

      if (matchingPrinters.length === 0 || !detectedKey) {
        throw new AppError("QUEUE_PRINTER_INCOMPATIBLE", 422, {
          gcodeModel: detectedLabel,
        });
      }

      let firstValidationError: ReturnType<typeof validateGcodeForPrinter> | null =
        null;
      let passedPrinter: PrinterProfile | null = null;
      for (const printer of matchingPrinters) {
        const res = validateGcodeForPrinter(analysis, {
          model: printer.model,
          bedX: printer.bedX,
          bedY: printer.bedY,
          bedZ: printer.bedZ,
          maxNozzleTemp: printer.maxNozzleTemp,
          maxBedTemp: printer.maxBedTemp,
        });
        if (res.ok) {
          passedPrinter = printer;
          break;
        }
        if (!firstValidationError) {
          firstValidationError = res;
        }
      }

      if (!passedPrinter) {
        const firstErr = firstValidationError?.errors[0];
        throw new AppError(firstErr?.code ?? "QUEUE_PRINTER_INCOMPATIBLE", 422, {
          errors: firstValidationError?.errors ?? [],
          warnings: firstValidationError?.warnings ?? [],
        });
      }

      return {
        targetScope: "model",
        targetPrinterId: null,
        targetModel: detectedKey,
        targetModelLabel: passedPrinter.model,
        modelUnknown: false,
      };
    }

    // `targetScope === "printer"`
    if (!targetPrinterId) {
      throw new AppError("VALIDATION_ERROR", 400, {
        reason: "targetPrinterId is required when targetScope is 'printer'",
      });
    }
    const printer = this.printerService.requirePrinter(targetPrinterId);
    const validation = validateGcodeForPrinter(analysis, {
      model: printer.model,
      bedX: printer.bedX,
      bedY: printer.bedY,
      bedZ: printer.bedZ,
      maxNozzleTemp: printer.maxNozzleTemp,
      maxBedTemp: printer.maxBedTemp,
    });

    if (!validation.ok) {
      const firstErr = validation.errors[0];
      throw new AppError(firstErr?.code ?? "VALIDATION_ERROR", 422, {
        errors: validation.errors,
        warnings: validation.warnings,
      });
    }
    if (validation.requiresConfirmation && !confirmWarnings) {
      const firstWarn = validation.warnings[0];
      throw new AppError(firstWarn?.code ?? "GCODE_MODEL_UNKNOWN", 409, {
        requiresConfirmation: true,
        warnings: validation.warnings,
      });
    }

    const modelKey =
      normalizePrinterModel(printer.model) || printer.model.toLowerCase();
    return {
      targetScope: "printer",
      targetPrinterId: printer.id,
      targetModel: modelKey,
      targetModelLabel: printer.model,
      modelUnknown,
    };
  }

  private async loadPrinterSnapshots(
    viewerRole: UserRole,
  ): Promise<QueuePrinterSnapshot[]> {
    const printersWithStatus =
      await this.printerService.listPrintersWithStatus(viewerRole);
    const activeJobs = this.jobsRepo.listActiveJobs();
    const activePrinterIds = new Set(activeJobs.map((j) => j.printerId));

    const snapshots: QueuePrinterSnapshot[] = [];
    for (const entry of printersWithStatus) {
      // Flush any deferred offline bed revocation so queue availability NEVER lags behind an offline gap.
      this.printerService.flushPendingOfflineBedRevocation(entry.profile.id);
      const freshProfile = this.printersRepo.findById(entry.profile.id);
      if (!freshProfile) continue;
      snapshots.push({
        profile: {
          ...entry.profile,
          model: freshProfile.model,
          bedX: freshProfile.bedX,
          bedY: freshProfile.bedY,
          bedZ: freshProfile.bedZ,
          maxNozzleTemp: freshProfile.maxNozzleTemp,
          maxBedTemp: freshProfile.maxBedTemp,
          bedState: freshProfile.bedState,
          bedConfirmedBy: freshProfile.bedConfirmedBy,
          bedConfirmedAt: freshProfile.bedConfirmedAt,
          queuePaused: freshProfile.queuePaused,
          maintenanceMode: freshProfile.maintenanceMode,
        },
        status: entry.status,
        hasActiveJob: activePrinterIds.has(entry.profile.id),
      });
    }
    return snapshots;
  }

  private async computeCurrentQueueUniqueBytes(): Promise<number> {
    const uniqueFiles = this.queueRepo.listActiveUniqueFilePaths();
    let total = 0;
    for (const item of uniqueFiles) {
      try {
        const st = await stat(item.filePath);
        if (st.isFile()) {
          total += st.size;
        }
      } catch {
        // Ignore missing file during conservative accounting
      }
    }
    return total;
  }

  private assertFreshSession(
    actor: SessionUser,
    sessionTokenHash?: string,
    requiredRole?: "admin",
  ): SessionUser {
    let resolvedActor = actor;
    if (this.usersRepo) {
      const fresh = this.usersRepo.findById(actor.id);
      if (!fresh || !fresh.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }
      resolvedActor = {
        ...actor,
        role: fresh.role,
        displayName: fresh.displayName,
        active: fresh.active,
      };
    }
    if (this.sessionsRepo && sessionTokenHash) {
      const valid = this.sessionsRepo.findValidSession(
        sessionTokenHash,
        new Date().toISOString(),
      );
      if (!valid || valid.user.id !== resolvedActor.id) {
        throw new AppError("UNAUTHORIZED", 401);
      }
    }
    if (requiredRole === "admin" && !isAdminRole(resolvedActor.role)) {
      throw new AppError("FORBIDDEN", 403);
    }
    return resolvedActor;
  }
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
