import { z } from "zod";
import { GcodeMetadataSchema, GcodeValidationResultSchema } from "./job.js";
import { AdapterTypeSchema } from "./printer.js";

export const QueueTargetScopeSchema = z.enum(["model", "printer"]);
export type QueueTargetScope = z.infer<typeof QueueTargetScopeSchema>;

export const QueuePrioritySchema = z.enum(["normal", "urgent"]);
export type QueuePriority = z.infer<typeof QueuePrioritySchema>;

export const QueueItemStatusSchema = z.enum([
  "queued",
  "dispatching",
  "dispatched",
  "canceled",
  "removed",
  "expired",
]);
export type QueueItemStatus = z.infer<typeof QueueItemStatusSchema>;

export const QueueItemSchema = z.object({
  id: z.string().min(1),
  batchId: z.string().min(1).nullable(),
  copyIndex: z.number().int().min(1),
  copyTotal: z.number().int().min(1),
  targetScope: QueueTargetScopeSchema,
  targetModel: z.string().min(1),
  targetModelLabel: z.string().min(1),
  targetPrinterId: z.string().min(1).nullable(),
  modelUnknown: z.boolean(),
  userId: z.string().min(1).nullable(),
  userDisplayName: z.string().min(1),
  filename: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  metadata: GcodeMetadataSchema.nullable(),
  hasThumbnail: z.boolean(),
  confirmWarnings: z.boolean(),
  priority: QueuePrioritySchema,
  sortOrder: z.number().int(),
  skipped: z.boolean(),
  skipReason: z.string().nullable(),
  note: z.string().nullable(),
  status: QueueItemStatusSchema,
  sourceJobId: z.string().min(1).nullable(),
  dispatchedPrinterId: z.string().min(1).nullable(),
  dispatchedJobId: z.string().min(1).nullable(),
  resolvedBy: z.string().nullable(),
  resolvedReason: z.string().nullable(),
  expiresAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type QueueItem = z.infer<typeof QueueItemSchema>;

export const QueueTimelineItemSchema = QueueItemSchema.extend({
  positionInModel: z.number().int().positive().nullable(),
  estimatedDurationSec: z.number().nonnegative().nullable(),
  estimatedStartInSec: z.number().nonnegative().nullable(),
  estimatedFinishInSec: z.number().nonnegative().nullable(),
  etaIsLowerBound: z.boolean(),
  startIsLowerBound: z.boolean().optional(),
  startWaitingForResume: z.boolean().optional(),
  noActiveCompatiblePrinters: z.boolean(),
  printerMissing: z.boolean(),
  assignedPrinterId: z.string().min(1).nullable(),
});
export type QueueTimelineItem = z.infer<typeof QueueTimelineItemSchema>;

export const QueueModelSummarySchema = z.object({
  targetModel: z.string().min(1),
  targetModelLabel: z.string().min(1),
  activeCount: z.number().int().nonnegative(),
  eligibleCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  totalRemainingSec: z.number().nonnegative().nullable(),
  etaIsLowerBound: z.boolean(),
  activePrinterCount: z.number().int().nonnegative(),
  pausedPrinterCount: z.number().int().nonnegative(),
  readyPrinterIds: z.array(z.string().min(1)),
});
export type QueueModelSummary = z.infer<typeof QueueModelSummarySchema>;

export const QueueStartBlockedReasonSchema = z.enum([
  "bed_not_confirmed",
  "bed_expired",
  "busy",
  "offline",
  "maintenance",
  "queue_paused",
  "error",
]);
export type QueueStartBlockedReason = z.infer<
  typeof QueueStartBlockedReasonSchema
>;

export const QueueNextForPrinterSchema = z.object({
  printerId: z.string().min(1),
  itemId: z.string().min(1),
  filename: z.string().min(1),
  userDisplayName: z.string().min(1),
  priority: QueuePrioritySchema,
  note: z.string().nullable(),
  copyIndex: z.number().int().min(1),
  copyTotal: z.number().int().min(1),
  filamentType: z.string().nullable(),
  filamentGrams: z.number().nonnegative().nullable(),
  estimatedDurationSec: z.number().nonnegative().nullable(),
  confirmWarnings: z.boolean(),
  modelUnknown: z.boolean(),
  canStartNow: z.boolean(),
  blockedReason: QueueStartBlockedReasonSchema.nullable(),
  eligibleCount: z.number().int().nonnegative(),
});
export type QueueNextForPrinter = z.infer<typeof QueueNextForPrinterSchema>;

export const QueueSnapshotResponseSchema = z.object({
  items: z.array(QueueTimelineItemSchema),
  modelSummaries: z.array(QueueModelSummarySchema),
  nextByPrinterId: z.record(z.string(), QueueNextForPrinterSchema.nullable()),
  serverTime: z.string().datetime(),
});
export type QueueSnapshotResponse = z.infer<typeof QueueSnapshotResponseSchema>;

export const GcodePrinterAvailabilitySchema = z.enum([
  "ready_now",
  "needs_bed_confirm",
  "bed_expired",
  "busy",
  "queued_ahead",
  "queue_paused",
  "maintenance",
  "offline",
  "error",
  "incompatible",
]);
export type GcodePrinterAvailability = z.infer<
  typeof GcodePrinterAvailabilitySchema
>;

export const GcodePrinterMatchSchema = z.object({
  printerId: z.string().min(1),
  printerName: z.string().min(1),
  printerModel: z.string().min(1),
  adapterType: AdapterTypeSchema,
  compatible: z.boolean(),
  validation: GcodeValidationResultSchema,
  availability: GcodePrinterAvailabilitySchema,
  estimatedStartInSec: z.number().nonnegative().nullable(),
  etaIsLowerBound: z.boolean(),
  queueLengthAhead: z.number().int().nonnegative(),
  canPrintNow: z.boolean(),
  canEnqueue: z.boolean(),
  bedConfirmExpiresAt: z.string().datetime().nullable().optional(),
});
export type GcodePrinterMatch = z.infer<typeof GcodePrinterMatchSchema>;

export const GcodeRecommendedModeSchema = z.enum([
  "print_now",
  "enqueue_model",
  "enqueue_printer",
  "none",
]);
export type GcodeRecommendedMode = z.infer<typeof GcodeRecommendedModeSchema>;

export const StagedUnavailableReasonSchema = z.enum([
  "file_exceeds_quota",
  "capacity_full",
]);
export type StagedUnavailableReason = z.infer<
  typeof StagedUnavailableReasonSchema
>;

export const GcodeMultiAnalyzeResponseSchema = z.object({
  filename: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  metadata: GcodeMetadataSchema,
  detectedModel: z.string().nullable(),
  detectedModelLabel: z.string().nullable(),
  duplicateInQueuePosition: z.number().int().positive().nullable(),
  duplicateInQueueSkipped: z.boolean().optional(),
  duplicateInQueueModelLabel: z.string().nullable().optional(),
  stagedUploadId: z.string().min(1).nullable(),
  stagedExpiresAt: z.string().datetime().nullable(),
  stagedUnavailableReason: StagedUnavailableReasonSchema.nullable().optional(),
  matches: z.array(GcodePrinterMatchSchema),
  recommendedMode: GcodeRecommendedModeSchema,
  recommendedPrinterId: z.string().min(1).nullable(),
});
export type GcodeMultiAnalyzeResponse = z.infer<
  typeof GcodeMultiAnalyzeResponseSchema
>;

export const PatchQueueNoteSchema = z
  .object({
    note: z.string().trim().max(140).nullable(),
  })
  .strict();
export type PatchQueueNoteInput = z.infer<typeof PatchQueueNoteSchema>;

export const PatchQueueAdminSchema = z
  .object({
    priority: QueuePrioritySchema.optional(),
    skipped: z.boolean().optional(),
    skipReason: z.string().trim().max(100).nullable().optional(),
    targetScope: QueueTargetScopeSchema.optional(),
    targetPrinterId: z.string().min(1).nullable().optional(),
    note: z.string().trim().max(140).nullable().optional(),
  })
  .strict();
export type PatchQueueAdminInput = z.infer<typeof PatchQueueAdminSchema>;

export const BulkDeleteQueueSchema = z
  .object({
    ids: z.array(z.string().min(1)).min(1).max(50),
    reason: z.string().trim().max(200).optional(),
  })
  .strict();
export type BulkDeleteQueueInput = z.infer<typeof BulkDeleteQueueSchema>;

export const ReorderQueueSchema = z
  .object({
    targetModel: z.string().trim().min(1).max(120),
    orderedIds: z.array(z.string().min(1)).min(1).max(200),
  })
  .strict();
export type ReorderQueueInput = z.infer<typeof ReorderQueueSchema>;

export const StartQueuedItemSchema = z
  .object({
    printerId: z.string().min(1),
    confirmWarnings: z.boolean().default(false),
  })
  .strict();
export type StartQueuedItemInput = z.infer<typeof StartQueuedItemSchema>;

export const QueuePauseSchema = z
  .object({
    paused: z.boolean(),
  })
  .strict();
export type QueuePauseInput = z.infer<typeof QueuePauseSchema>;

export const EnqueueFromJobSchema = z
  .object({
    targetScope: QueueTargetScopeSchema.optional(),
    targetPrinterId: z.string().min(1).nullable().optional(),
    copies: z.number().int().min(1).max(10).default(1),
    note: z.string().trim().max(140).nullable().optional(),
    confirmWarnings: z.boolean().optional(),
  })
  .strict();
export type EnqueueFromJobInput = z.infer<typeof EnqueueFromJobSchema>;

export const EnqueueStagedSchema = z
  .object({
    stagedUploadId: z.string().min(1),
    targetScope: QueueTargetScopeSchema,
    targetPrinterId: z.string().min(1).nullable().optional(),
    copies: z.number().int().min(1).max(10).default(1),
    note: z.string().trim().max(140).nullable().optional(),
    confirmWarnings: z.boolean().default(false),
  })
  .strict();
export type EnqueueStagedInput = z.infer<typeof EnqueueStagedSchema>;

export const StartStagedPrintSchema = z
  .object({
    stagedUploadId: z.string().min(1),
    confirmWarnings: z.boolean().default(false),
    allowDuplicate: z.boolean().default(false),
    overrideQueue: z.boolean().default(false),
  })
  .strict();
export type StartStagedPrintInput = z.infer<typeof StartStagedPrintSchema>;
