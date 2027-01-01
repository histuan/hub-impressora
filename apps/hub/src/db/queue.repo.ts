import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  GcodeMetadata,
  QueueItem,
  QueueItemStatus,
  QueuePriority,
  QueueTargetScope,
} from "@lapin/shared";
import { isQueueItemExpired } from "../core/queue-policy.js";

interface QueueRow {
  id: string;
  batch_id: string | null;
  copy_index: number;
  copy_total: number;
  target_scope: QueueTargetScope;
  target_model: string;
  target_model_label: string;
  target_printer_id: string | null;
  model_unknown: number;
  user_id: string | null;
  user_display_name: string;
  filename: string;
  sha256: string;
  file_path: string;
  metadata_json: string | null;
  has_thumbnail: number;
  confirm_warnings: number;
  priority: QueuePriority;
  sort_order: number;
  skipped: number;
  skip_reason: string | null;
  note: string | null;
  status: QueueItemStatus;
  source_job_id: string | null;
  dispatched_printer_id: string | null;
  dispatched_job_id: string | null;
  resolved_by: string | null;
  resolved_reason: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredQueueItem extends QueueItem {
  filePath: string;
}

export interface CreateQueueBatchInput {
  copies: number;
  targetScope: QueueTargetScope;
  targetModel: string;
  targetModelLabel: string;
  targetPrinterId: string | null;
  modelUnknown: boolean;
  userId: string;
  userDisplayName: string;
  filename: string;
  sha256: string;
  filePath: string;
  metadata: GcodeMetadata | null;
  hasThumbnail: boolean;
  confirmWarnings: boolean;
  priority?: QueuePriority | undefined;
  note?: string | null | undefined;
  sourceJobId?: string | null | undefined;
  expiresAt?: string | null | undefined;
  nowIso?: string | undefined;
}

export interface QueueAdminUpdatePatch {
  priority?: QueuePriority | undefined;
  skipped?: boolean | undefined;
  skipReason?: string | null | undefined;
  targetScope?: QueueTargetScope | undefined;
  targetPrinterId?: string | null | undefined;
  targetModel?: string | undefined;
  targetModelLabel?: string | undefined;
  note?: string | null | undefined;
  confirmWarnings?: boolean | undefined;
}

export class QueueRepository {
  constructor(private readonly db: DatabaseSync) {}

  createBatch(input: CreateQueueBatchInput): StoredQueueItem[] {
    const copies = Math.max(1, Math.min(10, Math.trunc(input.copies)));
    const batchId = copies > 1 ? randomUUID() : null;
    const nowIso = input.nowIso ?? new Date().toISOString();
    const compactMetadata: GcodeMetadata | null = input.metadata
      ? { ...input.metadata, thumbnail: null }
      : null;
    const metadataJson = compactMetadata
      ? JSON.stringify(compactMetadata)
      : null;
    const priority: QueuePriority = input.priority ?? "normal";
    const note = normalizeOptionalText(input.note);
    const sourceJobId = input.sourceJobId ?? null;
    const expiresAt = input.expiresAt ?? null;

    let nextOrder = this.getMaxSortOrder() + 10;

    const insertStmt = this.db.prepare(
      `INSERT INTO print_queue (
        id, batch_id, copy_index, copy_total,
        target_scope, target_model, target_model_label, target_printer_id, model_unknown,
        user_id, user_display_name, filename, sha256, file_path,
        metadata_json, has_thumbnail, confirm_warnings,
        priority, sort_order, skipped, skip_reason, note,
        status, source_job_id, dispatched_printer_id, dispatched_job_id,
        resolved_by, resolved_reason, expires_at, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, 0, NULL, ?,
        'queued', ?, NULL, NULL,
        NULL, NULL, ?, ?, ?
      )`,
    );

    const created: StoredQueueItem[] = [];
    for (let copyIndex = 1; copyIndex <= copies; copyIndex += 1) {
      const id = randomUUID();
      const sortOrder = nextOrder;
      nextOrder += 10;

      insertStmt.run(
        id,
        batchId,
        copyIndex,
        copies,
        input.targetScope,
        input.targetModel,
        input.targetModelLabel,
        input.targetPrinterId,
        input.modelUnknown ? 1 : 0,
        input.userId,
        input.userDisplayName,
        input.filename,
        input.sha256,
        input.filePath,
        metadataJson,
        input.hasThumbnail ? 1 : 0,
        input.confirmWarnings ? 1 : 0,
        priority,
        sortOrder,
        note,
        sourceJobId,
        expiresAt,
        nowIso,
        nowIso,
      );

      created.push({
        id,
        batchId,
        copyIndex,
        copyTotal: copies,
        targetScope: input.targetScope,
        targetModel: input.targetModel,
        targetModelLabel: input.targetModelLabel,
        targetPrinterId: input.targetPrinterId,
        modelUnknown: input.modelUnknown,
        userId: input.userId,
        userDisplayName: input.userDisplayName,
        filename: input.filename,
        sha256: input.sha256,
        filePath: input.filePath,
        metadata: compactMetadata,
        hasThumbnail: input.hasThumbnail,
        confirmWarnings: input.confirmWarnings,
        priority,
        sortOrder,
        skipped: false,
        skipReason: null,
        note,
        status: "queued",
        sourceJobId,
        dispatchedPrinterId: null,
        dispatchedJobId: null,
        resolvedBy: null,
        resolvedReason: null,
        expiresAt,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    return created;
  }

  findById(id: string): StoredQueueItem | null {
    const row = this.db
      .prepare("SELECT * FROM print_queue WHERE id = ?")
      .get(id) as QueueRow | undefined;
    return row ? mapQueueRow(row) : null;
  }

  findByIds(ids: readonly string[]): StoredQueueItem[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM print_queue WHERE id IN (${placeholders})`)
      .all(...ids) as unknown as QueueRow[];
    return rows.map(mapQueueRow);
  }

  listActive(): StoredQueueItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM print_queue
         WHERE status IN ('queued', 'dispatching')
         ORDER BY skipped ASC, sort_order ASC, created_at ASC, id ASC`,
      )
      .all() as unknown as QueueRow[];
    return rows.map(mapQueueRow);
  }

  listQueuedByModel(targetModel: string): StoredQueueItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM print_queue
         WHERE target_model = ? AND status = 'queued'
         ORDER BY skipped ASC, sort_order ASC, created_at ASC, id ASC`,
      )
      .all(targetModel) as unknown as QueueRow[];
    return rows.map(mapQueueRow);
  }

  listActiveByModel(targetModel: string): StoredQueueItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM print_queue
         WHERE target_model = ? AND status IN ('queued', 'dispatching')
         ORDER BY skipped ASC, sort_order ASC, created_at ASC, id ASC`,
      )
      .all(targetModel) as unknown as QueueRow[];
    return rows.map(mapQueueRow);
  }

  hasActiveSha256(sha256: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM print_queue
         WHERE sha256 = ? AND status IN ('queued', 'dispatching')
         LIMIT 1`,
      )
      .get(sha256) as { found: number } | undefined;
    return row !== undefined;
  }

  countActiveBySha256(sha256: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM print_queue
         WHERE sha256 = ? AND status IN ('queued', 'dispatching')`,
      )
      .get(sha256) as { count: number };
    return row.count;
  }

  listActiveUniqueFilePaths(): Array<{ sha256: string; filePath: string }> {
    const rows = this.db
      .prepare(
        `SELECT sha256, MIN(file_path) AS file_path
         FROM print_queue
         WHERE status IN ('queued', 'dispatching')
         GROUP BY sha256`,
      )
      .all() as Array<{ sha256: string; file_path: string }>;
    return rows.map((row) => ({ sha256: row.sha256, filePath: row.file_path }));
  }

  claimForDispatch(
    id: string,
    printerId: string,
    jobId: string,
    nowIso = new Date().toISOString(),
  ): StoredQueueItem | null {
    const res = this.db
      .prepare(
        `UPDATE print_queue
         SET status = 'dispatching',
             dispatched_printer_id = ?,
             dispatched_job_id = ?,
             updated_at = ?
         WHERE id = ? AND status = 'queued' AND skipped = 0`,
      )
      .run(printerId, jobId, nowIso, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }

  /** Only for the job that claimed the item, so a late call cannot touch another one. */
  revertDispatchToQueued(
    id: string,
    jobId: string,
    nowIso = new Date().toISOString(),
  ): StoredQueueItem | null {
    const res = this.db
      .prepare(
        `UPDATE print_queue
         SET status = 'queued',
             dispatched_printer_id = NULL,
             dispatched_job_id = NULL,
             updated_at = ?
         WHERE id = ? AND dispatched_job_id = ? AND status = 'dispatching'`,
      )
      .run(nowIso, id, jobId);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }

  /** Only for the job that claimed the item, so a late call cannot touch another one. */
  markDispatched(
    id: string,
    jobId: string,
    nowIso = new Date().toISOString(),
  ): StoredQueueItem | null {
    const res = this.db
      .prepare(
        `UPDATE print_queue
         SET status = 'dispatched', updated_at = ?
         WHERE id = ? AND dispatched_job_id = ? AND status = 'dispatching'`,
      )
      .run(nowIso, id, jobId);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }

  /**
   * Startup crash reconciliation (R1 fail-closed):
   * - Any `dispatching` row that already has a `dispatched_job_id` recorded
   *   crashed after the physical print transaction committed, so it MUST be
   *   settled as `dispatched` (never returned to `queued`) to prevent double prints.
   * - Only rows with `dispatched_job_id IS NULL` (no job created) safely return to `queued`.
   */
  resetOrphanDispatchingOnStartup(nowIso = new Date().toISOString()): number {
    const settled = this.db
      .prepare(
        `UPDATE print_queue
         SET status = 'dispatched', updated_at = ?
         WHERE status = 'dispatching' AND dispatched_job_id IS NOT NULL`,
      )
      .run(nowIso);
    const requeued = this.db
      .prepare(
        `UPDATE print_queue
         SET status = 'queued', updated_at = ?
         WHERE status = 'dispatching' AND dispatched_job_id IS NULL`,
      )
      .run(nowIso);
    return Number(settled.changes) + Number(requeued.changes);
  }

  expireItems(
    items: readonly StoredQueueItem[],
    nowIso = new Date(Date.now()).toISOString(),
  ): StoredQueueItem[] {
    if (items.length === 0) {
      return [];
    }
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      return [];
    }
    const updateStmt = this.db.prepare(
      `UPDATE print_queue
       SET status = 'expired',
           resolved_by = NULL,
           resolved_reason = 'expired',
           updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    );
    const expired: StoredQueueItem[] = [];
    for (const item of items) {
      if (!isQueueItemExpired(item, nowMs)) {
        continue;
      }
      const res = updateStmt.run(nowIso, item.id);
      if (Number(res.changes) > 0) {
        expired.push({
          ...item,
          status: "expired",
          resolvedBy: null,
          resolvedReason: "expired",
          updatedAt: nowIso,
        });
      }
    }
    return expired;
  }

  expireStaleItems(nowIso = new Date(Date.now()).toISOString()): StoredQueueItem[] {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) {
      return [];
    }
    // Pre-select strictly through idx_print_queue_expires without materializing future deadlines.
    // Canonical toISOString() timestamps (`.sssZ`) sort before whole-second UTC strings (`Z`) for
    // the same second, so the second disjoint indexed lookup covers `YYYY-MM-DDTHH:mm:ssZ` rows.
    const normalizedNowIso = new Date(nowMs).toISOString();
    const wholeSecondIso = normalizedNowIso.replace(/\.\d{3}Z$/, "Z");
    const rows = this.db
      .prepare(
        `SELECT * FROM print_queue
         WHERE status = 'queued'
           AND expires_at IS NOT NULL
           AND expires_at <= ?
         UNION ALL
         SELECT * FROM print_queue
         WHERE status = 'queued'
           AND expires_at = ?`,
      )
      .all(normalizedNowIso, wholeSecondIso) as unknown as QueueRow[];
    if (rows.length === 0) {
      return [];
    }
    return this.expireItems(rows.map(mapQueueRow), nowIso);
  }

  updateNote(
    id: string,
    note: string | null,
    nowIso = new Date().toISOString(),
  ): StoredQueueItem | null {
    const normalized = normalizeOptionalText(note);
    const res = this.db
      .prepare(
        `UPDATE print_queue
         SET note = ?, updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(normalized, nowIso, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }

  updateAdminFields(
    id: string,
    patch: QueueAdminUpdatePatch,
    nowIso = new Date().toISOString(),
  ): StoredQueueItem | null {
    const existing = this.findById(id);
    if (!existing || existing.status !== "queued") {
      return null;
    }

    const nextPriority = patch.priority ?? existing.priority;
    const nextSkipped = patch.skipped ?? existing.skipped;
    const nextSkipReason = nextSkipped
      ? patch.skipReason !== undefined
        ? normalizeOptionalText(patch.skipReason)
        : existing.skipReason
      : null;
    const nextTargetScope = patch.targetScope ?? existing.targetScope;
    const nextTargetPrinterId =
      patch.targetPrinterId !== undefined
        ? patch.targetPrinterId
        : existing.targetPrinterId;
    const nextTargetModel = patch.targetModel ?? existing.targetModel;
    const nextTargetModelLabel =
      patch.targetModelLabel ?? existing.targetModelLabel;
    const nextNote =
      patch.note !== undefined ? normalizeOptionalText(patch.note) : existing.note;
    const nextConfirmWarnings =
      patch.confirmWarnings ?? existing.confirmWarnings;

    const res = this.db
      .prepare(
        `UPDATE print_queue
         SET priority = ?,
             skipped = ?,
             skip_reason = ?,
             target_scope = ?,
             target_printer_id = ?,
             target_model = ?,
             target_model_label = ?,
             note = ?,
             confirm_warnings = ?,
             updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(
        nextPriority,
        nextSkipped ? 1 : 0,
        nextSkipReason,
        nextTargetScope,
        nextTargetPrinterId,
        nextTargetModel,
        nextTargetModelLabel,
        nextNote,
        nextConfirmWarnings ? 1 : 0,
        nowIso,
        id,
      );
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }

  promoteToTop(
    id: string,
    nowIso = new Date().toISOString(),
  ): StoredQueueItem | null {
    const existing = this.findById(id);
    if (!existing || existing.status !== "queued") {
      return null;
    }
    const minRow = this.db
      .prepare(
        `SELECT MIN(sort_order) AS min_order FROM print_queue
         WHERE status IN ('queued', 'dispatching')`,
      )
      .get() as { min_order: number | null };
    const topOrder = (minRow.min_order ?? 10) - 10;

    const res = this.db
      .prepare(
        `UPDATE print_queue
         SET sort_order = ?, skipped = 0, skip_reason = NULL, updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(topOrder, nowIso, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }

  /**
   * Atomically renumbers `sort_order` for active queued items in `targetModel`.
   * Preserves concurrent newly added items in `targetModel` at the end, and
   * silently ignores any IDs in `orderedIds` that were already dispatched/removed.
   */
  reorderModel(
    targetModel: string,
    orderedIds: readonly string[],
    nowIso = new Date().toISOString(),
  ): StoredQueueItem[] {
    const current = this.listQueuedByModel(targetModel);
    const byId = new Map(current.map((item) => [item.id, item]));
    const orderedSet = new Set<string>();
    const finalOrder: StoredQueueItem[] = [];

    for (const id of orderedIds) {
      const item = byId.get(id);
      if (item && !orderedSet.has(id)) {
        orderedSet.add(id);
        finalOrder.push(item);
      }
    }

    // Preserve concurrent newly-inserted items in their original relative order at the end.
    for (const item of current) {
      if (!orderedSet.has(item.id)) {
        finalOrder.push(item);
      }
    }

    const updateStmt = this.db.prepare(
      `UPDATE print_queue
       SET sort_order = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    );

    let nextOrder = 10;
    for (const item of finalOrder) {
      updateStmt.run(nextOrder, nowIso, item.id);
      nextOrder += 10;
    }

    return this.listQueuedByModel(targetModel);
  }

  resolveStatus(
    id: string,
    status: "canceled" | "removed",
    resolvedBy: string,
    resolvedReason: string | null,
    nowIso = new Date().toISOString(),
  ): StoredQueueItem | null {
    const res = this.db
      .prepare(
        `UPDATE print_queue
         SET status = ?, resolved_by = ?, resolved_reason = ?, updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(status, resolvedBy, normalizeOptionalText(resolvedReason), nowIso, id);
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.findById(id);
  }

  bulkResolveStatus(
    ids: readonly string[],
    status: "canceled" | "removed",
    resolvedBy: string,
    resolvedReason: string | null,
    nowIso = new Date().toISOString(),
  ): string[] {
    const updateStmt = this.db.prepare(
      `UPDATE print_queue
       SET status = ?, resolved_by = ?, resolved_reason = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`,
    );
    const reason = normalizeOptionalText(resolvedReason);
    const removedIds: string[] = [];
    for (const id of ids) {
      const res = updateStmt.run(status, resolvedBy, reason, nowIso, id);
      if (Number(res.changes) > 0) {
        removedIds.push(id);
      }
    }
    return removedIds;
  }

  private getMaxSortOrder(): number {
    const row = this.db
      .prepare(
        `SELECT MAX(sort_order) AS max_order FROM print_queue
         WHERE status IN ('queued', 'dispatching')`,
      )
      .get() as { max_order: number | null };
    return row.max_order ?? 0;
  }
}

export function toPublicQueueItem(item: StoredQueueItem): QueueItem {
  const compactMetadata = item.metadata
    ? { ...item.metadata, thumbnail: null }
    : null;
  return {
    id: item.id,
    batchId: item.batchId,
    copyIndex: item.copyIndex,
    copyTotal: item.copyTotal,
    targetScope: item.targetScope,
    targetModel: item.targetModel,
    targetModelLabel: item.targetModelLabel,
    targetPrinterId: item.targetPrinterId,
    modelUnknown: item.modelUnknown,
    userId: item.userId,
    userDisplayName: item.userDisplayName,
    filename: item.filename,
    sha256: item.sha256,
    metadata: compactMetadata,
    hasThumbnail: item.hasThumbnail,
    confirmWarnings: item.confirmWarnings,
    priority: item.priority,
    sortOrder: item.sortOrder,
    skipped: item.skipped,
    skipReason: item.skipReason,
    note: item.note,
    status: item.status,
    sourceJobId: item.sourceJobId,
    dispatchedPrinterId: item.dispatchedPrinterId,
    dispatchedJobId: item.dispatchedJobId,
    resolvedBy: item.resolvedBy,
    resolvedReason: item.resolvedReason,
    expiresAt: item.expiresAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapQueueRow(row: QueueRow): StoredQueueItem {
  const parsedMetadata = row.metadata_json
    ? (JSON.parse(row.metadata_json) as GcodeMetadata)
    : null;
  return {
    id: row.id,
    batchId: row.batch_id,
    copyIndex: row.copy_index,
    copyTotal: row.copy_total,
    targetScope: row.target_scope,
    targetModel: row.target_model,
    targetModelLabel: row.target_model_label,
    targetPrinterId: row.target_printer_id,
    modelUnknown: row.model_unknown === 1,
    userId: row.user_id,
    userDisplayName: row.user_display_name,
    filename: row.filename,
    sha256: row.sha256,
    filePath: row.file_path,
    metadata: parsedMetadata ? { ...parsedMetadata, thumbnail: null } : null,
    hasThumbnail: row.has_thumbnail === 1,
    confirmWarnings: row.confirm_warnings === 1,
    priority: row.priority,
    sortOrder: row.sort_order,
    skipped: row.skipped === 1,
    skipReason: row.skip_reason,
    note: row.note,
    status: row.status,
    sourceJobId: row.source_job_id,
    dispatchedPrinterId: row.dispatched_printer_id,
    dispatchedJobId: row.dispatched_job_id,
    resolvedBy: row.resolved_by,
    resolvedReason: row.resolved_reason,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
