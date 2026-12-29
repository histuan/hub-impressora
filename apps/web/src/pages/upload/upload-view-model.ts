import {
  printerModelsMatch,
  type GcodeMultiAnalyzeResponse,
  type GcodePrinterAvailability,
  type GcodePrinterMatch,
  type GcodeValidationResult,
  type PrinterProfile,
  type QueueSnapshotResponse,
  type ValidationIssue,
} from "@lapin/shared";
import type { PrinterWithStatus } from "../../api/types.js";
import { computeBedFootprint, formatDuration } from "../../core/formatters.js";
import {
  isBedConfirmationExpired,
  isBedConfirmationValid,
  isPrinterBusy,
} from "../../core/printer-view-model.js";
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

/** The part of a printer that the analysis of a file depends on. */
export function printerLimitsKey({ model, bedX, bedY, bedZ, maxNozzleTemp, maxBedTemp }: PrinterProfile): string {
  return [model, bedX, bedY, bedZ, maxNozzleTemp, maxBedTemp].join("|");
}

/** The limits of each printer when the file was analyzed, by printer id. */
export type AnalyzedLimits = Readonly<Record<string, string>>;

/** The printers whose result in the analysis says nothing about them as they are now. */
export function findOutdatedPrinters(
  analyzedLimits: AnalyzedLimits,
  printers: readonly PrinterWithStatus[],
): ReadonlySet<string> {
  return new Set(
    printers
      .filter(({ profile }) => analyzedLimits[profile.id] !== printerLimitsKey(profile))
      .map(({ profile }) => profile.id),
  );
}

/**
 * What an analysis still says about a printer that changed after it: the queue, but not whether
 * the file fits. Only the Hub can tell that now, so the printer is not left out either.
 */
export function withoutOutdatedResult(match: GcodePrinterMatch, outdated: boolean): GcodePrinterMatch {
  return outdated ? { ...match, compatible: true, canEnqueue: true } : match;
}

/**
 * Resolves live printer availability combining static G-code compatibility from
 * the server analysis with live printer state, bed expiry, and queue snapshot.
 */
export function resolveLivePrinterAvailability(
  item: PrinterWithStatus,
  match: GcodePrinterMatch | undefined,
  queueSnapshot: QueueSnapshotResponse | null,
  nowMs: number,
): {
  availability: GcodePrinterAvailability;
  queueAhead: number;
  bedExpiredNow: boolean;
} {
  const { profile, status } = item;
  const liveQueueAhead =
    queueSnapshot !== null &&
    Object.prototype.hasOwnProperty.call(
      queueSnapshot.nextByPrinterId,
      profile.id,
    )
      ? (queueSnapshot.nextByPrinterId[profile.id]?.eligibleCount ?? 0)
      : (match?.queueLengthAhead ?? 0);
  const bedExpiredNow = isBedConfirmationExpired(profile, nowMs);

  if (match && !match.compatible) {
    return {
      availability: "incompatible",
      queueAhead: liveQueueAhead,
      bedExpiredNow,
    };
  }
  if (profile.maintenanceMode) {
    return {
      availability: "maintenance",
      queueAhead: liveQueueAhead,
      bedExpiredNow,
    };
  }
  if (status.state === "offline") {
    return {
      availability: "offline",
      queueAhead: liveQueueAhead,
      bedExpiredNow,
    };
  }
  if (status.state === "error") {
    return {
      availability: "error",
      queueAhead: liveQueueAhead,
      bedExpiredNow,
    };
  }
  if (profile.queuePaused) {
    return {
      availability: "queue_paused",
      queueAhead: liveQueueAhead,
      bedExpiredNow,
    };
  }
  if (isPrinterBusy(status)) {
    return {
      availability: "busy",
      queueAhead: liveQueueAhead,
      bedExpiredNow,
    };
  }
  if (liveQueueAhead > 0) {
    return {
      availability: "queued_ahead",
      queueAhead: liveQueueAhead,
      bedExpiredNow,
    };
  }
  if (isBedConfirmationValid(profile, nowMs)) {
    return {
      availability: "ready_now",
      queueAhead: 0,
      bedExpiredNow: false,
    };
  }
  if (bedExpiredNow) {
    return {
      availability: "bed_expired",
      queueAhead: 0,
      bedExpiredNow: true,
    };
  }
  return {
    availability: "needs_bed_confirm",
    queueAhead: 0,
    bedExpiredNow: false,
  };
}

/**
 * Suggests an alternative registered printer when validation failed for the
 * currently selected printer (uses server multi-printer analysis first).
 */
export function findAlternativePrinter(
  analysis: GcodeMultiAnalyzeResponse | null,
  activeValidation: GcodeValidationResult | null,
  targetPrinter: PrinterWithStatus | undefined,
  allPrinters: readonly PrinterWithStatus[],
  outdatedPrinterIds: ReadonlySet<string> = new Set(),
): PrinterWithStatus | null {
  const printers = allPrinters.filter((p) => !outdatedPrinterIds.has(p.profile.id));
  if (!analysis || !activeValidation || activeValidation.ok || !targetPrinter) {
    return null;
  }
  const hasFileWideFailure = activeValidation.errors.some(
    (e) =>
      INTEGRITY_ERROR_CODES.has(e.code) || e.code === "GCODE_DANGEROUS_COMMAND",
  );
  if (hasFileWideFailure) {
    return null;
  }

  for (const match of analysis.matches) {
    if (match.compatible && match.printerId !== targetPrinter.profile.id) {
      const found = printers.find((p) => p.profile.id === match.printerId);
      if (found) return found;
    }
  }

  const meta = activeValidation.metadata;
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
  nowMs: number,
  match?: GcodePrinterMatch,
  queueSnapshot: QueueSnapshotResponse | null = null,
  outdated = false,
): TargetPrinterHint {
  const { profile, status } = item;
  const { availability, queueAhead } = resolveLivePrinterAvailability(
    item,
    match,
    queueSnapshot,
    nowMs,
  );

  if (availability === "incompatible") {
    return {
      text: match?.validation.errors[0]
        ? STRINGS.errors[match.validation.errors[0].code] ??
          STRINGS.upload.matchTags.incompatible
        : STRINGS.upload.matchTags.incompatible,
      cls: "st-err",
      tag: { cls: "err", label: STRINGS.upload.matchTags.incompatible },
    };
  }
  if (availability === "offline" || availability === "error") {
    return {
      text: STRINGS.upload.targetUnavailable(
        STRINGS.labels.operationalState[status.state],
      ),
      cls: "st-err",
      tag: { cls: "err", label: STRINGS.upload.matchTags.unavailable },
    };
  }
  if (availability === "maintenance") {
    return {
      text: STRINGS.upload.targetMaintenance,
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.unavailable },
    };
  }
  if (availability === "queue_paused") {
    return {
      text: STRINGS.upload.etaPaused,
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.paused },
    };
  }
  if (availability === "busy") {
    const etaPart =
      match && match.estimatedStartInSec !== null && match.estimatedStartInSec > 0
        ? ` · ${STRINGS.upload.etaStartsIn(formatDuration(match.estimatedStartInSec), match.etaIsLowerBound)}`
        : "";
    return {
      text: `${STRINGS.upload.targetBusy(
        STRINGS.labels.operationalState[status.state],
        Math.round(status.progress * 100),
      )}${etaPart}`,
      cls: "st-run",
      tag: { cls: "idle", label: STRINGS.upload.matchTags.busy },
    };
  }
  if (availability === "queued_ahead") {
    const etaMatchesLiveQueue =
      queueSnapshot === null || (match !== undefined && queueAhead === match.queueLengthAhead);
    const etaPart =
      etaMatchesLiveQueue &&
      match &&
      match.estimatedStartInSec !== null &&
      match.estimatedStartInSec > 0
        ? ` · ${STRINGS.upload.etaStartsIn(
            formatDuration(match.estimatedStartInSec),
            match.etaIsLowerBound,
          )}`
        : "";
    return {
      text: `${STRINGS.upload.targetQueuedAhead(queueAhead)}${etaPart}`,
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.queued },
    };
  }
  if (availability === "bed_expired") {
    return {
      text: STRINGS.upload.etaBedExpired,
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.bedExpired },
    };
  }
  if (availability === "needs_bed_confirm") {
    return {
      text: STRINGS.upload.targetBedConfirm(
        STRINGS.labels.bedState[profile.bedState],
      ),
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.unlock },
    };
  }

  if (outdated) {
    return {
      text: STRINGS.upload.targetNotChecked,
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.notChecked },
    };
  }

  if (match && match.validation.requiresConfirmation) {
    return {
      text: STRINGS.upload.etaNow,
      cls: "st-warn",
      tag: { cls: "warn", label: STRINGS.upload.matchTags.warning },
    };
  }

  return {
    text: STRINGS.upload.targetBedReady,
    cls: "st-ok",
    tag: { cls: "ok", label: STRINGS.upload.matchTags.ready },
  };
}
