import type { BedState, ErrorCode } from "@lapin/shared";

export interface BedStateSnapshot {
  bedState: BedState;
  bedConfirmedBy: string | null;
  bedConfirmedAt: string | null;
}

export type BedCheckResult =
  | { ok: true }
  | { ok: false; code: Extract<ErrorCode, "BED_NOT_CONFIRMED" | "BED_CONFIRMATION_EXPIRED"> };

const MAX_CLOCK_ROLLBACK_MS = 60_000;

export function evaluateBedForPrint(
  snapshot: BedStateSnapshot,
  nowMs: number,
  confirmTtlHours: number,
): BedCheckResult {
  if (snapshot.bedState !== "clear_confirmed" || !snapshot.bedConfirmedAt) {
    return { ok: false, code: "BED_NOT_CONFIRMED" };
  }

  const confirmedAtMs = Date.parse(snapshot.bedConfirmedAt);
  if (!Number.isFinite(confirmedAtMs)) {
    return { ok: false, code: "BED_NOT_CONFIRMED" };
  }

  const maxAgeMs = confirmTtlHours * 3600 * 1000;
  if (
    nowMs - confirmedAtMs > maxAgeMs ||
    confirmedAtMs - nowMs > MAX_CLOCK_ROLLBACK_MS
  ) {
    return { ok: false, code: "BED_CONFIRMATION_EXPIRED" };
  }

  return { ok: true };
}

export function computeBedConfirmExpiresAt(
  snapshot: BedStateSnapshot,
  confirmTtlHours: number,
): string | null {
  if (
    snapshot.bedState !== "clear_confirmed" ||
    !snapshot.bedConfirmedAt ||
    !Number.isFinite(confirmTtlHours) ||
    confirmTtlHours <= 0
  ) {
    return null;
  }

  const confirmedAtMs = Date.parse(snapshot.bedConfirmedAt);
  if (!Number.isFinite(confirmedAtMs)) {
    return null;
  }

  return new Date(confirmedAtMs + confirmTtlHours * 3600 * 1000).toISOString();
}

export function transitionToClearConfirmed(
  confirmedBy: string,
  nowIso: string,
): BedStateSnapshot {
  return {
    bedState: "clear_confirmed",
    bedConfirmedBy: confirmedBy,
    bedConfirmedAt: nowIso,
  };
}

export function transitionToPrinting(
  previous: BedStateSnapshot,
): BedStateSnapshot {
  return {
    bedState: "printing",
    bedConfirmedBy: previous.bedConfirmedBy,
    bedConfirmedAt: previous.bedConfirmedAt,
  };
}

export function transitionToOccupied(): BedStateSnapshot {
  return {
    bedState: "occupied",
    bedConfirmedBy: null,
    bedConfirmedAt: null,
  };
}

export function transitionToUnknown(): BedStateSnapshot {
  return {
    bedState: "unknown",
    bedConfirmedBy: null,
    bedConfirmedAt: null,
  };
}
