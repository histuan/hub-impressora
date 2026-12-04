import type { GcodeMetadata, GcodeThumbnail, SlicerType } from "@lapam/shared";

const END_COMMENT_RE = /^;\s*(EXECUTABLE_BLOCK_END|End of Gcode)/i;
const END_COMMAND_NAMES = new Set([
  "M84",
  "M18",
  "TURN_OFF_HEATERS",
  "END_PRINT",
  "PRINT_END",
  "CX_PRINT_END",
]);
const LINE_NUMBER_PREFIX_RE = /^N\d+\s*/i;
const CHECKSUM_SUFFIX_RE = /\*\d+\s*$/;
const STANDARD_GCODE_RE = /^([GMT])(\d+(?:\.\d+)?)(.*)$/i;
const PARAM_RE = /([A-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/gi;
const MAX_PARK_MOVES_AFTER_COOLDOWN = 6;

interface ParsedParam {
  letter: string;
  value: number;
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

  private minX: number | null = null;
  private maxX: number | null = null;
  private minY: number | null = null;
  private maxY: number | null = null;
  private minZ: number | null = null;
  private maxZ: number | null = null;

  private positioningMode: "absolute" | "relative" = "absolute";
  private posX: number | null = null;
  private posY: number | null = null;
  private posZ: number | null = null;
  private offsetX = 0;
  private offsetY = 0;
  private offsetZ = 0;

  private commandLines = 0;
  private movementCommands = 0;
  private totalLines = 0;
  private hasEndCommand = false;
  private nonExtrudingMovesSinceEnd = 0;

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
    const commandPart = (commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed).trim();
    if (commentIndex >= 0) {
      this.parseComment(trimmed.slice(commentIndex).trim());
    }

    if (commandPart.length === 0) {
      return;
    }

    this.parseCommand(commandPart);
  }

  build(thumbnail: GcodeThumbnail | null): GcodeMetadata {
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
      bounds: {
        minX: this.minX,
        maxX: this.maxX,
        minY: this.minY,
        maxY: this.maxY,
        minZ: this.minZ,
        maxZ: this.maxZ,
      },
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
      const normalizedNum = Number.isFinite(Number(numPart))
        ? String(Number(numPart))
        : numPart;
      const cmd = `${letter}${normalizedNum}`;
      const params = parseGcodeParams(stdMatch[3] ?? "");

      if (END_COMMAND_NAMES.has(cmd)) {
        this.markEndIfAfterMovement();
      }

      switch (cmd) {
        case "G90":
          this.positioningMode = "absolute";
          return;
        case "G91":
          this.positioningMode = "relative";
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

    if (END_COMMAND_NAMES.has(macroName)) {
      this.markEndIfAfterMovement();
    }

    switch (macroName) {
      case "START_PRINT":
      case "PRINT_START":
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
    const hasAxisParam = params.some(
      (p) => p.letter === "X" || p.letter === "Y" || p.letter === "Z",
    );

    // G92 with no axis parameters resets all axes to 0 logically while preserving physical offsets.
    if (!hasAxisParam) {
      this.offsetX = (this.posX ?? 0) + this.offsetX;
      this.posX = 0;
      this.offsetY = (this.posY ?? 0) + this.offsetY;
      this.posY = 0;
      this.offsetZ = (this.posZ ?? 0) + this.offsetZ;
      this.posZ = 0;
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
      }
    }
  }

  private handleMove(params: ParsedParam[], arcDir: "cw" | "ccw" | null): void {
    this.movementCommands += 1;

    const startPhysX = (this.posX ?? 0) + this.offsetX;
    const startPhysY = (this.posY ?? 0) + this.offsetY;

    let hasExtrusion = false;
    let arcI: number | null = null;
    let arcJ: number | null = null;
    let arcR: number | null = null;

    for (const param of params) {
      if (param.letter === "E") {
        hasExtrusion = true;
      } else if (param.letter === "I") {
        arcI = param.value;
      } else if (param.letter === "J") {
        arcJ = param.value;
      } else if (param.letter === "R") {
        arcR = param.value;
      } else if (param.letter === "X") {
        const nextLogical =
          this.positioningMode === "absolute"
            ? param.value
            : (this.posX ?? 0) + param.value;
        this.posX = nextLogical;
        this.recordAxisBound("X", nextLogical + this.offsetX);
      } else if (param.letter === "Y") {
        const nextLogical =
          this.positioningMode === "absolute"
            ? param.value
            : (this.posY ?? 0) + param.value;
        this.posY = nextLogical;
        this.recordAxisBound("Y", nextLogical + this.offsetY);
      } else if (param.letter === "Z") {
        const nextLogical =
          this.positioningMode === "absolute"
            ? param.value
            : (this.posZ ?? 0) + param.value;
        this.posZ = nextLogical;
        this.recordAxisBound("Z", nextLogical + this.offsetZ);
      }
    }

    if (arcDir !== null) {
      const endPhysX = (this.posX ?? 0) + this.offsetX;
      const endPhysY = (this.posY ?? 0) + this.offsetY;
      if (arcI !== null || arcJ !== null) {
        this.recordArcExtrema(
          startPhysX,
          startPhysY,
          endPhysX,
          endPhysY,
          arcI ?? 0,
          arcJ ?? 0,
          arcDir,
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
          );
        }
      }
    }

    // If real extrusion resumes (or many moves happen) after an earlier cooldown,
    // reset hasEndCommand so mid-file cooldowns cannot mask a truncated print.
    if (this.hasEndCommand) {
      if (hasExtrusion) {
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
      }
    }
  }

  private recordAxisBound(axis: "X" | "Y" | "Z", physicalValue: number): void {
    if (axis === "X") {
      this.minX = this.minX === null ? physicalValue : Math.min(this.minX, physicalValue);
      this.maxX = this.maxX === null ? physicalValue : Math.max(this.maxX, physicalValue);
    } else if (axis === "Y") {
      this.minY = this.minY === null ? physicalValue : Math.min(this.minY, physicalValue);
      this.maxY = this.maxY === null ? physicalValue : Math.max(this.maxY, physicalValue);
    } else {
      this.minZ = this.minZ === null ? physicalValue : Math.min(this.minZ, physicalValue);
      this.maxZ = this.maxZ === null ? physicalValue : Math.max(this.maxZ, physicalValue);
    }
  }

  private handleTempParams(
    params: ParsedParam[],
    target: "nozzle" | "bed",
  ): void {
    for (const param of params) {
      if (param.letter !== "S" && param.letter !== "R") {
        continue;
      }
      if (param.value < 0) {
        continue;
      }
      if (param.value === 0) {
        this.markEndIfAfterMovement();
        return;
      }
      this.recordTemp(target, param.value);
    }
  }

  private handleStartPrintMacro(args: string[]): void {
    const kv = parseMacroKeyValues(args);
    for (const [key, rawVal] of kv) {
      const temp = Number.parseFloat(rawVal);
      if (!Number.isFinite(temp) || temp <= 0) continue;

      if (
        key === "EXTRUDER_TEMP" ||
        key === "HOTEND_TEMP" ||
        key === "NOZZLE_TEMP" ||
        key === "EXTRUDER"
      ) {
        this.recordTemp("nozzle", temp);
      } else if (key === "BED_TEMP" || key === "BED") {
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
