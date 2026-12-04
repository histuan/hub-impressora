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

  private commandLines = 0;
  private movementCommands = 0;
  private totalLines = 0;
  private hasEndCommand = false;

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

  private parseComment(comment: string): void {
    if (END_COMMENT_RE.test(comment)) {
      this.hasEndCommand = true;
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

    // Key = Value comments (OrcaSlicer / PrusaSlicer)
    const eqIndex = body.indexOf("=");
    if (eqIndex > 0) {
      const key = body.slice(0, eqIndex).trim().toLowerCase();
      const val = body.slice(eqIndex + 1).trim();
      this.handleKeyValue(key, val);
      return;
    }

    // Key:Value comments (Creality Print / Cura)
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

  private parseCommand(commandLine: string): void {
    this.commandLines += 1;
    const tokens = commandLine.split(/\s+/);
    const first = tokens[0]?.toUpperCase();
    if (!first) {
      return;
    }

    if (END_COMMAND_NAMES.has(first)) {
      this.hasEndCommand = true;
    }

    switch (first) {
      case "G90":
        this.positioningMode = "absolute";
        return;
      case "G91":
        this.positioningMode = "relative";
        return;
      case "G28":
        this.handleHome(tokens.slice(1));
        return;
      case "G92":
        this.handleSetPosition(tokens.slice(1));
        return;
      case "G0":
      case "G1":
      case "G2":
      case "G3":
        this.handleMove(tokens.slice(1));
        return;
      case "M104":
      case "M109":
        this.handleTempCommand(tokens.slice(1), "nozzle");
        return;
      case "M140":
      case "M190":
        this.handleTempCommand(tokens.slice(1), "bed");
        return;
      case "START_PRINT":
      case "PRINT_START":
        this.handleStartPrintMacro(tokens.slice(1));
        return;
      default:
        return;
    }
  }

  private handleHome(args: string[]): void {
    const upperArgs = args.map((arg) => arg.toUpperCase());
    const hasExplicitAxis = upperArgs.some(
      (arg) => arg.startsWith("X") || arg.startsWith("Y") || arg.startsWith("Z"),
    );

    if (!hasExplicitAxis || upperArgs.some((arg) => arg.startsWith("X"))) {
      this.posX = 0;
    }
    if (!hasExplicitAxis || upperArgs.some((arg) => arg.startsWith("Y"))) {
      this.posY = 0;
    }
    if (!hasExplicitAxis || upperArgs.some((arg) => arg.startsWith("Z"))) {
      this.posZ = 0;
    }
  }

  private handleSetPosition(args: string[]): void {
    for (const arg of args) {
      const axis = arg[0]?.toUpperCase();
      const num = Number.parseFloat(arg.slice(1));
      if (!Number.isFinite(num)) continue;
      if (axis === "X") this.posX = num;
      if (axis === "Y") this.posY = num;
      if (axis === "Z") this.posZ = num;
    }
  }

  private handleMove(args: string[]): void {
    this.movementCommands += 1;

    for (const arg of args) {
      const axis = arg[0]?.toUpperCase();
      if (axis !== "X" && axis !== "Y" && axis !== "Z") {
        continue;
      }
      const num = Number.parseFloat(arg.slice(1));
      if (!Number.isFinite(num)) {
        continue;
      }

      if (axis === "X") {
        const next = this.positioningMode === "absolute" ? num : (this.posX ?? 0) + num;
        this.posX = next;
        this.minX = this.minX === null ? next : Math.min(this.minX, next);
        this.maxX = this.maxX === null ? next : Math.max(this.maxX, next);
      } else if (axis === "Y") {
        const next = this.positioningMode === "absolute" ? num : (this.posY ?? 0) + num;
        this.posY = next;
        this.minY = this.minY === null ? next : Math.min(this.minY, next);
        this.maxY = this.maxY === null ? next : Math.max(this.maxY, next);
      } else {
        const next = this.positioningMode === "absolute" ? num : (this.posZ ?? 0) + num;
        this.posZ = next;
        this.minZ = this.minZ === null ? next : Math.min(this.minZ, next);
        this.maxZ = this.maxZ === null ? next : Math.max(this.maxZ, next);
      }
    }
  }

  private handleTempCommand(args: string[], target: "nozzle" | "bed"): void {
    for (const arg of args) {
      const prefix = arg[0]?.toUpperCase();
      if (prefix !== "S" && prefix !== "R") {
        continue;
      }
      const temp = Number.parseFloat(arg.slice(1));
      if (!Number.isFinite(temp) || temp < 0) {
        continue;
      }
      if (temp === 0) {
        this.hasEndCommand = true;
        return;
      }
      this.recordTemp(target, temp);
    }
  }

  private handleStartPrintMacro(args: string[]): void {
    for (const arg of args) {
      const eq = arg.indexOf("=");
      if (eq <= 0) continue;
      const key = arg.slice(0, eq).toUpperCase();
      const temp = Number.parseFloat(arg.slice(eq + 1));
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
