import type { GcodeBounds, GcodeMetadata } from "@lapam/shared";

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "—";
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) {
    return `${rounded} s`;
  }
  const hours = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  if (hours === 0) {
    return `${mins} min`;
  }
  return mins === 0 ? `${hours} h` : `${hours} h ${String(mins).padStart(2, "0")} min`;
}

export function formatClock(isoOrDate: string | Date): string {
  const date = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatRelativeDateTime(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";

  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const clock = formatClock(date);
  if (sameDay) {
    return `hoje ${clock}`;
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) {
    return `ontem ${clock}`;
  }

  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${day}/${month} ${clock}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(".", ",")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
}

export function getInitials(displayName: string): string {
  const parts = displayName
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

export interface BedFootprint {
  hasXY: boolean;
  widthMm: number;
  depthMm: number;
  heightMm: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  fitsX: boolean;
  fitsY: boolean;
  fitsZ: boolean;
  fits: boolean;
  marginX: number;
  marginY: number;
  overflowX: number;
  overflowY: number;
}

export function hasXYBounds(bounds: GcodeBounds | null | undefined): bounds is GcodeBounds {
  return Boolean(
    bounds &&
      bounds.minX !== null &&
      bounds.maxX !== null &&
      bounds.minY !== null &&
      bounds.maxY !== null,
  );
}

/**
 * Returns the extruded part bounds when available (excluding travel/park moves),
 * falling back to full machine bounds if no extrusion bounds exist.
 */
export function selectPartBounds(
  metadata: Pick<GcodeMetadata, "bounds" | "printBounds">,
): GcodeBounds {
  return hasXYBounds(metadata.printBounds) ? metadata.printBounds : metadata.bounds;
}

export interface ResolvedBedPlan {
  bounds: GcodeBounds;
  mode: "part" | "machine_overflow";
}

/**
 * Resolves the bounds to draw on the bed occupancy map together with whether it
 * represents the extruded part or the full machine travel envelope (when a
 * non-extruding move such as prime line / END_GCODE park overflows the bed).
 */
export function resolveBedPlan(
  metadata: Pick<GcodeMetadata, "bounds" | "printBounds">,
  bedX: number,
  bedY: number,
  bedZ: number,
): ResolvedBedPlan {
  if (!hasXYBounds(metadata.printBounds)) {
    return { bounds: metadata.bounds, mode: "part" };
  }
  const machineFp = computeBedFootprint(metadata.bounds, bedX, bedY, bedZ);
  const partFp = computeBedFootprint(metadata.printBounds, bedX, bedY, bedZ);
  const partFitsXY = partFp.fitsX && partFp.fitsY;
  const machineFitsXY = machineFp.fitsX && machineFp.fitsY;
  if (partFitsXY && !machineFitsXY) {
    return { bounds: metadata.bounds, mode: "machine_overflow" };
  }
  return { bounds: metadata.printBounds, mode: "part" };
}

export function selectBedPlanBounds(
  metadata: Pick<GcodeMetadata, "bounds" | "printBounds">,
  bedX: number,
  bedY: number,
  bedZ: number,
): GcodeBounds {
  return resolveBedPlan(metadata, bedX, bedY, bedZ).bounds;
}

export function computeBedFootprint(
  bounds: GcodeBounds,
  bedX: number,
  bedY: number,
  bedZ: number,
): BedFootprint {
  const hasXY =
    bounds.minX !== null &&
    bounds.maxX !== null &&
    bounds.minY !== null &&
    bounds.maxY !== null;

  const minX = bounds.minX ?? 0;
  const maxX = bounds.maxX ?? 0;
  const minY = bounds.minY ?? 0;
  const maxY = bounds.maxY ?? 0;
  const maxZ = bounds.maxZ ?? 0;

  const widthMm = hasXY ? Math.max(0, Math.round(maxX - minX)) : 0;
  const depthMm = hasXY ? Math.max(0, Math.round(maxY - minY)) : 0;
  const heightMm = bounds.maxZ !== null ? Math.max(0, Math.round(maxZ)) : 0;

  const overflowX = hasXY ? Math.max(0, Math.round(Math.max(maxX - bedX, -minX))) : 0;
  const overflowY = hasXY ? Math.max(0, Math.round(Math.max(maxY - bedY, -minY))) : 0;
  const fitsX = !hasXY || (minX >= -2 && maxX <= bedX + 2);
  const fitsY = !hasXY || (minY >= -2 && maxY <= bedY + 2);
  const fitsZ =
    (bounds.minZ === null || bounds.minZ >= -1) &&
    (bounds.maxZ === null || maxZ <= bedZ + 1);

  const marginX = hasXY ? Math.max(0, Math.round(bedX - widthMm)) : bedX;
  const marginY = hasXY ? Math.max(0, Math.round(bedY - depthMm)) : bedY;

  return {
    hasXY,
    widthMm,
    depthMm,
    heightMm,
    minX,
    maxX,
    minY,
    maxY,
    fitsX,
    fitsY,
    fitsZ,
    fits: fitsX && fitsY && fitsZ,
    marginX,
    marginY,
    overflowX,
    overflowY,
  };
}
