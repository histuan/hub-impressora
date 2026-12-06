import {
  printerModelsMatch,
  type GcodeValidationResult,
  type ValidationIssue,
} from "@lapin/shared";
import type {
  PrinterWithStatus,
  ValidateUploadResponse,
} from "../../api/types.js";
import { computeBedFootprint } from "../../core/formatters.js";
import { isPrinterBusy } from "../../core/printer-view-model.js";
import { STRINGS } from "../../strings/pt-br.js";

export const VALID_GCODE_EXT = /\.(gcode|gco|g)$/i;

const INTEGRITY_ERROR_CODES = new Set<string>([
  "GCODE_EMPTY",
  "GCODE_BINARY_UNSUPPORTED",
  "GCODE_NO_MOVEMENT",
  "GCODE_TRUNCATED",
]);

const COVERED_CHECK_CODES = new Set<string>([
  "GCODE_EMPTY",
  "GCODE_BINARY_UNSUPPORTED",
  "GCODE_NO_MOVEMENT",
  "GCODE_TRUNCATED",
  "GCODE_TEMP_EXCEEDED",
  "GCODE_BOUNDS_EXCEEDED",
  "GCODE_PRINTER_MISMATCH",
  "GCODE_MODEL_UNKNOWN",
]);

export interface ClassifiedValidationIssues {
  integrityErrs: ValidationIssue[];
  tempErrs: ValidationIssue[];
  boundsErrs: ValidationIssue[];
  mismatchErr: ValidationIssue | undefined;
  modelWarn: ValidationIssue | undefined;
  extraIssues: ValidationIssue[];
  integrityBlocked: boolean;
}

export function classifyValidationIssues(
  validation: Pick<GcodeValidationResult, "errors" | "warnings">,
): ClassifiedValidationIssues {
  const { errors, warnings } = validation;
  const integrityErrs = errors.filter((e) => INTEGRITY_ERROR_CODES.has(e.code));
  const tempErrs = errors.filter((e) => e.code === "GCODE_TEMP_EXCEEDED");
  const boundsErrs = errors.filter((e) => e.code === "GCODE_BOUNDS_EXCEEDED");
  const mismatchErr = errors.find((e) => e.code === "GCODE_PRINTER_MISMATCH");
  const modelWarn = warnings.find((w) => w.code === "GCODE_MODEL_UNKNOWN");
  const extraIssues = [...errors, ...warnings].filter(
    (issue) => !COVERED_CHECK_CODES.has(issue.code),
  );

  return {
    integrityErrs,
    tempErrs,
    boundsErrs,
    mismatchErr,
    modelWarn,
    extraIssues,
    integrityBlocked: integrityErrs.length > 0,
  };
}

/**
 * Suggests an alternative registered printer only when validation failed due to
 * target-specific limits or model mismatch (never for binary/empty/dangerous files).
 */
export function findAlternativePrinter(
  validationResult: ValidateUploadResponse | null,
  targetPrinter: PrinterWithStatus | undefined,
  printers: readonly PrinterWithStatus[],
): PrinterWithStatus | null {
  if (!validationResult || validationResult.validation.ok || !targetPrinter) {
    return null;
  }
  const hasFileWideFailure = validationResult.validation.errors.some(
    (e) =>
      INTEGRITY_ERROR_CODES.has(e.code) || e.code === "GCODE_DANGEROUS_COMMAND",
  );
  if (hasFileWideFailure) {
    return null;
  }

  const meta = validationResult.validation.metadata;
  return (
    printers.find((candidate) => {
      if (candidate.profile.id === targetPrinter.profile.id) return false;
      const fp = computeBedFootprint(
        meta.bounds,
        candidate.profile.bedX,
        candidate.profile.bedY,
        candidate.profile.bedZ,
      );
      const tempOk =
        (meta.maxNozzleTemp === null ||
          meta.maxNozzleTemp <= candidate.profile.maxNozzleTemp) &&
        (meta.maxBedTemp === null ||
          meta.maxBedTemp <= candidate.profile.maxBedTemp);
      const modelMatches =
        !meta.printerModel ||
        printerModelsMatch(meta.printerModel, candidate.profile.model);
      return fp.fits && tempOk && modelMatches;
    }) ?? null
  );
}

export interface TargetPrinterHint {
  text: string;
  cls: "st-err" | "st-warn" | "st-run" | "st-ok";
  tag: { cls: "err" | "warn" | "idle" | "ok"; label: string };
}

export function getTargetPrinterHint(
  item: PrinterWithStatus,
): TargetPrinterHint {
  const { profile, status } = item;
  if (status.state === "offline" || status.state === "error") {
    return {
      text: STRINGS.upload.targetUnavailable(
        STRINGS.labels.operationalState[status.state],
      ),
      cls: "st-err",
      tag: { cls: "err", label: STRINGS.upload.matchTags.unavailable },
    };
  }
  if (profile.maintenanceMode) {
    return {
      text: STRINGS.upload.targetMaintenance,
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.unavailable },
    };
  }
  if (isPrinterBusy(status)) {
    return {
      text: STRINGS.upload.targetBusy(
        STRINGS.labels.operationalState[status.state],
        Math.round(status.progress * 100),
      ),
      cls: "st-run",
      tag: { cls: "idle", label: STRINGS.upload.matchTags.busy },
    };
  }
  if (profile.bedState !== "clear_confirmed") {
    return {
      text: STRINGS.upload.targetBedConfirm(
        STRINGS.labels.bedState[profile.bedState],
      ),
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.unlock },
    };
  }
  return {
    text: STRINGS.upload.targetBedReady,
    cls: "st-ok",
    tag: { cls: "ok", label: STRINGS.upload.matchTags.ready },
  };
}
