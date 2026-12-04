export function computeDedupCutoffIso(
  nowMs: number,
  dedupWindowSec: number,
): string {
  return new Date(nowMs - dedupWindowSec * 1000).toISOString();
}

export function shouldRejectDuplicate(
  hasRecentMatch: boolean,
  allowDuplicate: boolean,
  dedupWindowSec: number,
): boolean {
  if (dedupWindowSec <= 0 || allowDuplicate) {
    return false;
  }
  return hasRecentMatch;
}
