import type { GcodeMetadata, GcodeThumbnail, SlicerType } from "@lapin/shared";
import {
  hasMalformedOrDuplicateAxisParams,
  parseG28Flags,
  parseGcodeParams,
  parseStandardGcodeCommand,
  type ParsedGcodeParam,
} from "./gcode-syntax.js";

const END_COMMENT_RE = /^;\s*(EXECUTABLE_BLOCK_END|End of Gcode)/i;
const LAYER_START_COMMENT_RE = /^;\s*(LAYER\s*:\s*-?\d+|LAYER_CHANGE)\b/i;
const END_SECTION_COMMENT_RE = /^;\s*(END_GCODE|EXECUTABLE_BLOCK_END|End of Gcode)\b/i;
const END_COMMAND_NAMES = new Set([
  "M84",
  "M18",
  "TURN_OFF_HEATERS",
  "END_PRINT",
  "PRINT_END",
  "CX_PRINT_END",
]);
const DANGEROUS_STANDARD_COMMANDS = new Set([
  "G18", // ZX arc plane (bypasses XY arc bounds validation)
  "G19", // YZ arc plane (bypasses XY arc bounds validation)
  "G20", // Inch mode (scales all coordinates 25.4x)
  "G53", // Machine-coordinate move (bypasses workspace/G92 offsets)
  "G54", // Select workspace coordinate system 1
  "G55", // Select workspace coordinate system 2
  "G56", // Select workspace coordinate system 3
  "G57", // Select workspace coordinate system 4
  "G58", // Select workspace coordinate system 5
  "G59", // Select workspace coordinate system 6 (also covers G59.1..G59.3 via baseCmd)
  "M0", // Unconditional stop waiting for physical LCD interaction
  "M1", // Conditional stop/sleep waiting for physical LCD interaction
  "M25", // Pause SD print (desyncs hub state machine)
  "M28", // Write arbitrary file to printer SD card
  "M92", // Mutate axis steps/mm (scales physical travel arbitrarily)
  "M110", // Line-number reset (can desync Marlin serial protocol)
  "M112", // Emergency halt
  "M118", // Raw serial echo (can spoof ok/temps/errors on Marlin serial link)
  "M125", // Park head and wait for user interaction
  "M149", // Set temperature units (C/F/K — alters meaning of all subsequent thermal targets)
  "M155", // Temperature auto-report override (can blind telemetry)
  "M211", // Software endstops disable
  "M206", // Persistent home offset shift
  "M290", // Babystepping (shifts physical Z without logical coordinates)
  "M301", // Hotend PID tuning mutation
  "M302", // Cold extrusion safety override
  "M303", // PID autotune (arbitrary thermal override)
  "M304", // Bed PID tuning mutation
  "M306", // MPC thermal model tuning/mutation
  "M428", // Set home offset to current position
  "M600", // Filament change (parks and blocks waiting for physical LCD interaction)
  "M851", // Z-probe offset mutation
  "M500", // Save EEPROM settings
  "M502", // Factory reset EEPROM settings
  "M23", // Select unvalidated SD file
  "M24", // Start/resume unvalidated SD print
  "M32", // Select and start unvalidated SD print
  "M997", // Firmware update trigger
]);
const DANGEROUS_MACRO_COMMANDS = new Set([
  "SET_GCODE_OFFSET",
  "SAVE_CONFIG",
  "SDCARD_PRINT_FILE",
  "FORCE_MOVE",
  "SET_KINEMATIC_POSITION",
  "PID_CALIBRATE",
  "EMERGENCY_STOP",
  "FIRMWARE_RESTART",
  "RESTART",
  "TUNING_TOWER",
  "SAVE_GCODE_STATE",
  "RESTORE_GCODE_STATE",
  "SET_TMC_CURRENT",
  "SET_GCODE_VARIABLE",
  "MANUAL_STEPPER",
  "STEPPER_BUZZ",
]);
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const VALID_LINE_NUMBER_PREFIX_RE = /^N\d+(?:$|\s+|[A-Z_])/i;
const VALID_STRIP_N_PREFIX_RE = /^N\d+\s*/i;
const KLIPPER_ANY_N_PREFIX_RE = /^N(?![A-Z_])/i;
const KLIPPER_STRIP_N_PREFIX_RE = /^N[^A-Z_*]*\s*/i;
const CHECKSUM_SUFFIX_RE = /\*\d+\s*$/;
const COMMAND_START_RE = /^[A-Za-z_/]/;
const VALID_COMMAND_LETTER_START_RE = /^[A-Za-z_]/;
const VALID_KLIPPER_MACRO_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]+$/;
const SCIENTIFIC_NOTATION_RE = /[0-9.][eE][+-]?\d/;
const HEX_FLOAT_PARAM_RE = /[A-Z]\s*[+-]?0[xX][0-9a-fA-F.]/i;
const MACRO_HEX_FLOAT_RE = /^[+-]?0[xX][0-9a-fA-F.]/;
const MAX_SAFE_CHAMBER_TEMP_C = 70;
const MAX_PARK_MOVES_AFTER_COOLDOWN = 6;
const DUPLICATE_DISALLOWED_MOVE_AXES = new Set(["X", "Y", "Z", "I", "J", "R"]);
const DUPLICATE_DISALLOWED_G92_AXES = new Set(["X", "Y", "Z"]);

class BoundsTracker {
  minX: number | null = null;
  maxX: number | null = null;
  minY: number | null = null;
  maxY: number | null = null;
  minZ: number | null = null;
  maxZ: number | null = null;

  record(axis: "X" | "Y" | "Z", value: number): void {
    if (axis === "X") {
      this.minX = this.minX === null ? value : Math.min(this.minX, value);
      this.maxX = this.maxX === null ? value : Math.max(this.maxX, value);
    } else if (axis === "Y") {
      this.minY = this.minY === null ? value : Math.min(this.minY, value);
      this.maxY = this.maxY === null ? value : Math.max(this.maxY, value);
    } else {
      this.minZ = this.minZ === null ? value : Math.min(this.minZ, value);
      this.maxZ = this.maxZ === null ? value : Math.max(this.maxZ, value);
    }
  }

  hasXY(): boolean {
    return (
      this.minX !== null &&
      this.maxX !== null &&
      this.minY !== null &&
      this.maxY !== null
    );
  }

  toGcodeBounds() {
    return {
      minX: this.minX,
      maxX: this.maxX,
      minY: this.minY,
      maxY: this.maxY,
      minZ: this.minZ,
      maxZ: this.maxZ,
    };
  }
}

export class MetadataAccumulator {
  private slicer: SlicerType = "unknown";
  private printerModel: string | null = null;
  private filamentType: string | null = null;
  private filamentGrams: number | null = null;
  private estimatedTimeSec: number | null = null;
  private declaredBedX: number | null = null;
  private declaredBedY: number | null = null;
  private declaredBedZ: number | null = null;
  private maxNozzleTemp: number | null = null;
  private maxBedTemp: number | null = null;

  private readonly machineBounds = new BoundsTracker();
  private readonly extrusionBounds = new BoundsTracker();
  private readonly layerExtrusionBounds = new BoundsTracker();

  private positioningMode: "absolute" | "relative" = "absolute";
  private extrusionMode: "absolute" | "relative" = "absolute";
  private explicitExtrusionMode = false;
  private inPrintLayers = false;
  private posX: number | null = null;
  private posY: number | null = null;
  private posZ: number | null = null;
  private posE: number | null = null;
  private offsetX = 0;
  private offsetY = 0;
  private offsetZ = 0;

  private commandLines = 0;
  private movementCommands = 0;
  private totalLines = 0;
  private hasEndCommand = false;
  private nonExtrudingMovesSinceEnd = 0;
  private readonly dangerousCommands = new Set<string>();
  private readonly isAlternate: boolean;
  private altAccumulator: MetadataAccumulator | null = null;

  constructor(isAlternate = false) {
    this.isAlternate = isAlternate;
  }

  feedLine(rawLine: string): void {
    this.totalLines += 1;
    const commentIndex = rawLine.indexOf(";");
    const rawBeforeComment =
      commentIndex >= 0 ? rawLine.slice(0, commentIndex) : rawLine;
    if (CONTROL_CHARS_RE.test(rawBeforeComment)) {
      this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    if (trimmed.startsWith(";")) {
      this.parseComment(trimmed);
      return;
    }

    const rawCommandPart = rawBeforeComment.trim();
    if (commentIndex >= 0) {
      this.parseComment(rawLine.slice(commentIndex).trim());
    }

    if (rawCommandPart.length === 0 || rawCommandPart === "%") {
      return;
    }

    if (!rawCommandPart.includes("(") && !rawCommandPart.includes(")")) {
      const existingAlt = this.altAccumulator;
      this.parseCommand(rawCommandPart);
      if (existingAlt) {
        existingAlt.parseCommand(rawCommandPart);
      }
      return;
    }

    // Reject unbalanced parentheses (Klipper & stock Marlin without PAREN_COMMENTS
    // keep executing parameters after an unclosed `(`).
    if (hasUnbalancedParens(rawCommandPart)) {
      this.addDangerousCommand("UNBALANCED_PAREN");
    }

    const stripped = stripParenComments(rawCommandPart).trim();
    const compact = stripParenCommentsCompact(rawCommandPart).trim();
    if (
      normalizeWhitespace(compact) !== normalizeWhitespace(stripped) &&
      !isSafeParenInTextArg(rawCommandPart)
    ) {
      // Marlin PAREN_COMMENTS deletes `(...)` without inserting spaces, so mid-token
      // comments (e.g. `M10(x)9 S450`, `M109 S4(x)50`, `M109 S4(x)e2`) glue tokens.
      this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
    }

    // Lazily fork full kinematic state before evaluating the first parenthesized command so
    // BOTH Marlin PAREN_COMMENTS (stripped) AND Klipper/stock-Marlin (flattened) paths track
    // G90/G91/G92/G28/arcs/temps/macros with complete parity.
    if (!this.isAlternate && this.altAccumulator === null) {
      this.altAccumulator = this.cloneKinematicState();
    }

    const flattened = rawCommandPart.replace(/[()]/g, " ").trim();

    if (stripped.length > 0) {
      this.parseCommand(stripped);
    }
    if (this.altAccumulator) {
      if (flattened.length > 0) {
        this.altAccumulator.parseCommand(flattened);
      }
      if (
        stripped.length > 0 &&
        stripped !== flattened &&
        stripAndValidateLineNumber(stripped).rest.startsWith("/")
      ) {
        this.altAccumulator.parseCommand(stripped);
      }
    }
  }

  private addDangerousCommand(command: string): void {
    if (this.dangerousCommands.size < 20) {
      this.dangerousCommands.add(command);
    }
  }

  private cloneKinematicState(): MetadataAccumulator {
    const clone = new MetadataAccumulator(true);
    clone.positioningMode = this.positioningMode;
    clone.extrusionMode = this.extrusionMode;
    clone.explicitExtrusionMode = this.explicitExtrusionMode;
    clone.posX = this.posX;
    clone.posY = this.posY;
    clone.posZ = this.posZ;
    clone.posE = this.posE;
    clone.offsetX = this.offsetX;
    clone.offsetY = this.offsetY;
    clone.offsetZ = this.offsetZ;
    return clone;
  }

  getDangerousCommands(): string[] {
    if (!this.altAccumulator) {
      return Array.from(this.dangerousCommands);
    }
    const merged = new Set(this.dangerousCommands);
    for (const cmd of this.altAccumulator.dangerousCommands) {
      if (merged.size < 20) {
        merged.add(cmd);
      }
    }
    return Array.from(merged);
  }

  build(thumbnail: GcodeThumbnail | null): GcodeMetadata {
    const printBounds = this.layerExtrusionBounds.hasXY()
      ? this.layerExtrusionBounds.toGcodeBounds()
      : this.extrusionBounds.toGcodeBounds();

    const baseBounds = this.machineBounds.toGcodeBounds();
    const alt = this.altAccumulator;
    const altBounds = alt ? alt.machineBounds.toGcodeBounds() : null;

    const mergedBounds = altBounds
      ? {
          minX: mergeMin(baseBounds.minX, altBounds.minX),
          maxX: mergeMax(baseBounds.maxX, altBounds.maxX),
          minY: mergeMin(baseBounds.minY, altBounds.minY),
          maxY: mergeMax(baseBounds.maxY, altBounds.maxY),
          minZ: mergeMin(baseBounds.minZ, altBounds.minZ),
          maxZ: mergeMax(baseBounds.maxZ, altBounds.maxZ),
        }
      : baseBounds;

    const mergedMaxNozzle = alt
      ? mergeMax(this.maxNozzleTemp, alt.maxNozzleTemp)
      : this.maxNozzleTemp;
    const mergedMaxBed = alt
      ? mergeMax(this.maxBedTemp, alt.maxBedTemp)
      : this.maxBedTemp;

    return {
      slicer: this.slicer,
      printerModel: this.printerModel,
      filamentType: this.filamentType,
      filamentGrams: this.filamentGrams,
      estimatedTimeSec: this.estimatedTimeSec,
      declaredBedX: this.declaredBedX,
      declaredBedY: this.declaredBedY,
      declaredBedZ: this.declaredBedZ,
      maxNozzleTemp: mergedMaxNozzle,
      maxBedTemp: mergedMaxBed,
      bounds: mergedBounds,
      printBounds,
      commandLines: this.commandLines,
      movementCommands: this.movementCommands,
      totalLines: this.totalLines,
      hasEndCommand: this.hasEndCommand,
      thumbnail,
    };
  }

  private markEndIfAfterMovement(): void {
    if (this.movementCommands > 0) {
      this.hasEndCommand = true;
      this.nonExtrudingMovesSinceEnd = 0;
    }
  }

  private parseComment(comment: string): void {
    if (END_COMMENT_RE.test(comment)) {
      this.markEndIfAfterMovement();
    }
    if (END_SECTION_COMMENT_RE.test(comment)) {
      this.inPrintLayers = false;
    } else if (LAYER_START_COMMENT_RE.test(comment)) {
      this.inPrintLayers = true;
    }

    if (this.slicer === "unknown") {
      if (/OrcaSlicer/i.test(comment)) {
        this.slicer = "orcaslicer";
      } else if (/PrusaSlicer/i.test(comment)) {
        this.slicer = "prusaslicer";
      } else if (/Creality[_\s]Print|CXEngine/i.test(comment)) {
        this.slicer = "creality-print";
      } else if (/Cura_SteamEngine/i.test(comment)) {
        this.slicer = "cura";
      }
    }

    const body = comment.slice(1).trim();

    const eqIndex = body.indexOf("=");
    if (eqIndex > 0) {
      const key = body.slice(0, eqIndex).trim().toLowerCase();
      const val = body.slice(eqIndex + 1).trim();
      this.handleKeyValue(key, val);
      return;
    }

    const colonIndex = body.indexOf(":");
    if (colonIndex > 0) {
      const key = body.slice(0, colonIndex).trim().toLowerCase();
      const val = body.slice(colonIndex + 1).trim();
      this.handleKeyValue(key, val);
    }
  }

  private handleKeyValue(key: string, value: string): void {
    if (value.length === 0) {
      return;
    }

    switch (key) {
      case "printer_model":
      case "machine_model":
      case "machine name":
        this.printerModel = stripQuotes(value);
        break;
      case "filament_type":
      case "material type":
        this.filamentType = stripQuotes(value).split(/[;,]/)[0]?.trim() || null;
        break;
      case "filament used [g]":
      case "total filament used [g]": {
        const grams = parsePositiveNumber(value);
        if (grams !== null) {
          this.filamentGrams = grams;
        }
        break;
      }
      case "estimated printing time (normal mode)":
      case "estimated printing time": {
        const seconds = parseDurationString(value);
        if (seconds !== null) {
          this.estimatedTimeSec = seconds;
        }
        break;
      }
      case "time": {
        const seconds = parsePositiveNumber(value);
        if (seconds !== null) {
          this.estimatedTimeSec = Math.round(seconds);
        }
        break;
      }
      case "bed_shape":
      case "printable_area":
        this.parseBedShape(value);
        break;
      case "machine width": {
        const width = parsePositiveNumber(value);
        if (width !== null) {
          this.declaredBedX = width;
        }
        break;
      }
      case "machine depth": {
        const depth = parsePositiveNumber(value);
        if (depth !== null) {
          this.declaredBedY = depth;
        }
        break;
      }
      case "machine height":
      case "max_print_height":
      case "printable_height": {
        const height = parsePositiveNumber(value);
        if (height !== null) {
          this.declaredBedZ = height;
        }
        break;
      }
      default:
        break;
    }
  }

  private parseBedShape(value: string): void {
    const points = value.split(",");
    let maxX = 0;
    let maxY = 0;
    for (const point of points) {
      const [rawX, rawY] = point.trim().split("x");
      const x = Number.parseFloat(rawX ?? "");
      const y = Number.parseFloat(rawY ?? "");
      if (Number.isFinite(x) && Number.isFinite(y)) {
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX > 0) this.declaredBedX = maxX;
    if (maxY > 0) this.declaredBedY = maxY;
  }

  private parseCommand(rawCommandLine: string, allowBlockDelete = true): void {
    // Strip optional Marlin/Klipper line-number prefix (N12) and checksum suffix (*34).
    // Reject malformed Klipper-exploitable N prefixes (e.g. `N 1 M104 S500`, `N-1 ...`, `N ...`)
    // while still parsing the underlying command so all violations are reported.
    const { rest: stripped, malformedLineNumber } =
      stripAndValidateLineNumber(rawCommandLine);
    if (malformedLineNumber) {
      this.addDangerousCommand("MALFORMED_LINE_NUMBER");
    }

    if (stripped.length === 0) {
      return;
    }

    // Fail-closed command prefix grammar: after a valid `N<digits>` prefix, non-comment
    // lines MUST start with `[A-Za-z_]` or `/` (block-delete). Blocks Klipper `args_r`
    // leading-junk bypasses like `.M109 S500`, `#G1 X999`, and `1 M112`.
    if (!COMMAND_START_RE.test(stripped)) {
      this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
      return;
    }

    if (stripped.startsWith("/")) {
      if (!allowBlockDelete) {
        this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
        return;
      }
      const afterSlash = stripped.slice(1).trim();
      if (afterSlash.length === 0) {
        return;
      }
      if (!VALID_COMMAND_LETTER_START_RE.test(afterSlash)) {
        this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
        return;
      }
      // Dual-path block-delete: primary skips (block-delete ON), alternate validates &
      // executes (block-delete OFF) so `/M109 S500`, `/G1 X999`, `/M112`, `/G28`, `/G91`
      // cannot bypass thermal, bounds, dangerous-command, or kinematic checks.
      if (this.isAlternate) {
        this.parseCommand(afterSlash, false);
      } else if (this.altAccumulator === null) {
        this.altAccumulator = this.cloneKinematicState();
        this.altAccumulator.parseCommand(afterSlash, false);
      }
      return;
    }

    this.commandLines += 1;

    // 1. Standard G/M/T commands (works with or without spaces and leading zeros: "G01X100", "M0104S220")
    const parsedStd = parseStandardGcodeCommand(stripped);
    if (parsedStd !== null) {
      const { cmd, baseCmd, rawArgs, hasDecimalSubcode, isOpcodeOutOfRange } =
        parsedStd;

      if (isOpcodeOutOfRange) {
        this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
        return;
      }

      if (
        DANGEROUS_STANDARD_COMMANDS.has(cmd) ||
        DANGEROUS_STANDARD_COMMANDS.has(baseCmd)
      ) {
        this.addDangerousCommand(baseCmd);
        return;
      }

      const hasInvalidSuffix =
        rawArgs.length > 0 && !/^(?:\s|[A-Za-z])/.test(rawArgs);
      const hasGluedNonParamSuffix =
        (baseCmd === "G90" ||
          baseCmd === "G91" ||
          baseCmd === "M82" ||
          baseCmd === "M83") &&
        rawArgs.length > 0 &&
        !/^\s/.test(rawArgs);
      const hasInvalidG28Suffix =
        baseCmd === "G28" &&
        rawArgs.length > 0 &&
        !/^(?:\s|[XYZxyz](?:$|\s|[XYZxyz]))/.test(rawArgs);
      const isMalformedCommandSyntax =
        hasDecimalSubcode ||
        hasInvalidSuffix ||
        hasGluedNonParamSuffix ||
        hasInvalidG28Suffix;

      if (isMalformedCommandSyntax) {
        this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
      }

      const numericArgsToCheck = extractNumericArgsForFormatCheck(
        baseCmd,
        rawArgs,
      );
      if (hasMalformedGcodeNumber(numericArgsToCheck)) {
        this.addDangerousCommand("MALFORMED_GCODE_NUMBER");
      }

      const params = parseGcodeParams(rawArgs);

      if (!isMalformedCommandSyntax && END_COMMAND_NAMES.has(baseCmd)) {
        this.markEndIfAfterMovement();
        this.inPrintLayers = false;
      }

      switch (baseCmd) {
        case "G90":
          if (isMalformedCommandSyntax) return;
          this.positioningMode = "absolute";
          if (!this.explicitExtrusionMode) {
            this.extrusionMode = "absolute";
          }
          return;
        case "G91":
          if (isMalformedCommandSyntax) return;
          this.positioningMode = "relative";
          if (!this.explicitExtrusionMode) {
            this.extrusionMode = "relative";
          }
          return;
        case "M82":
          if (isMalformedCommandSyntax) return;
          this.extrusionMode = "absolute";
          this.explicitExtrusionMode = true;
          return;
        case "M83":
          if (isMalformedCommandSyntax) return;
          this.extrusionMode = "relative";
          this.explicitExtrusionMode = true;
          return;
        case "G28":
          if (isMalformedCommandSyntax) return;
          this.handleHome(rawArgs);
          return;
        case "G92":
          if (isMalformedCommandSyntax) return;
          this.handleSetPosition(rawArgs, params);
          return;
        case "G0":
        case "G1":
          this.handleMove(rawArgs, params, null);
          return;
        case "G2":
          this.handleMove(rawArgs, params, "cw");
          return;
        case "G3":
          this.handleMove(rawArgs, params, "ccw");
          return;
        case "M104":
        case "M109":
          this.handleTempParams(params, "nozzle", !isMalformedCommandSyntax);
          return;
        case "M140":
        case "M190":
          this.handleTempParams(params, "bed", !isMalformedCommandSyntax);
          return;
        case "M141":
        case "M191":
          this.handleChamberTempCommand(baseCmd, params);
          return;
        default:
          return;
      }
    }

    // 2. Klipper / extended named macros using POSIX shlex tokenization (matches Klipper klippy/gcode.py).
    // Klipper's extended_r stops macro parameter matching at `#` or `*` and splits command names on `*`,
    // while some forks preserve `#` inside quotes; evaluate BOTH the `#`/`*`-truncated prefix AND the full line.
    const klipperTruncated = stripped.split(/[#*]/, 1)[0]!.trim();
    if (klipperTruncated.length > 0) {
      this.processKlipperMacroLine(klipperTruncated);
    }
    if (klipperTruncated !== stripped) {
      this.processKlipperMacroLine(stripped);
    }
  }

  private processKlipperMacroLine(line: string): void {
    const shlex = tokenizePosixShlex(line);
    if (shlex.malformed) {
      this.addDangerousCommand("MALFORMED_MACRO_QUOTING");
    }
    const tokens = shlex.tokens;
    const rawFirstToken = line.split(/\s+/, 1)[0] ?? "";
    const rawMacroName = (tokens[0] ?? "").toUpperCase();
    // Klipper args_r splits command names on `*`, so `RESTART*abc` executes `RESTART`.
    const macroName = rawMacroName.split("*", 1)[0] ?? "";
    const macroArgs = tokens.slice(1);

    if (DANGEROUS_MACRO_COMMANDS.has(macroName)) {
      this.addDangerousCommand(macroName);
      return;
    }

    // Fail-closed extended command grammar (matches Klipper extended_r `[A-Za-z_][A-Za-z0-9_]+`).
    // Blocks Marlin strtoul sign/punctuation command bypasses like `M+104`, `G+1`, `G-0`, `M.109`, `M +104`.
    if (
      !VALID_KLIPPER_MACRO_NAME_RE.test(rawFirstToken) ||
      !VALID_KLIPPER_MACRO_NAME_RE.test(rawMacroName)
    ) {
      this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
      return;
    }

    if (END_COMMAND_NAMES.has(macroName)) {
      this.markEndIfAfterMovement();
      this.inPrintLayers = false;
    }

    switch (macroName) {
      case "START_PRINT":
      case "PRINT_START":
      case "CX_PRINT_START":
        this.handleStartPrintMacro(macroArgs);
        return;
      case "SET_HEATER_TEMPERATURE":
        this.handleSetHeaterTemperature(macroArgs);
        return;
      case "TEMPERATURE_WAIT":
        this.handleTemperatureWait(macroArgs);
        return;
      default:
        return;
    }
  }

  private handleHome(rest: string): void {
    const flags = parseG28Flags(rest);
    // Marlin `G28 O` skips homing axes that are already homed (preserving offsets and position).
    // Refuse to zero logical coordinates/offsets when `O` is present so bounds cannot be reset mid-print.
    if (flags.skipIfTrusted) {
      return;
    }

    if (!flags.hasExplicitAxis || flags.hasX) {
      this.posX = 0;
      this.offsetX = 0;
    }
    if (!flags.hasExplicitAxis || flags.hasY) {
      this.posY = 0;
      this.offsetY = 0;
    }
    if (!flags.hasExplicitAxis || flags.hasZ) {
      this.posZ = 0;
      this.offsetZ = 0;
    }
  }

  private handleSetPosition(rawArgs: string, params: ParsedGcodeParam[]): void {
    // Reject bare `G92` (zero arguments) because Marlin 2.x (G92.cpp) treats it as a no-op
    // while Klipper resets XYZE — a firmware parser differential that can shift physical bounds.
    // Real slicers always emit explicit `G92 E0`. Still apply Klipper-side offset shift for bounds tracking.
    if (params.length === 0 && rawArgs.trim().length === 0) {
      this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
      this.offsetX = (this.posX ?? 0) + this.offsetX;
      this.posX = 0;
      this.offsetY = (this.posY ?? 0) + this.offsetY;
      this.posY = 0;
      this.offsetZ = (this.posZ ?? 0) + this.offsetZ;
      this.posZ = 0;
      this.posE = 0;
      return;
    }

    if (hasMalformedOrDuplicateAxisParams(rawArgs, DUPLICATE_DISALLOWED_G92_AXES)) {
      this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
    }

    for (const param of params) {
      if (param.letter === "X") {
        const physical = (this.posX ?? 0) + this.offsetX;
        this.offsetX = physical - param.value;
        this.posX = param.value;
      } else if (param.letter === "Y") {
        const physical = (this.posY ?? 0) + this.offsetY;
        this.offsetY = physical - param.value;
        this.posY = param.value;
      } else if (param.letter === "Z") {
        const physical = (this.posZ ?? 0) + this.offsetZ;
        this.offsetZ = physical - param.value;
        this.posZ = param.value;
      } else if (param.letter === "E") {
        this.posE = param.value;
      }
    }
  }

  private handleMove(
    rawArgs: string,
    params: ParsedGcodeParam[],
    arcDir: "cw" | "ccw" | null,
  ): void {
    this.movementCommands += 1;

    // Reject duplicate or malformed axis/arc parameters (X/Y/Z/I/J/R, e.g. `X100 X-100`, `X X-100`, `X.`, `X--1`)
    // because Marlin FASTER_GCODE_PARSER and strtof diverge between first-wins, last-wins, and implicit 0 (R07).
    if (
      hasMalformedOrDuplicateAxisParams(rawArgs, DUPLICATE_DISALLOWED_MOVE_AXES)
    ) {
      this.addDangerousCommand("MALFORMED_GCODE_COMMAND");
    }

    const hadPosX = this.posX !== null;
    const hadPosY = this.posY !== null;
    const hadPosZ = this.posZ !== null;
    const startPhysX = (this.posX ?? 0) + this.offsetX;
    const startPhysY = (this.posY ?? 0) + this.offsetY;
    const startPhysZ = (this.posZ ?? 0) + this.offsetZ;

    let extrudeParam: number | null = null;
    let movedX = false;
    let movedY = false;
    let movedZ = false;
    let arcI: number | null = null;
    let arcJ: number | null = null;
    let arcR: number | null = null;

    const startLogicalX = this.posX ?? 0;
    const startLogicalY = this.posY ?? 0;
    const startLogicalZ = this.posZ ?? 0;
    let nextLogicalX: number | null = null;
    let nextLogicalY: number | null = null;
    let nextLogicalZ: number | null = null;

    // Still record bounds across every candidate parameter for defense-in-depth reporting.
    for (const param of params) {
      if (param.letter === "E") {
        extrudeParam = param.value;
      } else if (param.letter === "I") {
        arcI = param.value;
      } else if (param.letter === "J") {
        arcJ = param.value;
      } else if (param.letter === "R") {
        arcR = param.value;
      } else if (param.letter === "X") {
        movedX = true;
        const cand =
          this.positioningMode === "absolute"
            ? param.value
            : startLogicalX + param.value;
        nextLogicalX = cand;
        this.recordAxisBound("X", cand + this.offsetX);
      } else if (param.letter === "Y") {
        movedY = true;
        const cand =
          this.positioningMode === "absolute"
            ? param.value
            : startLogicalY + param.value;
        nextLogicalY = cand;
        this.recordAxisBound("Y", cand + this.offsetY);
      } else if (param.letter === "Z") {
        movedZ = true;
        const cand =
          this.positioningMode === "absolute"
            ? param.value
            : startLogicalZ + param.value;
        nextLogicalZ = cand;
        this.recordAxisBound("Z", cand + this.offsetZ);
      }
    }

    if (nextLogicalX !== null) this.posX = nextLogicalX;
    if (nextLogicalY !== null) this.posY = nextLogicalY;
    if (nextLogicalZ !== null) this.posZ = nextLogicalZ;

    let deltaE = 0;
    if (extrudeParam !== null) {
      if (this.extrusionMode === "relative") {
        deltaE = extrudeParam;
        this.posE = (this.posE ?? 0) + extrudeParam;
      } else {
        deltaE = extrudeParam - (this.posE ?? 0);
        this.posE = extrudeParam;
      }
    }

    const endPhysX = (this.posX ?? 0) + this.offsetX;
    const endPhysY = (this.posY ?? 0) + this.offsetY;
    const endPhysZ = (this.posZ ?? 0) + this.offsetZ;

    const changedXY =
      (movedX && (!hadPosX || Math.abs(endPhysX - startPhysX) > 1e-6)) ||
      (movedY && (!hadPosY || Math.abs(endPhysY - startPhysY) > 1e-6)) ||
      arcDir !== null;
    const changedZ = movedZ && (!hadPosZ || Math.abs(endPhysZ - startPhysZ) > 1e-6);
    const isExtrudingMove = deltaE > 1e-6 && (changedXY || changedZ);

    if (isExtrudingMove) {
      if (hadPosX) {
        this.recordPrintBound("X", startPhysX);
      }
      if (this.posX !== null) {
        this.recordPrintBound("X", endPhysX);
      }
      if (hadPosY) {
        this.recordPrintBound("Y", startPhysY);
      }
      if (this.posY !== null) {
        this.recordPrintBound("Y", endPhysY);
      }
      if (hadPosZ && changedZ) {
        this.recordPrintBound("Z", startPhysZ);
      }
      if (this.posZ !== null) {
        this.recordPrintBound("Z", endPhysZ);
      }
    }

    if (arcDir !== null) {
      if (arcI !== null || arcJ !== null) {
        this.recordArcExtrema(
          startPhysX,
          startPhysY,
          endPhysX,
          endPhysY,
          arcI ?? 0,
          arcJ ?? 0,
          arcDir,
          isExtrudingMove,
        );
      } else if (arcR !== null && arcR !== 0) {
        const centerOffset = resolveArcCenterFromRadius(
          startPhysX,
          startPhysY,
          endPhysX,
          endPhysY,
          arcR,
          arcDir,
        );
        if (centerOffset !== null) {
          this.recordArcExtrema(
            startPhysX,
            startPhysY,
            endPhysX,
            endPhysY,
            centerOffset.i,
            centerOffset.j,
            arcDir,
            isExtrudingMove,
          );
        }
      }
    }

    // If real extrusion resumes (or many moves happen) after an earlier cooldown,
    // reset hasEndCommand so mid-file cooldowns cannot mask a truncated print.
    if (this.hasEndCommand) {
      if (deltaE > 1e-6) {
        this.hasEndCommand = false;
        this.nonExtrudingMovesSinceEnd = 0;
      } else {
        this.nonExtrudingMovesSinceEnd += 1;
        if (this.nonExtrudingMovesSinceEnd > MAX_PARK_MOVES_AFTER_COOLDOWN) {
          this.hasEndCommand = false;
        }
      }
    }
  }

  private recordArcExtrema(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    i: number,
    j: number,
    dir: "cw" | "ccw",
    isExtruding: boolean,
  ): void {
    const cx = startX + i;
    const cy = startY + j;
    const radius = Math.hypot(i, j);
    if (radius <= 0) {
      return;
    }

    const startAngle = normalizeAngle(Math.atan2(startY - cy, startX - cx));
    const endAngle = normalizeAngle(Math.atan2(endY - cy, endX - cx));
    const isFullCircle =
      Math.abs(startX - endX) < 1e-6 && Math.abs(startY - endY) < 1e-6;

    const cardinals: Array<{ angle: number; x: number; y: number }> = [
      { angle: 0, x: cx + radius, y: cy },
      { angle: Math.PI / 2, x: cx, y: cy + radius },
      { angle: Math.PI, x: cx - radius, y: cy },
      { angle: (3 * Math.PI) / 2, x: cx, y: cy - radius },
    ];

    for (const point of cardinals) {
      if (isFullCircle || angleOnArc(point.angle, startAngle, endAngle, dir)) {
        this.recordAxisBound("X", point.x);
        this.recordAxisBound("Y", point.y);
        if (isExtruding) {
          this.recordPrintBound("X", point.x);
          this.recordPrintBound("Y", point.y);
        }
      }
    }
  }

  private recordAxisBound(axis: "X" | "Y" | "Z", physicalValue: number): void {
    this.machineBounds.record(axis, physicalValue);
  }

  private recordPrintBound(axis: "X" | "Y" | "Z", physicalValue: number): void {
    this.extrusionBounds.record(axis, physicalValue);
    if (this.inPrintLayers) {
      this.layerExtrusionBounds.record(axis, physicalValue);
    }
  }

  private handleTempParams(
    params: ParsedGcodeParam[],
    target: "nozzle" | "bed",
    allowEndMark = true,
  ): void {
    let sawZero = false;
    let sawPositive = false;

    for (const param of params) {
      // Check S, R, and Marlin AUTOTEMP B (maximum hotend temp target) on M104/M109.
      const isTempParam =
        param.letter === "S" ||
        param.letter === "R" ||
        (target === "nozzle" && param.letter === "B");
      if (!isTempParam) {
        continue;
      }
      if (param.value < 0) {
        continue;
      }
      if (param.value === 0) {
        sawZero = true;
        continue;
      }
      sawPositive = true;
      this.recordTemp(target, param.value);
    }

    if (allowEndMark && sawZero && !sawPositive) {
      this.markEndIfAfterMovement();
    }
  }

  private handleChamberTempCommand(
    cmd: string,
    params: ParsedGcodeParam[],
  ): void {
    for (const param of params) {
      if (param.letter !== "S" && param.letter !== "R") {
        continue;
      }
      if (cmd === "M141") {
        if (param.value < 0 || param.value > MAX_SAFE_CHAMBER_TEMP_C) {
          this.addDangerousCommand(cmd);
          return;
        }
      } else if (param.value !== 0) {
        this.addDangerousCommand(cmd);
        return;
      }
    }
  }

  private handleStartPrintMacro(args: string[]): void {
    const kv = parseMacroKeyValues(args);
    for (const [key, rawVal] of kv) {
      const isNozzleKey =
        key === "EXTRUDER_TEMP" ||
        key === "EXTRUDER_TEMPERATURE" ||
        key === "HOTEND_TEMP" ||
        key === "HOTEND" ||
        key === "NOZZLE_TEMP" ||
        key === "NOZZLE" ||
        key === "EXTRUDER";
      const isBedKey =
        key === "BED_TEMP" || key === "BED_TEMPERATURE" || key === "BED";
      if (!isNozzleKey && !isBedKey) {
        continue;
      }
      if (hasMalformedMacroNumber(rawVal)) {
        this.addDangerousCommand("MALFORMED_GCODE_NUMBER");
      }
      const temp = Number.parseFloat(rawVal);
      if (!Number.isFinite(temp) || temp <= 0) continue;

      if (isNozzleKey) {
        this.recordTemp("nozzle", temp);
      } else {
        this.recordTemp("bed", temp);
      }
    }
  }

  private handleSetHeaterTemperature(args: string[]): void {
    const kv = parseMacroKeyValues(args);
    const heaters: string[] = [];
    const targets: string[] = [];
    for (const [key, val] of kv) {
      if (key === "HEATER") {
        heaters.push(val.toLowerCase());
      } else if (key === "TARGET") {
        targets.push(val);
      }
    }
    if (targets.length === 0) return;

    for (const targetRaw of targets) {
      if (hasMalformedMacroNumber(targetRaw)) {
        this.addDangerousCommand("MALFORMED_GCODE_NUMBER");
      }
      const temp = Number.parseFloat(targetRaw);
      if (!Number.isFinite(temp)) {
        this.addDangerousCommand("SET_HEATER_TEMPERATURE");
        continue;
      }
      if (temp < 0) continue;

      if (temp === 0) {
        this.markEndIfAfterMovement();
        continue;
      }

      if (heaters.length === 0) {
        this.addDangerousCommand("SET_HEATER_TEMPERATURE");
        continue;
      }

      for (const heater of heaters) {
        if (heater.includes("bed")) {
          this.recordTemp("bed", temp);
        } else if (heater.includes("extruder") || heater.includes("hotend")) {
          this.recordTemp("nozzle", temp);
        } else {
          // Fail-closed for unguarded/chamber/generic heaters energized above 0 C.
          this.addDangerousCommand("SET_HEATER_TEMPERATURE");
        }
      }
    }
  }

  private handleTemperatureWait(args: string[]): void {
    const kv = parseMacroKeyValues(args);
    const targets = new Set<"nozzle" | "bed">();
    const temps: number[] = [];

    for (const [key, raw] of kv) {
      if (key === "SENSOR") {
        const sensor = raw.toLowerCase();
        if (sensor.includes("bed")) {
          targets.add("bed");
        } else if (sensor.includes("extruder") || sensor.includes("hotend")) {
          targets.add("nozzle");
        }
      } else if (key === "MINIMUM" || key === "MAXIMUM") {
        if (hasMalformedMacroNumber(raw)) {
          this.addDangerousCommand("MALFORMED_GCODE_NUMBER");
        }
        const temp = Number.parseFloat(raw);
        if (Number.isFinite(temp) && temp > 0) {
          temps.push(temp);
        }
      }
    }

    for (const target of targets) {
      for (const temp of temps) {
        this.recordTemp(target, temp);
      }
    }
  }

  private recordTemp(target: "nozzle" | "bed", temp: number): void {
    if (target === "nozzle") {
      this.maxNozzleTemp =
        this.maxNozzleTemp === null ? temp : Math.max(this.maxNozzleTemp, temp);
    } else {
      this.maxBedTemp =
        this.maxBedTemp === null ? temp : Math.max(this.maxBedTemp, temp);
    }
  }
}

function hasUnbalancedParens(line: string): boolean {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

function stripParenComments(line: string): string {
  if (!line.includes("(")) {
    return line;
  }
  let result = "";
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "(") {
      if (depth === 0) {
        result += " ";
      }
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (depth === 0) {
      result += ch;
    }
  }
  return result;
}

function stripParenCommentsCompact(line: string): string {
  if (!line.includes("(")) {
    return line;
  }
  let result = "";
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (depth === 0) {
      result += ch;
    }
  }
  return result;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Allows balanced parentheses inside free-text filename/object arguments of
 * `M117`, `M486 A<name>`, and Klipper `EXCLUDE_OBJECT_(DEFINE|START|END)`
 * (e.g. `Suporte_(1).stl`) while keeping strict mid-token paren blocking for
 * every other command and for all command names / numeric parameters.
 */
function isSafeParenInTextArg(rawCommandPart: string): boolean {
  const { rest, malformedLineNumber } =
    stripAndValidateLineNumber(rawCommandPart);
  if (malformedLineNumber || rest.length === 0) {
    return false;
  }
  if (/^M0*117\s/i.test(rest)) {
    return true;
  }
  if (/^EXCLUDE_OBJECT_(?:DEFINE|START|END)\s/i.test(rest)) {
    return true;
  }
  if (/^M0*486\s/i.test(rest)) {
    const rawArgs = rest.replace(/^M0*486/i, "");
    const aIdx = rawArgs.search(/(?:^|\s)A/i);
    if (aIdx < 0) {
      return false;
    }
    const beforeName = rawArgs.slice(0, aIdx);
    return !beforeName.includes("(") && !beforeName.includes(")");
  }
  return false;
}

function extractNumericArgsForFormatCheck(
  baseCmd: string,
  rawArgs: string,
): string {
  if (baseCmd === "M117") {
    // M117 displays free-text LCD messages (may contain arbitrary filenames like `v2e1`).
    return "";
  }
  if (baseCmd === "M486") {
    // M486 A<name> carries a free-text object name after `A`; still check any args before `A`.
    const aIdx = rawArgs.search(/(?:^|\s)A/i);
    return aIdx >= 0 ? rawArgs.slice(0, aIdx) : rawArgs;
  }
  return rawArgs;
}

function hasMalformedGcodeNumber(args: string): boolean {
  return SCIENTIFIC_NOTATION_RE.test(args) || HEX_FLOAT_PARAM_RE.test(args);
}

function hasMalformedMacroNumber(rawVal: string): boolean {
  const trimmed = rawVal.trim();
  return (
    SCIENTIFIC_NOTATION_RE.test(trimmed) || MACRO_HEX_FLOAT_RE.test(trimmed)
  );
}

function mergeMin(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function mergeMax(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function stripAndValidateLineNumber(rawCommandLine: string): {
  rest: string;
  malformedLineNumber: boolean;
} {
  let cur = rawCommandLine.replace(CHECKSUM_SUFFIX_RE, "").trim();
  let malformedLineNumber = false;
  let count = 0;

  while (count < 4 && KLIPPER_ANY_N_PREFIX_RE.test(cur)) {
    const isValid = count === 0 && VALID_LINE_NUMBER_PREFIX_RE.test(cur);
    if (!isValid) {
      malformedLineNumber = true;
    }
    const next = cur
      .replace(
        isValid ? VALID_STRIP_N_PREFIX_RE : KLIPPER_STRIP_N_PREFIX_RE,
        "",
      )
      .trim();
    if (next === cur) {
      break;
    }
    cur = next;
    count += 1;
  }

  return { rest: cur, malformedLineNumber };
}

/**
 * POSIX shlex-compatible tokenizer matching Klipper `klippy/gcode.py:_get_extended_params`
 * (`shlex.shlex(..., posix=True)` with `whitespace_split = True`).
 */
function tokenizePosixShlex(input: string): {
  tokens: string[];
  malformed: boolean;
} {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;

    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          escaped = true;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      inToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (escaped) {
    current += "\\";
  }
  if (inToken) {
    tokens.push(current);
  }

  return { tokens, malformed: quote !== null };
}

function parseMacroKeyValues(args: string[]): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const arg of args) {
    const eq = arg.indexOf("=");
    if (eq <= 0) continue;
    const key = arg.slice(0, eq).trim().toUpperCase();
    const val = arg.slice(eq + 1).trim();
    entries.push([key, val]);
  }
  return entries;
}

function normalizeAngle(rad: number): number {
  const twoPi = 2 * Math.PI;
  const mod = rad % twoPi;
  return mod < 0 ? mod + twoPi : mod;
}

function angleOnArc(
  angle: number,
  start: number,
  end: number,
  dir: "cw" | "ccw",
): boolean {
  if (dir === "ccw") {
    return start <= end
      ? angle >= start && angle <= end
      : angle >= start || angle <= end;
  }
  // Clockwise: angle decreases from start down to end
  return start >= end
    ? angle <= start && angle >= end
    : angle <= start || angle >= end;
}

function resolveArcCenterFromRadius(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  radiusParam: number,
  dir: "cw" | "ccw",
): { i: number; j: number } | null {
  const dx = endX - startX;
  const dy = endY - startY;
  const chord = Math.hypot(dx, dy);
  const absR = Math.abs(radiusParam);
  if (chord < 1e-6 || absR < chord / 2 - 1e-6) {
    return null;
  }

  const h = Math.sqrt(Math.max(0, absR * absR - (chord / 2) * (chord / 2)));
  // Unit vector perpendicular to chord (left of start->end)
  const perpX = -dy / chord;
  const perpY = dx / chord;
  // Standard G-code R convention:
  // CCW + R>0 (or CW + R<0) puts center on the left of chord; otherwise on the right.
  const side = (dir === "ccw") === (radiusParam > 0) ? 1 : -1;
  return {
    i: dx / 2 + side * h * perpX,
    j: dy / 2 + side * h * perpY,
  };
}

function stripQuotes(value: string): string {
  return value.replace(/^["']|["']$/g, "").trim();
}

function parsePositiveNumber(value: string): number | null {
  const match = /([0-9]+(?:\.[0-9]+)?)/.exec(value);
  if (!match) return null;
  const num = Number.parseFloat(match[1] ?? "");
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function parseDurationString(value: string): number | null {
  let total = 0;
  let matched = false;
  const re = /(\d+)\s*([dhms])/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value)) !== null) {
    matched = true;
    const amount = Number.parseInt(match[1] ?? "0", 10);
    const unit = (match[2] ?? "").toLowerCase();
    if (unit === "d") total += amount * 86400;
    else if (unit === "h") total += amount * 3600;
    else if (unit === "m") total += amount * 60;
    else if (unit === "s") total += amount;
  }
  return matched ? total : null;
}
