import type {
  ErrorCode,
  GcodeValidationResult,
  PrinterOperationalState,
  PrinterProfile,
} from "@lapin/shared";
import { collectPrinterReadinessFacts } from "./printer-readiness.js";

export interface PrintGuardInput {
  printer: PrinterProfile;
  operationalState: PrinterOperationalState;
  validation: GcodeValidationResult;
  confirmWarnings: boolean;
  hasActiveJob: boolean;
  nowMs: number;
  bedConfirmTtlHours: number;
}

export type PrintGuardDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: ErrorCode;
      statusCode: number;
      details?: Record<string, unknown>;
    };

export function evaluatePrintStartGuard(
  input: PrintGuardInput,
): PrintGuardDecision {
  const { printer, operationalState, validation } = input;
  const facts = collectPrinterReadinessFacts({
    printer,
    operationalState,
    hasActiveJob: input.hasActiveJob,
    nowMs: input.nowMs,
    bedConfirmTtlHours: input.bedConfirmTtlHours,
  });

  if (facts.maintenance) {
    return {
      allowed: false,
      code: "PRINTER_MAINTENANCE",
      statusCode: 409,
    };
  }

  if (facts.operational === "offline") {
    return {
      allowed: false,
      code: "PRINTER_OFFLINE",
      statusCode: 503,
    };
  }

  if (facts.operational !== "idle") {
    return {
      allowed: false,
      code: "PRINTER_BUSY",
      statusCode: 409,
      details: { state: operationalState },
    };
  }

  if (!facts.bed.ready) {
    return {
      allowed: false,
      code: facts.bed.code,
      statusCode: 409,
      details: { bedState: printer.bedState },
    };
  }

  if (!validation.ok) {
    const firstError = validation.errors[0];
    return {
      allowed: false,
      code: firstError?.code ?? "VALIDATION_ERROR",
      statusCode: 422,
      details: {
        errors: validation.errors,
        warnings: validation.warnings,
      },
    };
  }

  if (validation.requiresConfirmation && !input.confirmWarnings) {
    const firstWarning = validation.warnings[0];
    return {
      allowed: false,
      code: firstWarning?.code ?? "GCODE_MODEL_UNKNOWN",
      statusCode: 409,
      details: {
        requiresConfirmation: true,
        warnings: validation.warnings,
      },
    };
  }

  return { allowed: true };
}
