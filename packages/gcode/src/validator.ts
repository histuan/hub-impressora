import type {
  GcodeValidationResult,
  PrinterPhysicalLimits,
  ValidationIssue,
} from "@lapam/shared";
import type { GcodeAnalysis } from "./stream-reader.js";

const XY_TOLERANCE_MM = 2;
const Z_TOLERANCE_MM = 1;

const IGNORED_BRAND_TOKENS = new Set([
  "creality",
  "bambu",
  "bambulab",
  "prusa",
  "anycubic",
  "elegoo",
  "voron",
  "sovol",
]);

export interface PrinterValidationProfile extends PrinterPhysicalLimits {
  model: string;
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

export function normalizePrinterModel(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\s*(?:mm\s*)?nozzle\b/g, " ")
    .replace(/\b\d+(?:\.\d+)?\s*mm\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  const tokens = cleaned
    .split(/\s+/)
    .filter((token) => token.length > 0 && !IGNORED_BRAND_TOKENS.has(token));

  return tokens.join(" ");
}

export function modelsMatch(gcodeModel: string, profileModel: string): boolean {
  const normalizedGcode = normalizePrinterModel(gcodeModel);
  const normalizedProfile = normalizePrinterModel(profileModel);
  if (normalizedGcode.length === 0 || normalizedProfile.length === 0) {
    return false;
  }
  return normalizedGcode === normalizedProfile;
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
