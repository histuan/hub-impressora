import type { QueueSnapshotResponse } from "@lapin/shared";
import { HubApiError } from "../api/types.js";
import { queueStartRecheckError } from "../core/queue-view-model.js";

// The two steps of "confirm and start" must belong to the same session.
export function queueActionSession(
  current: number | null,
  identityPending: boolean,
  confirmedIn?: number,
): number | null {
  if (current === null || (confirmedIn !== undefined && confirmedIn !== current)) return null;
  if (identityPending) {
    throw new HubApiError("FORBIDDEN", 403, { reason: "SESSION_RECHECK_REQUIRED" });
  }
  return current;
}

// A null result belongs to a session that has ended. Callers must not show a
// toast, close a new user's drawer or request another refresh for this action.
export async function startInSession<T>(
  printerId: string,
  itemId: string,
  isCurrent: () => boolean,
  recheck: (() => Promise<QueueSnapshotResponse | undefined>) | null,
  dispatch: () => Promise<T>,
  onSuppressedDispatch?: () => void,
): Promise<T | null> {
  if (!isCurrent()) return null;
  let dispatched = false;
  try {
    if (recheck) {
      const snapshot = await recheck();
      if (!isCurrent()) return null;
      if (!snapshot) {
        throw new HubApiError("QUEUE_NOT_HEAD", 409, { reason: "QUEUE_RECHECK_DISCARDED" });
      }
      const next = snapshot.nextByPrinterId[printerId];
      const error = queueStartRecheckError(next, itemId);
      if (error) {
        throw new HubApiError(error, 409, {
          requestedQueueItemId: itemId,
          nextFilename: next?.filename,
          reason: next?.blockedReason === "error" ? "QUEUE_PRINTER_ERROR" : undefined,
        });
      }
    }
    dispatched = true;
    const result = await dispatch();
    if (!isCurrent()) {
      onSuppressedDispatch?.();
      return null;
    }
    return result;
  } catch (err) {
    if (!isCurrent()) {
      if (dispatched) onSuppressedDispatch?.();
      return null;
    }
    throw err;
  }
}
