import type { GcodeMetadata, GcodeThumbnail, SlicerType } from "@lapin/shared";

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
  "G20", // Inch mode (scales all coordinates 25.4x)
  "M110", // Line-number reset (can desync Marlin serial protocol)
  "M112", // Emergency halt
  "M118", // Raw serial echo (can spoof ok/temps/errors on Marlin serial link)
  "M155", // Temperature auto-report override (can blind telemetry)
  "M211", // Software endstops disable
  "M206", // Persistent home offset shift
  "M303", // PID autotune (arbitrary thermal override)
  "M428", // Set home offset to current position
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
]);
const LINE_NUMBER_PREFIX_RE = /^N\d+\s*/i;
const CHECKSUM_SUFFIX_RE = /\*\d+\s*$/;
const STANDARD_GCODE_RE = /^([GMT])\s*(\d+(?:\.\d+)?)(.*)$/i;
const PARAM_RE = /([A-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/gi;
const MAX_PARK_MOVES_AFTER_COOLDOWN = 6;

interface ParsedParam {
  letter: string;
  value: number;
}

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

  feedLine(rawLine: string): void {
    this.totalLines += 1;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }

    if (trimmed.startsWith(";")) {
      this.parseComment(trimmed);
      return;
    }

    const commentIndex = trimmed.indexOf(";");
    const rawCommandPart = (
      commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed
    ).trim();
    if (commentIndex >= 0) {
      this.parseComment(trimmed.slice(commentIndex).trim());
    }

    if (!rawCommandPart.includes("(") && !rawCommandPart.includes(")")) {
      if (rawCommandPart.length > 0) {
        this.parseCommand(rawCommandPart);
      }
      return;
    }

    // Reject unbalanced parentheses (Klipper & stock Marlin without PAREN_COMMENTS
    // keep executing parameters after an unclosed `(`).
    if (hasUnbalancedParens(rawCommandPart)) {
      if (this.dangerousCommands.size < 20) {
        this.dangerousCommands.add("UNBALANCED_PAREN");
      }
    }

    // Evaluate both Marlin PAREN_COMMENTS interpretation (stripped) AND Klipper/stock
    // interpretation (parentheses treated as whitespace) so neither firmware can be bypassed.
    const stripped = stripParenComments(rawCommandPart).trim();
    const flattened = rawCommandPart.replace(/[()]/g, " ").trim();

    if (stripped.length > 0) {
      this.parseCommand(stripped);
    }
    if (flattened.length > 0 && flattened !== stripped) {
      this.inspectAlternateInterpretation(flattened);
    }
  }

  private inspectAlternateInterpretation(commandLine: string): void {
    const stripped = commandLine
      .replace(CHECKSUM_SUFFIX_RE, "")
      .replace(LINE_NUMBER_PREFIX_RE, "")
      .trim();
    if (stripped.length === 0) return;

    const stdMatch = STANDARD_GCODE_RE.exec(stripped);
    if (stdMatch !== null) {
      const letter = (stdMatch[1] ?? "").toUpperCase();
      const numPart = stdMatch[2] ?? "";
      const parsedNum = Number(numPart);
      const normalizedNum = Number.isFinite(parsedNum)
        ? String(parsedNum)
        : numPart;
      const cmd = `${letter}${normalizedNum}`;
      const intPart = (numPart.split(".")[0] ?? numPart).replace(/^0+(?=\d)/, "");
      const baseCmd = `${letter}${intPart}`;
      const params = parseGcodeParams(stdMatch[3] ?? "");

      if (
        DANGEROUS_STANDARD_COMMANDS.has(cmd) ||
        DANGEROUS_STANDARD_COMMANDS.has(baseCmd)
      ) {
        if (this.dangerousCommands.size < 20) {
          this.dangerousCommands.add(baseCmd);
        }
        return;
      }
      if (baseCmd === "M104" || baseCmd === "M109") {
        this.handleTempParams(params, "nozzle");
      } else if (baseCmd === "M140" || baseCmd === "M190") {
        this.handleTempParams(params, "bed");
      } else if (
        baseCmd === "G0" ||
        baseCmd === "G1" ||
        baseCmd === "G2" ||
        baseCmd === "G3"
      ) {
        for (const param of params) {
          if (param.letter === "X") {
            const nextLogical =
              this.positioningMode === "absolute"
                ? param.value
                : (this.posX ?? 0) + param.value;
            this.recordAxisBound("X", nextLogical + this.offsetX);
          } else if (param.letter === "Y") {
            const nextLogical =
              this.positioningMode === "absolute"
                ? param.value
                : (this.posY ?? 0) + param.value;
            this.recordAxisBound("Y", nextLogical + this.offsetY);
          } else if (param.letter === "Z") {
            const nextLogical =
              this.positioningMode === "absolute"
                ? param.value
                : (this.posZ ?? 0) + param.value;
            this.recordAxisBound("Z", nextLogical + this.offsetZ);
          }
        }
      }
      return;
    }

    const tokens = stripped.split(/\s+/);
    const macroName = (tokens[0] ?? "").toUpperCase();
    const macroArgs = tokens.slice(1);
    if (DANGEROUS_MACRO_COMMANDS.has(macroName)) {
      if (this.dangerousCommands.size < 20) {
        this.dangerousCommands.add(macroName);
      }
      return;
    }
    if (
      macroName === "START_PRINT" ||
      macroName === "PRINT_START" ||
      macroName === "CX_PRINT_START"
    ) {
      this.handleStartPrintMacro(macroArgs);
    } else if (macroName === "SET_HEATER_TEMPERATURE") {
      this.handleSetHeaterTemperature(macroArgs);
    } else if (macroName === "TEMPERATURE_WAIT") {
      this.handleTemperatureWait(macroArgs);
    }
  }

  getDangerousCommands(): string[] {
    return Array.from(this.dangerousCommands);
  }

  build(thumbnail: GcodeThumbnail | null): GcodeMetadata {
    const printBounds = this.layerExtrusionBounds.hasXY()
      ? this.layerExtrusionBounds.toGcodeBounds()
      : this.extrusionBounds.toGcodeBounds();

    return {
      slicer: this.slicer,
      printerModel: this.printerModel,
      filamentType: this.filamentType,
      filamentGrams: this.filamentGrams,
      estimatedTimeSec: this.estimatedTimeSec,
      declaredBedX: this.declaredBedX,
      declaredBedY: this.declaredBedY,
      declaredBedZ: this.declaredBedZ,
      maxNozzleTemp: this.maxNozzleTemp,
      maxBedTemp: this.maxBedTemp,
      bounds: this.machineBounds.toGcodeBounds(),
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

  private parseCommand(rawCommandLine: string): void {
    // Strip optional Marlin line-number prefix (N12) and checksum suffix (*34)
    const stripped = rawCommandLine
      .replace(CHECKSUM_SUFFIX_RE, "")
      .replace(LINE_NUMBER_PREFIX_RE, "")
      .trim();

    if (stripped.length === 0) {
      return;
    }

    this.commandLines += 1;

    // 1. Standard G/M/T commands (works with or without spaces and leading zeros: "G01X100", "M0104S220")
    const stdMatch = STANDARD_GCODE_RE.exec(stripped);
    if (stdMatch !== null) {
      const letter = (stdMatch[1] ?? "").toUpperCase();
      const numPart = stdMatch[2] ?? "";
      const parsedNum = Number(numPart);
      const normalizedNum = Number.isFinite(parsedNum)
        ? String(parsedNum)
        : numPart;
      const cmd = `${letter}${normalizedNum}`;
      const intPart = (numPart.split(".")[0] ?? numPart).replace(/^0+(?=\d)/, "");
      const baseCmd = `${letter}${intPart}`;
      const params = parseGcodeParams(stdMatch[3] ?? "");

      if (
        DANGEROUS_STANDARD_COMMANDS.has(cmd) ||
        DANGEROUS_STANDARD_COMMANDS.has(baseCmd)
      ) {
        if (this.dangerousCommands.size < 20) {
          this.dangerousCommands.add(baseCmd);
        }
        return;
      }

      if (END_COMMAND_NAMES.has(baseCmd)) {
        this.markEndIfAfterMovement();
        this.inPrintLayers = false;
      }

      switch (baseCmd) {
        case "G90":
          this.positioningMode = "absolute";
          if (!this.explicitExtrusionMode) {
            this.extrusionMode = "absolute";
          }
          return;
        case "G91":
          this.positioningMode = "relative";
          if (!this.explicitExtrusionMode) {
            this.extrusionMode = "relative";
          }
          return;
        case "M82":
          this.extrusionMode = "absolute";
          this.explicitExtrusionMode = true;
          return;
        case "M83":
          this.extrusionMode = "relative";
          this.explicitExtrusionMode = true;
          return;
        case "G28":
          this.handleHome(stdMatch[3] ?? "");
          return;
        case "G92":
          this.handleSetPosition(params);
          return;
        case "G0":
        case "G1":
          this.handleMove(params, null);
          return;
        case "G2":
          this.handleMove(params, "cw");
          return;
        case "G3":
          this.handleMove(params, "ccw");
          return;
        case "M104":
        case "M109":
          this.handleTempParams(params, "nozzle");
          return;
        case "M140":
        case "M190":
          this.handleTempParams(params, "bed");
          return;
        default:
          return;
      }
    }

    // 2. Klipper / extended named macros (e.g. START_PRINT, SET_HEATER_TEMPERATURE)
    const tokens = stripped.split(/\s+/);
    const macroName = (tokens[0] ?? "").toUpperCase();
    const macroArgs = tokens.slice(1);

    if (DANGEROUS_MACRO_COMMANDS.has(macroName)) {
      if (this.dangerousCommands.size < 20) {
        this.dangerousCommands.add(macroName);
      }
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
    const upper = rest.toUpperCase();
    const hasX = upper.includes("X");
    const hasY = upper.includes("Y");
    const hasZ = upper.includes("Z");
    const hasExplicitAxis = hasX || hasY || hasZ;

    if (!hasExplicitAxis || hasX) {
      this.posX = 0;
      this.offsetX = 0;
    }
    if (!hasExplicitAxis || hasY) {
      this.posY = 0;
      this.offsetY = 0;
    }
    if (!hasExplicitAxis || hasZ) {
      this.posZ = 0;
      this.offsetZ = 0;
    }
  }

  private handleSetPosition(params: ParsedParam[]): void {
    // Only bare `G92` (zero parameters) resets X/Y/Z logically.
    // `G92 E0` (emitted constantly by all real slicers) must NOT alter X/Y/Z offsets.
    if (params.length === 0) {
      this.offsetX = (this.posX ?? 0) + this.offsetX;
      this.posX = 0;
      this.offsetY = (this.posY ?? 0) + this.offsetY;
      this.posY = 0;
      this.offsetZ = (this.posZ ?? 0) + this.offsetZ;
      this.posZ = 0;
      this.posE = 0;
      return;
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

  private handleMove(params: ParsedParam[], arcDir: "cw" | "ccw" | null): void {
    this.movementCommands += 1;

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
        const nextLogical =
          this.positioningMode === "absolute"
            ? param.value
            : (this.posX ?? 0) + param.value;
        this.posX = nextLogical;
        this.recordAxisBound("X", nextLogical + this.offsetX);
      } else if (param.letter === "Y") {
        movedY = true;
        const nextLogical =
          this.positioningMode === "absolute"
            ? param.value
            : (this.posY ?? 0) + param.value;
        this.posY = nextLogical;
        this.recordAxisBound("Y", nextLogical + this.offsetY);
      } else if (param.letter === "Z") {
        movedZ = true;
        const nextLogical =
          this.positioningMode === "absolute"
            ? param.value
            : (this.posZ ?? 0) + param.value;
        this.posZ = nextLogical;
        this.recordAxisBound("Z", nextLogical + this.offsetZ);
      }
    }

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
    params: ParsedParam[],
    target: "nozzle" | "bed",
  ): void {
    let sawZero = false;
    let sawPositive = false;

    for (const param of params) {
      if (param.letter !== "S" && param.letter !== "R") {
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

    if (sawZero && !sawPositive) {
      this.markEndIfAfterMovement();
    }
  }

  private handleStartPrintMacro(args: string[]): void {
    const kv = parseMacroKeyValues(args);
    for (const [key, rawVal] of kv) {
      const temp = Number.parseFloat(rawVal);
      if (!Number.isFinite(temp) || temp <= 0) continue;

      if (
        key === "EXTRUDER_TEMP" ||
        key === "EXTRUDER_TEMPERATURE" ||
        key === "HOTEND_TEMP" ||
        key === "HOTEND" ||
        key === "NOZZLE_TEMP" ||
        key === "NOZZLE" ||
        key === "EXTRUDER"
      ) {
        this.recordTemp("nozzle", temp);
      } else if (
        key === "BED_TEMP" ||
        key === "BED_TEMPERATURE" ||
        key === "BED"
      ) {
        this.recordTemp("bed", temp);
      }
    }
  }

  private handleSetHeaterTemperature(args: string[]): void {
    const kv = parseMacroKeyValues(args);
    const heater = (kv.get("HEATER") ?? "").toLowerCase();
    const targetRaw = kv.get("TARGET");
    if (targetRaw === undefined) return;

    const temp = Number.parseFloat(targetRaw);
    if (!Number.isFinite(temp) || temp < 0) return;

    if (temp === 0) {
      this.markEndIfAfterMovement();
      return;
    }

    if (heater.includes("bed")) {
      this.recordTemp("bed", temp);
    } else if (heater.includes("extruder") || heater.includes("hotend")) {
      this.recordTemp("nozzle", temp);
    }
  }

  private handleTemperatureWait(args: string[]): void {
    const kv = parseMacroKeyValues(args);
    const sensor = (kv.get("SENSOR") ?? "").toLowerCase();
    const target: "nozzle" | "bed" | null = sensor.includes("bed")
      ? "bed"
      : sensor.includes("extruder") || sensor.includes("hotend")
        ? "nozzle"
        : null;
    if (target === null) return;

    for (const key of ["MINIMUM", "MAXIMUM"]) {
      const raw = kv.get(key);
      if (raw === undefined) continue;
      const temp = Number.parseFloat(raw);
      if (Number.isFinite(temp) && temp > 0) {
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

function parseGcodeParams(rest: string): ParsedParam[] {
  const params: ParsedParam[] = [];
  PARAM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PARAM_RE.exec(rest)) !== null) {
    const letter = (match[1] ?? "").toUpperCase();
    const value = Number.parseFloat(match[2] ?? "");
    if (Number.isFinite(value)) {
      params.push({ letter, value });
    }
  }
  return params;
}

function parseMacroKeyValues(args: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const arg of args) {
    const eq = arg.indexOf("=");
    if (eq <= 0) continue;
    const key = arg.slice(0, eq).toUpperCase();
    const val = stripQuotes(arg.slice(eq + 1));
    map.set(key, val);
  }
  return map;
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
