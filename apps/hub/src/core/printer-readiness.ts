import type {
  ErrorCode,
  PrinterOperationalState,
  PrinterProfile,
} from "@lapin/shared";
import { evaluateBedForPrint, type BedStateSnapshot } from "./bed-state.js";

export type PrinterReadinessProfile = Pick<
  PrinterProfile,
  | "maintenanceMode"
  | "queuePaused"
  | "bedState"
  | "bedConfirmedBy"
  | "bedConfirmedAt"
>;

export type PrinterBedBlocker = "bed_not_confirmed" | "bed_expired";

export type PrinterBedReadiness =
  | { ready: true }
  | {
      ready: false;
      reason: PrinterBedBlocker;
      code: Extract<ErrorCode, "BED_NOT_CONFIRMED" | "BED_CONFIRMATION_EXPIRED">;
    };

export type PrinterOperationalAvailability =
  | "offline"
  | "error"
  | "busy"
  | "idle";

export interface PrinterReadinessInput {
  printer: PrinterReadinessProfile;
  operationalState: PrinterOperationalState;
  hasActiveJob: boolean;
  nowMs: number;
  bedConfirmTtlHours: number;
}

export interface PrinterReadinessFacts {
  maintenance: boolean;
  queuePaused: boolean;
  operational: PrinterOperationalAvailability;
  bed: PrinterBedReadiness;
}

export function evaluatePrinterBedReadiness(
  printer: BedStateSnapshot,
  nowMs: number,
  bedConfirmTtlHours: number,
): PrinterBedReadiness {
  const bedCheck = evaluateBedForPrint(printer, nowMs, bedConfirmTtlHours);
  if (bedCheck.ok) {
    return { ready: true };
  }
  return {
    ready: false,
    reason:
      bedCheck.code === "BED_CONFIRMATION_EXPIRED"
        ? "bed_expired"
        : "bed_not_confirmed",
    code: bedCheck.code,
  };
}

export function classifyOperationalAvailability(
  operationalState: PrinterOperationalState,
  hasActiveJob: boolean,
): PrinterOperationalAvailability {
  if (operationalState === "offline") {
    return "offline";
  }
  if (operationalState === "error") {
    return "error";
  }
  if (hasActiveJob || operationalState !== "idle") {
    return "busy";
  }
  return "idle";
}

export function collectPrinterReadinessFacts(
  input: PrinterReadinessInput,
): PrinterReadinessFacts {
  return {
    maintenance: input.printer.maintenanceMode,
    queuePaused: input.printer.queuePaused,
    operational: classifyOperationalAvailability(
      input.operationalState,
      input.hasActiveJob,
    ),
    bed: evaluatePrinterBedReadiness(
      input.printer,
      input.nowMs,
      input.bedConfirmTtlHours,
    ),
  };
}
