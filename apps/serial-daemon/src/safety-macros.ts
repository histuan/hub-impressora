import type { PrinterPhysicalLimits } from "@lapin/shared";

export type MotionLimits = Pick<PrinterPhysicalLimits, "bedX" | "bedY" | "bedZ">;

export interface SavedMotionState {
  absolutePositioning: boolean;
  relativeExtrusion: boolean;
  homedX: boolean;
  homedY: boolean;
  homedZ: boolean;
  lastX: number | null;
  lastY: number | null;
  lastZ: number | null;
  offsetX: number | null;
  offsetY: number | null;
  offsetZ: number | null;
  lastFeedrate: number | null;
  zLiftApplied: number;
  retractedE: number;
  parkedXY: boolean;
}

const DEFAULT_LIMITS: MotionLimits = {
  bedX: 220,
  bedY: 220,
  bedZ: 250,
};

// Marlin default PREVENT_COLD_EXTRUSION threshold is 170°C.
const MIN_EXTRUSION_TEMP_C = 170;

export const SAFE_CANCEL_HEATER_OFF_COMMANDS = [
  "M104 S0",
  "M140 S0",
  "M106 S0",
] as const;

function finiteOrZero(value: number | null | undefined): number {
  return value !== undefined && value !== null && Number.isFinite(value)
    ? value
    : 0;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function formatCoord(value: number): string {
  const rounded = Number(value.toFixed(3));
  return (rounded === 0 ? 0 : rounded).toString();
}

/**
 * Deterministic safe cancel & cooldown macro (AGENTS.md Rule 3 / docs/protocols/marlin-serial.md).
 * Heaters and fan are ALWAYS turned off first before any motion.
 * Park coordinates are clamped against the printer's physical bed limits so smaller printers never crash an axis.
 * When motion context is provided, Z-lift is clamped to remaining travel (accounting for any active pause lift)
 * and X/Y parking is skipped when axes are not yet homed (e.g. canceling during initial M190/M109 preheat).
 */
export function buildSafeCancelMacro(
  limits?: Partial<MotionLimits>,
  motion?: Partial<SavedMotionState>,
): string[] {
  const bedY =
    limits?.bedY !== undefined && Number.isFinite(limits.bedY) && limits.bedY > 0
      ? limits.bedY
      : DEFAULT_LIMITS.bedY;
  const bedZ =
    limits?.bedZ !== undefined && Number.isFinite(limits.bedZ) && limits.bedZ > 0
      ? limits.bedZ
      : DEFAULT_LIMITS.bedZ;

  const xOffsetUnknown = motion !== undefined && motion.offsetX === null;
  const yOffsetUnknown = motion !== undefined && motion.offsetY === null;
  const zOffsetUnknown = motion !== undefined && motion.offsetZ === null;
  const zPosUnknown = motion !== undefined && motion.lastZ === null;
  const offsetX = finiteOrZero(motion?.offsetX);
  const offsetY = finiteOrZero(motion?.offsetY);
  const offsetZ = finiteOrZero(motion?.offsetZ);

  const alreadyLifted =
    motion?.zLiftApplied !== undefined &&
    Number.isFinite(motion.zLiftApplied) &&
    motion.zLiftApplied > 0
      ? motion.zLiftApplied
      : 0;
  const hasKnownZ =
    !zOffsetUnknown &&
    motion?.lastZ !== undefined &&
    motion.lastZ !== null &&
    Number.isFinite(motion.lastZ);
  const physicalZ = hasKnownZ ? motion!.lastZ! + offsetZ : null;
  const remainingZ =
    physicalZ !== null
      ? Math.max(0, bedZ - (physicalZ + alreadyLifted))
      : Math.max(0, bedZ - alreadyLifted);

  // Never blind-lift Z when motion context shows Z is unhomed, position is unknown, or G92 Z offset is unknown
  // (prevents crashing gantry into top frame on cancel during preheat or after ambiguous G28 O / G92).
  const canLiftZ =
    motion === undefined
      ? true
      : !zOffsetUnknown && !zPosUnknown && Boolean(motion.homedZ || hasKnownZ);
  const liftZ = canLiftZ ? clampNumber(10, 0, Math.floor(remainingZ)) : 0;
  // Present bed forward safely: 200 mm on 220+ mm beds, or bedY - 10 mm on smaller beds.
  const physicalParkY = clampNumber(
    bedY >= 210 ? 200 : Math.max(0, Math.floor(bedY - 10)),
    0,
    Math.floor(bedY),
  );
  const logicalParkX = 0 - offsetX;
  const logicalParkY = physicalParkY - offsetY;
  // Only park X/Y when axes are homed and their G92 offsets are known (or when called standalone without motion context).
  const canParkXY =
    motion === undefined
      ? true
      : !xOffsetUnknown && !yOffsetUnknown && Boolean(motion.homedX && motion.homedY);

  const commands: string[] = [...SAFE_CANCEL_HEATER_OFF_COMMANDS];
  if (liftZ > 0) {
    commands.push("G91");
    commands.push(`G1 Z${formatCoord(liftZ)} F600`);
  }
  if (canParkXY) {
    commands.push("G90");
    commands.push(
      `G1 X${formatCoord(logicalParkX)} Y${formatCoord(logicalParkY)} F3000`,
    );
  }
  // If canceling from a pause that disabled stepper timeout via M84 S0, restore standard 120s timeout
  // before powering off steppers with bare M84.
  if (motion?.parkedXY || alreadyLifted > 0) {
    commands.push("M84 S120");
  }
  commands.push("M84");
  return commands;
}

/**
 * Deterministic safe pause macro:
 * - Only retracts filament (explicit `M83`) when hotend is above cold-extrusion threshold.
 * - Clamps Z lift against `bedZ - lastZ` so the gantry never hits top stop and drifts on resume.
 * - Only parks X0 Y0 when axes have been homed (prevents crashing an unhomed axis).
 */
export function buildSafePauseMacro(
  limits?: Partial<MotionLimits>,
  motion?: Partial<SavedMotionState>,
  nozzleCurrent = 200,
): {
  commands: string[];
  zLiftApplied: number;
  retractedE: number;
  parkedXY: boolean;
} {
  const bedZ =
    limits?.bedZ !== undefined && Number.isFinite(limits.bedZ) && limits.bedZ > 0
      ? limits.bedZ
      : DEFAULT_LIMITS.bedZ;

  const zOffsetUnknown = motion !== undefined && motion.offsetZ === null;
  const zPosUnknown = motion !== undefined && motion.lastZ === null;
  const offsetX = finiteOrZero(motion?.offsetX);
  const offsetY = finiteOrZero(motion?.offsetY);
  const offsetZ = finiteOrZero(motion?.offsetZ);

  const hasKnownZ =
    !zOffsetUnknown &&
    motion?.lastZ !== undefined &&
    motion.lastZ !== null &&
    Number.isFinite(motion.lastZ);
  const physicalZ = hasKnownZ ? motion!.lastZ! + offsetZ : null;
  const remainingZ = physicalZ !== null ? Math.max(0, bedZ - physicalZ) : bedZ;
  const canLiftZ =
    motion === undefined
      ? true
      : !zOffsetUnknown && !zPosUnknown && Boolean(motion.homedZ || hasKnownZ);
  const liftZ = canLiftZ ? clampNumber(10, 0, Math.floor(remainingZ)) : 0;

  const canRetract = Number.isFinite(nozzleCurrent) && nozzleCurrent >= MIN_EXTRUSION_TEMP_C;
  const retractedE = canRetract ? 2 : 0;
  const xPositionUnknown =
    motion !== undefined && (motion.lastX === null || motion.offsetX === null);
  const yPositionUnknown =
    motion !== undefined && (motion.lastY === null || motion.offsetY === null);
  // Allow X/Y park only if axes are homed AND both position and G92 offset are known (so resume can safely return)
  const parkedXY =
    motion === undefined
      ? true
      : Boolean(
          motion.homedX &&
            motion.homedY &&
            !xPositionUnknown &&
            !yPositionUnknown,
        );

  const commands: string[] = [];

  if (retractedE > 0) {
    commands.push("M83");
    commands.push(`G1 E-${formatCoord(retractedE)} F1800`);
  }

  if (liftZ > 0) {
    commands.push("G91");
    commands.push(`G1 Z${formatCoord(liftZ)} F600`);
  }

  if (parkedXY) {
    const logicalParkX = 0 - offsetX;
    const logicalParkY = 0 - offsetY;
    commands.push("G90");
    commands.push(
      `G1 X${formatCoord(logicalParkX)} Y${formatCoord(logicalParkY)} F3000`,
    );
  }

  // Keep steppers energized during pauses > 2 min (Ender-3 V2 stock DEFAULT_STEPPER_DEACTIVE_TIME = 120s)
  // whenever we have a homed/lifted position to preserve.
  if (parkedXY || liftZ > 0) {
    commands.push("M84 S0");
  }

  return { commands, zLiftApplied: liftZ, retractedE, parkedXY };
}

/**
 * Deterministic safe resume macro:
 * - Returns toolhead to last known X/Y (if parked), lowers Z using absolute Z when known
 *   (immune to physical endstop clamping drift), primes retracted filament with explicit `M83`,
 *   and restores `G90`/`G91`, `M82`/`M83`, and `F`.
 */
export function buildSafeResumeMacro(
  saved: SavedMotionState,
  limits?: Partial<MotionLimits>,
  thermal?: {
    currentNozzleTemp?: number;
    currentNozzleTarget?: number;
    targetNozzleTemp?: number;
    currentBedTemp?: number;
    currentBedTarget?: number;
    targetBedTemp?: number;
  },
): string[] {
  const bedX =
    limits?.bedX !== undefined && Number.isFinite(limits.bedX) && limits.bedX > 0
      ? limits.bedX
      : DEFAULT_LIMITS.bedX;
  const bedY =
    limits?.bedY !== undefined && Number.isFinite(limits.bedY) && limits.bedY > 0
      ? limits.bedY
      : DEFAULT_LIMITS.bedY;
  const bedZ =
    limits?.bedZ !== undefined && Number.isFinite(limits.bedZ) && limits.bedZ > 0
      ? limits.bedZ
      : DEFAULT_LIMITS.bedZ;

  const commands: string[] = [];

  // If Marlin HOTEND_IDLE_TIMEOUT cooled or zeroed the bed during a long pause,
  // restore bed temperature BEFORE reheating the nozzle (prevents filament oozing and part detachment).
  const savedBedTarget = thermal?.targetBedTemp;
  if (
    savedBedTarget !== undefined &&
    Number.isFinite(savedBedTarget) &&
    savedBedTarget > 0
  ) {
    const bedTempTooLow =
      thermal?.currentBedTemp !== undefined &&
      Number.isFinite(thermal.currentBedTemp) &&
      thermal.currentBedTemp < savedBedTarget - 5;
    const bedTargetDropped =
      thermal?.currentBedTarget !== undefined &&
      Number.isFinite(thermal.currentBedTarget) &&
      thermal.currentBedTarget < savedBedTarget;
    if (bedTempTooLow || bedTargetDropped) {
      commands.push(`M190 S${Math.round(savedBedTarget)}`);
    }
  }

  // If Marlin HOTEND_IDLE_TIMEOUT dropped the target or cooled the nozzle during a long pause,
  // reheat BEFORE lowering Z/priming to prevent cold-extrusion skips or nozzle collisions.
  const savedTarget = thermal?.targetNozzleTemp;
  if (
    savedTarget !== undefined &&
    Number.isFinite(savedTarget) &&
    savedTarget >= MIN_EXTRUSION_TEMP_C
  ) {
    const tempTooLow =
      thermal?.currentNozzleTemp !== undefined &&
      Number.isFinite(thermal.currentNozzleTemp) &&
      (thermal.currentNozzleTemp < MIN_EXTRUSION_TEMP_C ||
        thermal.currentNozzleTemp < savedTarget - 5);
    const targetDropped =
      thermal?.currentNozzleTarget !== undefined &&
      Number.isFinite(thermal.currentNozzleTarget) &&
      thermal.currentNozzleTarget < savedTarget;
    if (tempTooLow || targetDropped) {
      commands.push(`M109 S${Math.round(savedTarget)}`);
    }
  }

  const hasKnownOffsetX =
    saved.offsetX !== null && Number.isFinite(saved.offsetX);
  const hasKnownOffsetY =
    saved.offsetY !== null && Number.isFinite(saved.offsetY);
  const hasKnownOffsetZ =
    saved.offsetZ !== null && Number.isFinite(saved.offsetZ);
  const offsetX = hasKnownOffsetX ? saved.offsetX! : 0;
  const offsetY = hasKnownOffsetY ? saved.offsetY! : 0;
  const offsetZ = hasKnownOffsetZ ? saved.offsetZ! : 0;

  if (
    saved.parkedXY &&
    saved.lastX !== null &&
    saved.lastY !== null &&
    hasKnownOffsetX &&
    hasKnownOffsetY
  ) {
    const physX = clampNumber(saved.lastX + offsetX, 0, bedX);
    const physY = clampNumber(saved.lastY + offsetY, 0, bedY);
    const logicalX = physX - offsetX;
    const logicalY = physY - offsetY;
    commands.push("G90");
    commands.push(
      `G1 X${formatCoord(logicalX)} Y${formatCoord(logicalY)} F3000`,
    );
  }

  if (saved.zLiftApplied > 0) {
    if (saved.lastZ !== null && Number.isFinite(saved.lastZ) && hasKnownOffsetZ) {
      const physZ = clampNumber(saved.lastZ + offsetZ, 0, bedZ);
      const logicalZ = physZ - offsetZ;
      commands.push("G90");
      commands.push(`G1 Z${formatCoord(logicalZ)} F600`);
    } else {
      commands.push("G91");
      commands.push(`G1 Z-${formatCoord(saved.zLiftApplied)} F600`);
    }
  }

  if (saved.retractedE > 0) {
    commands.push("M83");
    commands.push(`G1 E${formatCoord(saved.retractedE)} F1800`);
  }

  commands.push(saved.absolutePositioning ? "G90" : "G91");
  commands.push(saved.relativeExtrusion ? "M83" : "M82");

  if (saved.lastFeedrate !== null && saved.lastFeedrate > 0) {
    commands.push(`G1 F${formatCoord(saved.lastFeedrate)}`);
  }

  // Restore standard Marlin 120s stepper inactivity timeout after resuming from a held pause.
  if (saved.parkedXY || saved.zLiftApplied > 0) {
    commands.push("M84 S120");
  }

  return commands;
}
