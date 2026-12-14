import {
  normalizePrinterModel,
  printerModelsMatch,
  type GcodeMetadata,
  type GcodeValidationResult,
  type PrinterPhysicalLimits,
  type ValidationIssue,
} from "@lapin/shared";
import type { GcodeAnalysis } from "./stream-reader.js";

export { normalizePrinterModel };
export const modelsMatch = printerModelsMatch;

const XY_TOLERANCE_MM = 2;
const Z_TOLERANCE_MM = 1;

export interface PrinterValidationProfile extends PrinterPhysicalLimits {
  model: string;
}

/**
 * Pure printer-profile compatibility check (thermal limits, X/Y/Z travel bounds,
 * and slicer model match) operating solely on persisted `GcodeMetadata`.
 * Used by both `validateGcodeForPrinter` and queue eligibility/timeline matching (A04).
 */
export function validateGcodeMetadataForPrinter(
  metadata: GcodeMetadata,
  profile: PrinterValidationProfile,
): GcodeValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  // Thermal safety checks (hard blocks)
  if (
    metadata.maxNozzleTemp !== null &&
    metadata.maxNozzleTemp > profile.maxNozzleTemp
  ) {
    errors.push({
      code: "GCODE_TEMP_EXCEEDED",
      severity: "error",
      params: {
        target: "nozzle",
        value: metadata.maxNozzleTemp,
        limit: profile.maxNozzleTemp,
      },
    });
  }

  if (metadata.maxBedTemp !== null && metadata.maxBedTemp > profile.maxBedTemp) {
    errors.push({
      code: "GCODE_TEMP_EXCEEDED",
      severity: "error",
      params: {
        target: "bed",
        value: metadata.maxBedTemp,
        limit: profile.maxBedTemp,
      },
    });
  }

  // Physical coordinate bounds checks (hard blocks)
  checkBounds(metadata.bounds.minX, metadata.bounds.maxX, "X", profile.bedX, XY_TOLERANCE_MM, errors);
  checkBounds(metadata.bounds.minY, metadata.bounds.maxY, "Y", profile.bedY, XY_TOLERANCE_MM, errors);
  checkBounds(metadata.bounds.minZ, metadata.bounds.maxZ, "Z", profile.bedZ, Z_TOLERANCE_MM, errors);

  // Printer model compatibility check
  if (metadata.printerModel === null) {
    if (errors.length === 0) {
      warnings.push({
        code: "GCODE_MODEL_UNKNOWN",
        severity: "warning",
        params: { expectedModel: profile.model },
      });
    }
  } else if (!modelsMatch(metadata.printerModel, profile.model)) {
    errors.push({
      code: "GCODE_PRINTER_MISMATCH",
      severity: "error",
      params: {
        gcodeModel: metadata.printerModel,
        printerModel: profile.model,
      },
    });
  }

  return {
    ok: errors.length === 0,
    requiresConfirmation: errors.length === 0 && warnings.length > 0,
    errors,
    warnings,
    metadata,
  };
}

export function validateGcodeForPrinter(
  analysis: GcodeAnalysis,
  profile: PrinterValidationProfile,
): GcodeValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const { metadata } = analysis;

  if (analysis.isBinary) {
    errors.push({ code: "GCODE_BINARY_UNSUPPORTED", severity: "error" });
    return {
      ok: false,
      requiresConfirmation: false,
      errors,
      warnings,
      metadata,
    };
  }

  if (metadata.commandLines === 0) {
    errors.push({ code: "GCODE_EMPTY", severity: "error" });
  } else {
    if (metadata.movementCommands === 0) {
      errors.push({ code: "GCODE_NO_MOVEMENT", severity: "error" });
    }
    if (!metadata.hasEndCommand) {
      errors.push({ code: "GCODE_TRUNCATED", severity: "error" });
    }
  }

  // Dangerous firmware / safety-bypass commands (hard blocks)
  if (analysis.dangerousCommands && analysis.dangerousCommands.length > 0) {
    for (const command of analysis.dangerousCommands) {
      errors.push({
        code: "GCODE_DANGEROUS_COMMAND",
        severity: "error",
        params: { command },
      });
    }
  }

  const profileResult = validateGcodeMetadataForPrinter(metadata, profile);
  errors.push(...profileResult.errors);
  if (errors.length === 0) {
    warnings.push(...profileResult.warnings);
  }

  return {
    ok: errors.length === 0,
    requiresConfirmation: errors.length === 0 && warnings.length > 0,
    errors,
    warnings,
    metadata,
  };
}

function checkBounds(
  minVal: number | null,
  maxVal: number | null,
  axis: "X" | "Y" | "Z",
  limit: number,
  tolerance: number,
  errors: ValidationIssue[],
): void {
  if (minVal !== null && minVal < -tolerance) {
    errors.push({
      code: "GCODE_BOUNDS_EXCEEDED",
      severity: "error",
      params: { axis, value: roundMm(minVal), limit: -tolerance },
    });
  }
  if (maxVal !== null && maxVal > limit + tolerance) {
    errors.push({
      code: "GCODE_BOUNDS_EXCEEDED",
      severity: "error",
      params: { axis, value: roundMm(maxVal), limit },
    });
  }
}

function roundMm(value: number): number {
  return Math.round(value * 100) / 100;
}
