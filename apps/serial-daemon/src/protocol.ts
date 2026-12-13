import {
  hasUnbalancedParens,
  isAllowedParenInTextCommand,
  MAX_MARLIN_GCODE_OPCODE,
  parseStandardGcodeCommand,
  type ParsedStandardGcodeCommand,
} from "@lapin/gcode";
import type { PrinterTemperatures } from "@lapin/shared";

const LEADING_LINE_NUMBER_RE = /^N\d+\s*/i;
const ANY_N_PREFIX_RE = /^N(?![A-Z_])/i;
const VALID_N_PREFIX_RE = /^N\d+(?:$|\s+|[A-Z_])/i;
const TRAILING_CHECKSUM_RE = /\s*\*\d+\s*$/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
// Marlin 2.x serial_line_buffer[MAX_CMD_SIZE] holds 96 bytes including the NUL terminator (95 bytes before '\n').
export const MARLIN_MAX_CMD_SIZE = 96;
export const MARLIN_MAX_FRAME_LINE_BYTES = MARLIN_MAX_CMD_SIZE - 1;
// Leaves room for `N<up to 7-digit line> <cmd>*<3-digit cs>` <= 95 bytes.
export const MAX_CLEAN_COMMAND_BYTES = 82;
// `"M117 "` (5 bytes) + <= 70 UTF-8 bytes <= 75 bytes (always fits MAX_CMD_SIZE even at huge line numbers).
export const MAX_M117_MESSAGE_BYTES = 70;
// Cap `M486 A<object-name>` commands at 75 UTF-8 bytes so numbered frames always fit Marlin MAX_CMD_SIZE (96B).
export const MAX_M486_COMMAND_BYTES = 75;
// Matches Marlin's integer codenum parser: leading zeros, optional spaces, decimal subcodes, and spaceless args.
const BLOCKED_USER_PROTOCOL_CMD_RE = /^M\s*0*(?:110|118|155)(?![0-9])/i;
const EXCLUDE_OBJECT_CMD_RE = /^EXCLUDE_OBJECT_(?:DEFINE|START|END)(?:\s|$)/i;
const M117_CMD_RE = /^M117(?:\s|$)/i;
const M486_CMD_RE = /^M0*486\s/i;
const SIGNED_OR_MALFORMED_OPCODE_RE = /^[GMT]\s*(?:[+-]|\.)/i;
// Defense-in-depth aligned with @lapin/gcode against C++ strtof scientific/hex float parsing (`M109 S4e2`, `G1 X10E5`, `M109 S0x1f4`).
const SCIENTIFIC_NOTATION_RE = /[0-9.][eE][+-]?\d/;
const HEX_FLOAT_PARAM_RE = /(?:[A-Z]\s*|[\s=])[+-]?0[xX][0-9a-fA-F.]/i;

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
// Marlin 2.0 non-halting Error: warnings that are followed by `ok` and must NOT abort prints
// (e.g. Cura/OrcaSlicer `M420 S1` without a saved mesh, or missing SD card on Ender-3 V2).
const NON_FATAL_ERROR_RE =
  /^Error:\s*(?:Failed to enable Bed Leveling|EEPROM\b|SD init fail|No SD card|Format error|cold extrusion prevented|Too long extrusion prevented)/i;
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

  // Klipper/OrcaSlicer EXCLUDE_OBJECT_* commands are unsupported on Marlin and routinely exceed MAX_CMD_SIZE (96B).
  if (EXCLUDE_OBJECT_CMD_RE.test(cleaned)) {
    return null;
  }

  // Defense-in-depth against block-delete `/`, parenthesized comment/token smuggling outside
  // M117/M486 A<name>, signed/decimal opcodes (`G+65537`), and uint16-overflow opcodes (I01).
  const parsedStdCmd = assertSafeMarlinCommandGrammar(cleaned);

  // Legitimate slicers occasionally put '*' in M117 LCD messages; strip '*' and truncate text
  // safely to <= 70 UTF-8 bytes on a Unicode codepoint boundary so the frame fits MAX_CMD_SIZE.
  if (M117_CMD_RE.test(cleaned)) {
    const stripped = cleaned.replace(/\*/g, "").trim();
    const spaceIdx = stripped.search(/\s/);
    if (spaceIdx >= 0) {
      const prefix = stripped.slice(0, spaceIdx);
      const message = stripTrailingUnclosedParens(
        truncateUtf8Bytes(
          stripped.slice(spaceIdx + 1).trim(),
          MAX_M117_MESSAGE_BYTES,
        ),
      );
      cleaned = message.length > 0 ? `${prefix} ${message}` : prefix;
    } else {
      cleaned = stripped;
    }
  } else if (cleaned.includes("*")) {
    throw new Error("G-code command contains reserved checksum delimiter '*'");
  }

  // OrcaSlicer/PrusaSlicer emit `M486 A<object-name>` for Marlin Cancel Objects; long STL names
  // can exceed Marlin's 96-byte serial_line_buffer and abort mid-print unless safely truncated.
  if (
    M486_CMD_RE.test(cleaned) &&
    Buffer.byteLength(cleaned, "utf8") > MAX_M486_COMMAND_BYTES
  ) {
    const cmdPrefixMatch = /^M0*486/i.exec(cleaned);
    const cmdLen = cmdPrefixMatch ? cmdPrefixMatch[0].length : 4;
    const rawArgs = cleaned.slice(cmdLen);
    const aMatch = /(?:^|\s)A/i.exec(rawArgs);
    if (aMatch !== null) {
      const nameStart = cmdLen + aMatch.index + aMatch[0].length;
      const prefix = cleaned.slice(0, nameStart);
      const prefixBytes = Buffer.byteLength(prefix, "utf8");
      if (prefixBytes <= MAX_M486_COMMAND_BYTES) {
        const truncatedName = stripTrailingUnclosedParens(
          truncateUtf8Bytes(
            cleaned.slice(nameStart),
            MAX_M486_COMMAND_BYTES - prefixBytes,
          ),
        );
        cleaned = `${prefix}${truncatedName}`;
      }
    }
  }

  const numericArgs = extractNumericArgsForFormatCheck(cleaned, parsedStdCmd);
  if (SCIENTIFIC_NOTATION_RE.test(numericArgs)) {
    throw new Error(
      "G-code command contains disallowed scientific-notation number",
    );
  }
  if (HEX_FLOAT_PARAM_RE.test(numericArgs)) {
    throw new Error("G-code command contains disallowed hex-float number");
  }

  if (Buffer.byteLength(cleaned, "utf8") > MAX_CLEAN_COMMAND_BYTES) {
    throw new Error(
      `G-code command exceeds maximum safe length (${MAX_CLEAN_COMMAND_BYTES} bytes)`,
    );
  }

  return cleaned;
}

function assertSafeMarlinCommandGrammar(
  cmd: string,
): ParsedStandardGcodeCommand | null {
  if (cmd.startsWith("/")) {
    throw new Error("G-code command contains unsupported block-delete '/' prefix");
  }
  if (cmd.includes("(") || cmd.includes(")")) {
    if (hasUnbalancedParens(cmd) || !isAllowedParenInTextCommand(cmd)) {
      throw new Error("G-code command contains disallowed parenthesized comment/token");
    }
  }
  if (SIGNED_OR_MALFORMED_OPCODE_RE.test(cmd)) {
    throw new Error("G-code command contains malformed signed or decimal opcode");
  }
  const parsedCmd = parseStandardGcodeCommand(cmd);
  if (parsedCmd !== null && parsedCmd.isOpcodeOutOfRange) {
    throw new Error(
      `G-code command opcode is outside valid uint16 range (0..${MAX_MARLIN_GCODE_OPCODE})`,
    );
  }
  return parsedCmd;
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return input;
  }
  let out = "";
  let usedBytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + chBytes > maxBytes) {
      break;
    }
    out += ch;
    usedBytes += chBytes;
  }
  return out.trimEnd();
}

/**
 * If UTF-8 truncation cut inside a balanced `(...)` group in `M117`/`M486 A<name>`,
 * trims back before the earliest unclosed `(` so downstream `formatMarlinFrame()` never
 * rejects an already-validated command with unbalanced parentheses.
 */
function stripTrailingUnclosedParens(input: string): string {
  const openIndices: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") {
      openIndices.push(i);
    } else if (ch === ")" && openIndices.length > 0) {
      openIndices.pop();
    }
  }
  if (openIndices.length === 0) {
    return input;
  }
  return input.slice(0, openIndices[0]!).trimEnd();
}

function extractNumericArgsForFormatCheck(
  cleaned: string,
  parsedCmd: ParsedStandardGcodeCommand | null,
): string {
  if (parsedCmd !== null) {
    const { baseCmd } = parsedCmd;
    // Re-slice rawArgs from `cleaned` in case M117/M486 truncation shortened it above.
    const currentCmd = parseStandardGcodeCommand(cleaned);
    const rawArgs = currentCmd?.rawArgs ?? parsedCmd.rawArgs;
    if (baseCmd === "M117") {
      return "";
    }
    if (baseCmd === "M486") {
      // M486 A<name> carries a free-text object name after `A`; still check args before `A`.
      const aIdx = rawArgs.search(/(?:^|\s)A/i);
      return aIdx >= 0 ? rawArgs.slice(0, aIdx) : rawArgs;
    }
    return rawArgs;
  }
  const spaceIdx = cleaned.search(/\s/);
  return spaceIdx >= 0 ? cleaned.slice(spaceIdx) : "";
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

  assertSafeMarlinCommandGrammar(normalized);

  const payload = `N${lineNumber} ${normalized}`;
  const cs = computeMarlinChecksum(payload);
  const line = `${payload}*${cs}`;
  if (Buffer.byteLength(line, "utf8") > MARLIN_MAX_FRAME_LINE_BYTES) {
    throw new Error(
      `Marlin command frame exceeds MAX_CMD_SIZE (${MARLIN_MAX_FRAME_LINE_BYTES} bytes)`,
    );
  }
  return `${line}\n`;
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

  if (NON_FATAL_ERROR_RE.test(line)) {
    return { kind: "info", raw: line };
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
