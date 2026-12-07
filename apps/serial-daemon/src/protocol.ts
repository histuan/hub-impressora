import type { PrinterTemperatures } from "@lapin/shared";

const LEADING_LINE_NUMBER_RE = /^N\d+\s*/i;
const ANY_N_PREFIX_RE = /^N(?![A-Z_])/i;
const VALID_N_PREFIX_RE = /^N\d+(?:$|\s+|[A-Z_])/i;
const TRAILING_CHECKSUM_RE = /\s*\*\d+\s*$/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const MAX_CLEAN_COMMAND_LENGTH = 256;
// Matches Marlin's integer codenum parser: leading zeros, optional spaces, decimal subcodes, and spaceless args.
const BLOCKED_USER_PROTOCOL_CMD_RE = /^M\s*0*(?:110|118|155)(?![0-9])/i;
const M117_CMD_RE = /^M117\b/i;

// Match both `T:205.12 /210.00` (M155/M105) and `T:180.50 E:0 W:?` (M109/M190 without `/target`).
const TEMP_NOZZLE_RE =
  /(?:^|\s)T\d*:(-?\d+(?:\.\d+)?)(?:\s*\/\s*(-?\d+(?:\.\d+)?))?/i;
const TEMP_BED_RE =
  /(?:^|\s)B:(-?\d+(?:\.\d+)?)(?:\s*\/\s*(-?\d+(?:\.\d+)?))?/i;
const RESEND_RE = /^(?:resend|rs)\s*:?\s*(\d+)\b/i;
const OK_RE = /^ok(?:\s|$)/i;
const OK_LINE_RE = /\bN(\d+)\b/i;
const BUSY_RE = /^(?:echo:\s*)?busy:\s*(.*)$/i;
const FIRMWARE_RE =
  /FIRMWARE_NAME:([^\s].*?)(?:\s+SOURCE_CODE_URL:|\s+PROTOCOL_VERSION:|\s+MACHINE_TYPE:|\s+EXTRUDER_COUNT:|$)/i;
const RECOVERABLE_ERROR_RE =
  /^Error:\s*(?:checksum mismatch|Line Number is not Last Line Number\+1|No Checksum with line number|No Line Number with checksum)/i;
const FATAL_ERROR_RE = /^(?:Error:\s*(.+)|!!(.*)|kill\(\)\s*called!(.*))$/i;
const BOOT_BANNER_RE =
  /^(?:start|echo:\s*Marlin\b|echo:\s*Last Updated:|echo:\s*Compiled:|echo:\s*Free Memory:)/i;

export type MarlinParsedLine =
  | {
      kind: "ok";
      lineNumber: number | null;
      temperatures: Partial<PrinterTemperatures> | null;
      raw: string;
    }
  | {
      kind: "resend";
      lineNumber: number;
      raw: string;
    }
  | {
      kind: "busy";
      detail: string;
      raw: string;
    }
  | {
      kind: "temperature";
      temperatures: Partial<PrinterTemperatures>;
      raw: string;
    }
  | {
      kind: "firmware";
      firmwareName: string;
      raw: string;
    }
  | {
      kind: "boot";
      raw: string;
    }
  | {
      kind: "protocol_error";
      reason: string;
      raw: string;
    }
  | {
      kind: "fatal_error";
      reason: string;
      raw: string;
    }
  | {
      kind: "info";
      raw: string;
    };

/**
 * Strips comments and whitespace from a single LF-delimited user G-code line for Marlin transmission.
 * - Rejects NUL bytes, bare CR (`\r`), LF (`\n`), and illegal control chars (prevents CWE-436 bypass).
 * - Blocks serial-protocol spoofing/desync commands (`M118`, `M110`, `M155`) in user G-code (defense-in-depth).
 * - Safely sanitizes `*` in `M117` LCD messages while rejecting `*` in all other commands.
 */
export function stripAndCleanGcodeLine(rawLine: string): string | null {
  if (rawLine.includes("\0")) {
    throw new Error("G-code line contains NUL byte");
  }
  if (rawLine.includes("\r") || rawLine.includes("\n")) {
    throw new Error("G-code line contains illegal CR/LF control character");
  }

  // Remove inline comment starting at first ';'
  const semiIdx = rawLine.indexOf(";");
  let cleaned = semiIdx >= 0 ? rawLine.slice(0, semiIdx) : rawLine;
  cleaned = cleaned.trim();

  if (cleaned.length === 0 || cleaned === "%") {
    return null;
  }

  // Reject malformed Klipper/Marlin line-number prefixes (e.g. `N 1 M118 ok`, `N-1 M104 S500`)
  if (ANY_N_PREFIX_RE.test(cleaned) && !VALID_N_PREFIX_RE.test(cleaned)) {
    throw new Error("G-code line contains malformed line-number prefix");
  }

  // Strip pre-numbered prefixes or checksums if a slicer emitted them
  cleaned = cleaned.replace(LEADING_LINE_NUMBER_RE, "").trim();
  // Reject duplicate/stacked N prefixes (e.g. `N1 N2 M118 ok`)
  if (ANY_N_PREFIX_RE.test(cleaned)) {
    throw new Error("G-code line contains malformed line-number prefix");
  }
  cleaned = cleaned.replace(TRAILING_CHECKSUM_RE, "").trim();

  if (cleaned.length === 0) {
    return null;
  }

  if (CONTROL_CHARS_RE.test(cleaned)) {
    throw new Error("G-code line contains illegal control characters");
  }

  if (BLOCKED_USER_PROTOCOL_CMD_RE.test(cleaned)) {
    throw new Error("G-code line contains blocked serial-control command");
  }

  // Legitimate slicers occasionally put '*' in M117 LCD messages; strip '*' only in M117.
  if (M117_CMD_RE.test(cleaned)) {
    cleaned = cleaned.replace(/\*/g, "").trim();
  } else if (cleaned.includes("*")) {
    throw new Error("G-code command contains reserved checksum delimiter '*'");
  }

  if (cleaned.length > MAX_CLEAN_COMMAND_LENGTH) {
    throw new Error("G-code command exceeds maximum safe length");
  }

  return cleaned;
}

/**
 * Computes the 8-bit XOR checksum across all bytes of a Marlin command payload
 * (everything strictly before the '*' delimiter, e.g. `N1 G28`).
 */
export function computeMarlinChecksum(payload: string): number {
  const bytes = Buffer.from(payload, "utf8");
  let checksum = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    checksum ^= bytes[i]!;
  }
  return checksum & 0xff;
}

/**
 * Formats a single Marlin numbered + checksummed command frame terminated by LF.
 */
export function formatMarlinFrame(lineNumber: number, command: string): string {
  if (!Number.isInteger(lineNumber) || lineNumber < 0) {
    throw new Error("Marlin lineNumber must be a non-negative integer");
  }
  const normalized = command.trim();
  if (
    normalized.length === 0 ||
    normalized.includes("\n") ||
    normalized.includes("\r") ||
    normalized.includes("\0") ||
    normalized.includes("*") ||
    normalized.includes(";") ||
    CONTROL_CHARS_RE.test(normalized)
  ) {
    throw new Error("Invalid Marlin command payload for framing");
  }

  const payload = `N${lineNumber} ${normalized}`;
  const cs = computeMarlinChecksum(payload);
  return `${payload}*${cs}\n`;
}

/**
 * Extracts nozzle and/or bed temperatures from M155 auto-reports, M105/ok replies,
 * and M109/M190 heating reports (with or without `/target`).
 */
export function parseTemperatures(
  line: string,
): Partial<PrinterTemperatures> | null {
  const nozzleMatch = TEMP_NOZZLE_RE.exec(line);
  const bedMatch = TEMP_BED_RE.exec(line);
  if (!nozzleMatch && !bedMatch) {
    return null;
  }

  const result: Partial<PrinterTemperatures> = {};
  if (nozzleMatch) {
    const current = Number(nozzleMatch[1]);
    if (Number.isFinite(current)) {
      result.nozzleCurrent = current;
    }
    if (nozzleMatch[2] !== undefined) {
      const target = Number(nozzleMatch[2]);
      if (Number.isFinite(target)) {
        result.nozzleTarget = target;
      }
    }
  }
  if (bedMatch) {
    const current = Number(bedMatch[1]);
    if (Number.isFinite(current)) {
      result.bedCurrent = current;
    }
    if (bedMatch[2] !== undefined) {
      const target = Number(bedMatch[2]);
      if (Number.isFinite(target)) {
        result.bedTarget = target;
      }
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Parses a single response line received from a Marlin firmware controller.
 */
export function parseMarlinResponse(rawLine: string): MarlinParsedLine {
  const line = rawLine.replace(/\r/g, "").trim();

  if (line.length === 0) {
    return { kind: "info", raw: "" };
  }

  const resendMatch = RESEND_RE.exec(line);
  if (resendMatch) {
    const lineNumber = Number.parseInt(resendMatch[1]!, 10);
    if (Number.isSafeInteger(lineNumber) && lineNumber >= 0) {
      return { kind: "resend", lineNumber, raw: line };
    }
  }

  if (OK_RE.test(line)) {
    const lineMatch = OK_LINE_RE.exec(line);
    const parsedNum = lineMatch ? Number.parseInt(lineMatch[1]!, 10) : null;
    return {
      kind: "ok",
      lineNumber:
        parsedNum !== null && Number.isSafeInteger(parsedNum)
          ? parsedNum
          : null,
      temperatures: parseTemperatures(line),
      raw: line,
    };
  }

  const busyMatch = BUSY_RE.exec(line);
  if (busyMatch) {
    return {
      kind: "busy",
      detail: (busyMatch[1] ?? "").trim() || "processing",
      raw: line,
    };
  }

  if (RECOVERABLE_ERROR_RE.test(line)) {
    return {
      kind: "protocol_error",
      reason: line.slice(0, 160),
      raw: line,
    };
  }

  const fatalMatch = FATAL_ERROR_RE.exec(line);
  if (fatalMatch) {
    const detail = (
      fatalMatch[1] ??
      fatalMatch[2] ??
      fatalMatch[3] ??
      line
    ).trim();
    return {
      kind: "fatal_error",
      reason: (detail || line).slice(0, 160),
      raw: line,
    };
  }

  const firmwareMatch = FIRMWARE_RE.exec(line);
  if (firmwareMatch) {
    return {
      kind: "firmware",
      firmwareName: firmwareMatch[1]!.trim(),
      raw: line,
    };
  }

  const temps = parseTemperatures(line);
  if (temps) {
    return {
      kind: "temperature",
      temperatures: temps,
      raw: line,
    };
  }

  if (BOOT_BANNER_RE.test(line)) {
    return { kind: "boot", raw: line };
  }

  return { kind: "info", raw: line };
}
