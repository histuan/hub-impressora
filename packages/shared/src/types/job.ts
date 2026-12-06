import { z } from "zod";
import { ErrorCodeSchema } from "../errors.js";

export const JobStateSchema = z.enum([
  "queued",
  "starting",
  "printing",
  "paused",
  "completed",
  "canceled",
  "failed",
]);
export type JobState = z.infer<typeof JobStateSchema>;

export const SlicerTypeSchema = z.enum([
  "orcaslicer",
  "prusaslicer",
  "creality-print",
  "cura",
  "unknown",
]);
export type SlicerType = z.infer<typeof SlicerTypeSchema>;

export const GcodeBoundsSchema = z.object({
  minX: z.number().nullable(),
  maxX: z.number().nullable(),
  minY: z.number().nullable(),
  maxY: z.number().nullable(),
  minZ: z.number().nullable(),
  maxZ: z.number().nullable(),
});
export type GcodeBounds = z.infer<typeof GcodeBoundsSchema>;

export const GcodeThumbnailSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mimeType: z.literal("image/png"),
  dataBase64: z.string().min(1),
});
export type GcodeThumbnail = z.infer<typeof GcodeThumbnailSchema>;

export const GcodeMetadataSchema = z.object({
  slicer: SlicerTypeSchema,
  printerModel: z.string().nullable(),
  filamentType: z.string().nullable(),
  filamentGrams: z.number().nonnegative().nullable(),
  estimatedTimeSec: z.number().nonnegative().nullable(),
  declaredBedX: z.number().positive().nullable(),
  declaredBedY: z.number().positive().nullable(),
  declaredBedZ: z.number().positive().nullable(),
  maxNozzleTemp: z.number().nonnegative().nullable(),
  maxBedTemp: z.number().nonnegative().nullable(),
  bounds: GcodeBoundsSchema,
  printBounds: GcodeBoundsSchema.optional(),
  commandLines: z.number().int().nonnegative(),
  movementCommands: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  hasEndCommand: z.boolean(),
  thumbnail: GcodeThumbnailSchema.nullable(),
});
export type GcodeMetadata = z.infer<typeof GcodeMetadataSchema>;

export const ValidationIssueSchema = z.object({
  code: ErrorCodeSchema,
  severity: z.enum(["error", "warning"]),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export const GcodeValidationResultSchema = z.object({
  ok: z.boolean(),
  requiresConfirmation: z.boolean(),
  errors: z.array(ValidationIssueSchema),
  warnings: z.array(ValidationIssueSchema),
  metadata: GcodeMetadataSchema,
});
export type GcodeValidationResult = z.infer<typeof GcodeValidationResultSchema>;

export const PrintJobSchema = z.object({
  id: z.string().min(1),
  printerId: z.string().min(1),
  printerName: z.string().nullable().optional(),
  userId: z.string().min(1),
  userDisplayName: z.string().min(1),
  filename: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  state: JobStateSchema,
  metadata: GcodeMetadataSchema.nullable(),
  hasThumbnail: z.boolean().optional(),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
  errorCode: ErrorCodeSchema.nullable(),
  createdAt: z.string().datetime(),
});
export type PrintJob = z.infer<typeof PrintJobSchema>;
