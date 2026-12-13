// Shared pure G-code command and parameter parser consumed by both @lapin/gcode
// and @lapin/serial-daemon so upload validation and runtime serial tracking use
// the exact same grammar and uint16 opcode bounds.

/** Maximum numeric opcode representable by Marlin's `uint16_t codenum`. */
export const MAX_MARLIN_GCODE_OPCODE = 65535;

const STANDARD_GCODE_RE = /^([GMT])\s*(\d+(?:\.\d+)?)(.*)$/i;
const PARAM_RE = /([A-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/gi;
const VALID_AXIS_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?=$|\s|[A-Za-z])/;

export interface ParsedGcodeParam {
  letter: string;
  value: number;
}

export interface ParsedStandardGcodeCommand {
  /** Uppercase standard command letter (`G`, `M`, or `T`). */
  letter: "G" | "M" | "T";
  /** Raw numeric token captured after the command letter (e.g. `"001"`, `"90.9"`, `"65537"`). */
  rawNumber: string;
  /** Integer part with redundant leading zeros stripped (e.g. `"1"`, `"104"`, `"65537"`). */
  intPart: string;
  /** Parsed integer opcode within `0..65535`, or `null` if out of range / non-finite. */
  codeNumber: number | null;
  /** True when the opcode token includes a decimal subcode (e.g. `G90.9`). */
  hasDecimalSubcode: boolean;
  /** True when the integer opcode falls outside Marlin's `uint16_t` range (`0..65535`). */
  isOpcodeOutOfRange: boolean;
  /** Canonical integer base command (e.g. `"G1"`, `"M104"`, `"G65537"`). */
  baseCmd: string;
  /** Full normalized command token (includes finite decimal subcode when present). */
  cmd: string;
  /** Unparsed trailing argument substring immediately following the opcode digits. */
  rawArgs: string;
}

export interface ParsedG28Flags {
  skipIfTrusted: boolean;
  hasX: boolean;
  hasY: boolean;
  hasZ: boolean;
  hasExplicitAxis: boolean;
}

/**
 * Parses a standard `G`/`M`/`T` G-code command line (supporting optional spaces
 * between command letter and digits, leading zeros, and spaceless arguments such as
 * `G1X100Y100Z200`, `M104S210`, or `G001 X+100 Y.5`).
 */
export function parseStandardGcodeCommand(
  line: string,
): ParsedStandardGcodeCommand | null {
  const trimmed = line.trim();
  const match = STANDARD_GCODE_RE.exec(trimmed);
  if (match === null) {
    return null;
  }

  const letter = (match[1] ?? "").toUpperCase() as "G" | "M" | "T";
  const rawNumber = match[2] ?? "";
  const rawArgs = match[3] ?? "";
  const hasDecimalSubcode = rawNumber.includes(".");
  const rawIntPart = rawNumber.split(".")[0] ?? rawNumber;
  const intPart = rawIntPart.replace(/^0+(?=\d)/, "");

  // Reject any opcode outside uint16_t (0..65535) without trusting IEEE-754 precision on huge digit strings.
  const parsedInt =
    intPart.length > 0 && intPart.length <= 5 && /^\d+$/.test(intPart)
      ? Number.parseInt(intPart, 10)
      : null;
  const codeNumber =
    parsedInt !== null &&
    Number.isSafeInteger(parsedInt) &&
    parsedInt >= 0 &&
    parsedInt <= MAX_MARLIN_GCODE_OPCODE
      ? parsedInt
      : null;
  const isOpcodeOutOfRange = codeNumber === null;

  const parsedNum = Number(rawNumber);
  const normalizedNum = Number.isFinite(parsedNum)
    ? String(parsedNum)
    : rawNumber;
  const cmd = `${letter}${normalizedNum}`;
  const baseCmd = `${letter}${intPart}`;

  return {
    letter,
    rawNumber,
    intPart,
    codeNumber,
    hasDecimalSubcode,
    isOpcodeOutOfRange,
    baseCmd,
    cmd,
    rawArgs,
  };
}

/**
 * Extracts letter/number G-code parameters from a command argument string,
 * handling spaceless sequences (`X100Y100Z200`), optional spaces (`X 100`),
 * explicit signs (`X+100`, `Y-50`), and leading-dot decimals (`Y.5`).
 */
export function parseGcodeParams(rawArgs: string): ParsedGcodeParam[] {
  const params: ParsedGcodeParam[] = [];
  PARAM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PARAM_RE.exec(rawArgs)) !== null) {
    const letter = (match[1] ?? "").toUpperCase();
    const value = Number.parseFloat(match[2] ?? "");
    if (Number.isFinite(value)) {
      params.push({ letter, value });
    }
  }
  return params;
}

/**
 * Checks whether `rawArgs` contains any duplicate or malformed parameter for a letter
 * in `checkedAxes` (e.g. `X100 X-100`, `X X-100`, `X.`, `X-`, `X--100`, `X10.20.30`).
 * Prevents Marlin `FASTER_GCODE_PARSER` first-vs-last and `strtof` parser differentials.
 */
export function hasMalformedOrDuplicateAxisParams(
  rawArgs: string,
  checkedAxes: ReadonlySet<string>,
): boolean {
  const seen = new Set<string>();
  for (let i = 0; i < rawArgs.length; i += 1) {
    const ch = rawArgs[i]!;
    if (!/[A-Za-z]/.test(ch)) {
      continue;
    }
    const letter = ch.toUpperCase();
    if (!checkedAxes.has(letter)) {
      continue;
    }
    if (seen.has(letter)) {
      return true;
    }
    seen.add(letter);

    let j = i + 1;
    while (j < rawArgs.length && /\s/.test(rawArgs[j]!)) {
      j += 1;
    }
    const tail = rawArgs.slice(j);
    const numMatch = VALID_AXIS_NUMBER_RE.exec(tail);
    if (numMatch === null) {
      return true;
    }
    const value = Number.parseFloat(numMatch[0]);
    if (!Number.isFinite(value)) {
      return true;
    }
    i = j + numMatch[0].length - 1;
  }
  return false;
}

/**
 * Parses `G28` axis and conditional-homing (`O`) flags from the argument tail,
 * supporting both spaced (`G28 X Y`, `G28 O`) and glued (`G28 XY`, `G28XY`) forms.
 */
export function parseG28Flags(rawArgs: string): ParsedG28Flags {
  const upper = rawArgs.toUpperCase();
  const skipIfTrusted = upper.includes("O");
  const hasX = upper.includes("X");
  const hasY = upper.includes("Y");
  const hasZ = upper.includes("Z");
  return {
    skipIfTrusted,
    hasX,
    hasY,
    hasZ,
    hasExplicitAxis: hasX || hasY || hasZ,
  };
}

/**
 * Returns true if `line` has unbalanced parentheses (`(` without matching `)` or stray `)`).
 * Shared between `@lapin/gcode` and `@lapin/serial-daemon` for identical upload/framing grammar.
 */
export function hasUnbalancedParens(line: string): boolean {
  let depth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) {
        return true;
      }
    }
  }
  return depth !== 0;
}

/**
 * Returns true ONLY when balanced parentheses appear inside free-text filename/message
 * arguments of `M117`, `M486 A<name>`, or Klipper `EXCLUDE_OBJECT_(DEFINE|START|END)`.
 * Shared single source of truth between `@lapin/gcode` validation and `@lapin/serial-daemon` framing.
 */
export function isAllowedParenInTextCommand(
  commandWithoutLineNumber: string,
): boolean {
  if (/^M0*117\s/i.test(commandWithoutLineNumber)) {
    return true;
  }
  if (/^EXCLUDE_OBJECT_(?:DEFINE|START|END)\s/i.test(commandWithoutLineNumber)) {
    return true;
  }
  if (/^M0*486\s/i.test(commandWithoutLineNumber)) {
    const rawArgs = commandWithoutLineNumber.replace(/^M0*486/i, "");
    const aIdx = rawArgs.search(/(?:^|\s)A/i);
    if (aIdx < 0) {
      return false;
    }
    const beforeName = rawArgs.slice(0, aIdx);
    return !beforeName.includes("(") && !beforeName.includes(")");
  }
  return false;
}
