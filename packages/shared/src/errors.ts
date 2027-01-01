import { z } from "zod";

export const ERROR_CODES = [
  "UNAUTHORIZED",
  "FORBIDDEN",
  "INVALID_CREDENTIALS",
  "CURRENT_PASSWORD_INVALID",
  "RATE_LIMITED",
  "USER_EXISTS",
  "USER_NOT_FOUND",
  "AVATAR_INVALID_FORMAT",
  "AVATAR_DIMENSIONS_TOO_LARGE",
  "AVATAR_TOO_LARGE",
  "AVATAR_NOT_FOUND",
  "PRINTER_EXISTS",
  "PRINTER_NOT_FOUND",
  "PRINTER_OFFLINE",
  "PRINTER_BUSY",
  "PRINTER_MAINTENANCE",
  "PRINTER_START_CONFLICT",
  "PRINT_JOB_NOT_ACTIVE",
  "BED_NOT_CONFIRMED",
  "BED_CONFIRMATION_EXPIRED",
  "GCODE_EMPTY",
  "GCODE_BINARY_UNSUPPORTED",
  "GCODE_NO_MOVEMENT",
  "GCODE_TRUNCATED",
  "GCODE_DANGEROUS_COMMAND",
  "GCODE_BOUNDS_EXCEEDED",
  "GCODE_TEMP_EXCEEDED",
  "GCODE_PRINTER_MISMATCH",
  "GCODE_MODEL_UNKNOWN",
  "GCODE_UPLOAD_TOO_LARGE",
  "GCODE_DUPLICATE_RECENT",
  "GCODE_CHECKSUM_MISMATCH",
  "PRINTER_STORAGE_LOW",
  "CAMERA_NOT_CONFIGURED",
  "SERIAL_DAEMON_UNAVAILABLE",
  "QUEUE_ITEM_NOT_FOUND",
  "QUEUE_ITEM_NOT_ACTIVE",
  "QUEUE_NOT_HEAD",
  "QUEUE_PRINTER_INCOMPATIBLE",
  "QUEUE_PAUSED",
  "QUEUE_FILE_MISSING",
  "QUEUE_REORDER_INVALID",
  "QUEUE_MODEL_POOL_FORBIDDEN",
  "QUEUE_STORAGE_LIMIT_EXCEEDED",
  "STAGED_UPLOAD_EXPIRED",
  "STAGED_UPLOAD_USED",
  "ADAPTER_ERROR",
  "VALIDATION_ERROR",
  "INTERNAL_ERROR",
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ApiErrorBodySchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    statusCode: number,
    details?: Record<string, unknown>,
  ) {
    super(code);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toApiBody(): ApiErrorBody {
    return {
      error:
        this.details !== undefined
          ? { code: this.code, details: this.details }
          : { code: this.code },
    };
  }
}
