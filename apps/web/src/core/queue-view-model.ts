import {
  isAdminRole,
  normalizePrinterModel,
  type EventCursor,
  type ErrorCode,
  type GcodeMultiAnalyzeResponse,
  type PrinterProfile,
  type PrinterStatus,
  type QueueModelSummary,
  type QueueNextForPrinter,
  type QueueSnapshotResponse,
  type QueueTimelineItem,
  type SessionUser,
  type StagedUnavailableReason,
} from "@lapin/shared";
import type { PrinterWithStatus } from "../api/types.js";
import { STRINGS } from "../strings/pt-br.js";
import { formatClock, formatDuration } from "./formatters.js";
import { isBedConfirmationValid } from "./printer-view-model.js";

export interface QueueModelTab {
  targetModel: string;
  label: string;
  count: number;
  eligibleCount: number;
  hasReadyPrinter: boolean;
}

/**
 * QOL-4: Computes human-friendly finish clock strictly from relative seconds on the
 * client clock (immune to Pi/phone clock skew or timezone differences).
 */
export function formatHumanFinishClock(
  offsetSec: number | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (
    offsetSec === null ||
    offsetSec === undefined ||
    !Number.isFinite(offsetSec) ||
    offsetSec < 0
  ) {
    return STRINGS.queue.timeUnavailable;
  }
  const now = new Date(nowMs);
  const target = new Date(nowMs + offsetSec * 1000);
  const clock = formatClock(target);

  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) {
    return `hoje ~${clock}`;
  }

  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    target.getFullYear() === tomorrow.getFullYear() &&
    target.getMonth() === tomorrow.getMonth() &&
    target.getDate() === tomorrow.getDate();
  if (isTomorrow) {
    return `amanhã ~${clock}`;
  }

  const day = String(target.getDate()).padStart(2, "0");
  const month = String(target.getMonth() + 1).padStart(2, "0");
  return `${day}/${month} ~${clock}`;
}

export function formatExpiryWarning(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!expiresAt) return null;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return null;
  const remainingMs = expMs - nowMs;
  if (remainingMs <= 0) {
    return STRINGS.queue.expiresInHours(1);
  }
  const remainingHours = Math.ceil(remainingMs / (3600 * 1000));
  if (remainingHours > 48) {
    return null;
  }
  if (remainingHours <= 24) {
    return STRINGS.queue.expiresInHours(Math.max(1, remainingHours));
  }
  return STRINGS.queue.expiresInDays(Math.ceil(remainingHours / 24));
}

export type QueueViewState =
  | "loading"
  | "error_empty"
  | "error_stale"
  | "empty"
  | "ready";

/**
 * A06: Distinguishes initial loading, real empty queue, initial load error
 * (without faking 0 items), and refresh error preserving the last known snapshot.
 */
export function resolveQueueViewState(input: {
  loaded: boolean;
  loading: boolean;
  error: string | null;
  itemCount: number;
}): QueueViewState {
  if (!input.loaded) {
    if (input.error !== null && !input.loading) {
      return "error_empty";
    }
    return "loading";
  }
  if (input.error !== null) {
    return "error_stale";
  }
  return input.itemCount === 0 ? "empty" : "ready";
}

/**
 * M04: Anchors relative queue ETAs to the instant the queue snapshot was
 * received instead of a potentially hour-old `bedClockMs`.
 */
export function resolveQueueClockAnchorMs(
  queueReceivedAtMs: number | null,
  fallbackNowMs: number = Date.now(),
): number {
  return queueReceivedAtMs ?? fallbackNowMs;
}

/**
 * M05: Distinguishes an idle printer with an unknown-duration item ("Agora"),
 * an item behind an unknown-duration item ("Após peça sem previsão"), and an
 * actually paused printer ("Aguardando retomada").
 */
export function formatQueueStartLabel(item: QueueTimelineItem): string {
  if (item.estimatedStartInSec === null) {
    return STRINGS.queue.timeUnavailable;
  }
  const startIsLower = item.startIsLowerBound ?? false;
  const waitingResume = item.startWaitingForResume ?? false;
  if (item.estimatedStartInSec === 0) {
    if (waitingResume) {
      return STRINGS.queue.timeWaitingResume;
    }
    if (startIsLower) {
      return STRINGS.queue.timeAfterUnknownPrev;
    }
    return STRINGS.queue.timeNow;
  }
  return `${startIsLower ? STRINGS.queue.timeLowerBoundPrefix : ""}~${formatDuration(item.estimatedStartInSec)}`;
}

/**
 * M05: Avoids showing "Zera em pelo menos ~0 s (hoje ~HH:MM)" when all eligible
 * items on an idle model lack duration estimates.
 */
export function formatQueueModelTotalSubtitle(
  summary: Pick<
    QueueModelSummary,
    "activePrinterCount" | "totalRemainingSec" | "etaIsLowerBound"
  >,
  nowMs: number,
): string {
  if (summary.activePrinterCount === 0 || summary.totalRemainingSec === null) {
    return STRINGS.queue.subtitleNoPrinters;
  }
  if (summary.totalRemainingSec <= 0 && summary.etaIsLowerBound) {
    return STRINGS.queue.subtitleUnknownDuration;
  }
  const dur = formatDuration(summary.totalRemainingSec);
  const clock = formatHumanFinishClock(summary.totalRemainingSec, nowMs);
  return STRINGS.queue.subtitleRemaining(dur, clock, summary.etaIsLowerBound);
}

export function isQueueSyncHealthy(
  queueLoaded: boolean,
  queueError: string | null,
): boolean {
  return queueLoaded && queueError === null;
}

/** Recheck the operator's original choice after a fresh HTTP read without live events. */
export function queueStartRecheckError(
  next: QueueNextForPrinter | null | undefined,
  itemId: string,
): ErrorCode | null {
  if (!next || next.itemId !== itemId) return "QUEUE_NOT_HEAD";
  if (next.canStartNow) return null;
  switch (next.blockedReason) {
    case "bed_expired": return "BED_CONFIRMATION_EXPIRED";
    case "bed_not_confirmed": return "BED_NOT_CONFIRMED";
    case "queue_paused": return "QUEUE_PAUSED";
    case "maintenance": return "PRINTER_MAINTENANCE";
    case "busy": return "PRINTER_BUSY";
    case "offline": return "PRINTER_OFFLINE";
    case "error": return "ADAPTER_ERROR";
    default: return "INTERNAL_ERROR";
  }
}

export interface QueueSnapshotPrecedenceInput {
  queueLoaded: boolean;
  queueSnapshot: QueueSnapshotResponse | null;
  queueError: string | null;
  queueCursor: EventCursor | null;
  queueReceivedAtMs: number | null;
  analysisCursor: EventCursor | null;
  analysisReceivedAtMs: number | null;
}

/**
 * M06: Decides whether the cached live `queueSnapshot` is at least as fresh as
 * the latest `POST /api/gcode/analyze` response so a stale snapshot never
 * overrides a newer analysis in either direction.
 */
export function shouldPreferQueueSnapshotOverAnalysis(
  input: QueueSnapshotPrecedenceInput,
): boolean {
  if (!input.queueLoaded || input.queueSnapshot === null) {
    return false;
  }
  const {
    queueCursor,
    analysisCursor,
    queueReceivedAtMs,
    analysisReceivedAtMs,
    queueError,
  } = input;

  if (
    queueCursor !== null &&
    analysisCursor !== null &&
    queueCursor.bootId === analysisCursor.bootId
  ) {
    if (queueCursor.seq > analysisCursor.seq) {
      return true;
    }
    if (analysisCursor.seq > queueCursor.seq) {
      return false;
    }
    return (
      queueError === null &&
      (queueReceivedAtMs ?? 0) >= (analysisReceivedAtMs ?? 0)
    );
  }

  if (queueReceivedAtMs !== null && analysisReceivedAtMs !== null) {
    if (queueReceivedAtMs > analysisReceivedAtMs) {
      return true;
    }
    if (analysisReceivedAtMs > queueReceivedAtMs) {
      return false;
    }
  }

  if (queueError !== null) {
    return false;
  }

  return true;
}

export interface LiveQueueDuplicateState {
  kind: "queued" | "skipped";
  position: number | null;
  modelLabel: string | null;
}

/**
 * M06: Resolves duplicate-in-queue notice live from `queueSnapshot` (including
 * skipped items without inventing an eligible position) only when the live
 * snapshot is preferred over the initial analyze response.
 */
export function resolveLiveQueueDuplicate(
  analysis: Pick<
    GcodeMultiAnalyzeResponse,
    | "sha256"
    | "duplicateInQueuePosition"
    | "duplicateInQueueSkipped"
    | "duplicateInQueueModelLabel"
  >,
  queueSnapshot: QueueSnapshotResponse | null,
  preferLiveSnapshot: boolean = queueSnapshot !== null,
): LiveQueueDuplicateState | null {
  if (preferLiveSnapshot && queueSnapshot !== null) {
    const eligible =
      queueSnapshot.items.find(
        (item) =>
          item.sha256 === analysis.sha256 &&
          (item.status === "queued" || item.status === "dispatching") &&
          !item.skipped,
      ) ?? null;
    if (eligible) {
      return {
        kind: "queued",
        position: eligible.positionInModel,
        modelLabel: eligible.targetModelLabel,
      };
    }
    const skipped =
      queueSnapshot.items.find(
        (item) =>
          item.sha256 === analysis.sha256 &&
          item.status === "queued" &&
          item.skipped,
      ) ?? null;
    if (skipped) {
      return {
        kind: "skipped",
        position: null,
        modelLabel: skipped.targetModelLabel,
      };
    }
    return null;
  }

  if (analysis.duplicateInQueuePosition !== null) {
    return {
      kind: "queued",
      position: analysis.duplicateInQueuePosition,
      modelLabel: analysis.duplicateInQueueModelLabel ?? null,
    };
  }
  if (analysis.duplicateInQueueSkipped) {
    return {
      kind: "skipped",
      position: null,
      modelLabel: analysis.duplicateInQueueModelLabel ?? null,
    };
  }
  return null;
}

/**
 * M07: Clear notice explaining why temporary staging could not hold the preview
 * and that the file will be transferred again upon confirmation.
 */
export function formatStagedUnavailableMessage(
  reason: StagedUnavailableReason | null | undefined,
): string {
  if (reason === "file_exceeds_quota") {
    return STRINGS.upload.stagedUnavailableQuotaHint;
  }
  return STRINGS.upload.stagedUnavailableCapacityHint;
}

export function formatQueueSecondarySummary(
  item: QueueTimelineItem,
  isModelPaused: boolean,
  nowMs: number = Date.now(),
): string {
  if (item.skipped) {
    return item.skipReason
      ? `${STRINGS.queue.tagSkipped} (${item.skipReason})`
      : STRINGS.queue.tagSkipped;
  }
  const dur =
    item.estimatedDurationSec !== null
      ? formatDuration(item.estimatedDurationSec)
      : STRINGS.queue.timeUnavailable;

  if (item.printerMissing) {
    return `${dur} · ${STRINGS.queue.scopePrinterMissing}`;
  }
  if (isModelPaused && item.noActiveCompatiblePrinters) {
    return `${dur} · ${STRINGS.queue.subtitlePaused}`;
  }
  if (item.noActiveCompatiblePrinters) {
    return `${dur} · ${STRINGS.queue.timeNoPrinter}`;
  }
  if (item.estimatedFinishInSec !== null) {
    const finishClock = formatHumanFinishClock(item.estimatedFinishInSec, nowMs);
    const prefix = item.etaIsLowerBound ? STRINGS.queue.timeLowerBoundPrefix : "";
    return `${dur} · termina ${prefix}${finishClock}`;
  }
  if (item.estimatedStartInSec !== null) {
    const startIsLower = item.startIsLowerBound ?? false;
    const waitingResume = item.startWaitingForResume ?? false;
    if (item.estimatedStartInSec === 0) {
      if (waitingResume) {
        return `${dur} · ${STRINGS.queue.timePausedShort}`;
      }
      if (startIsLower) {
        return `${dur} · ${STRINGS.queue.timeAfterQueueShort}`;
      }
      return `${dur} · ${STRINGS.queue.timeStartsNowShort}`;
    }
    const prefix = startIsLower ? STRINGS.queue.timeLowerBoundPrefix : "";
    return `${dur} · inicia em ${prefix}~${formatDuration(item.estimatedStartInSec)}`;
  }
  return dur;
}

export function canSelectQueueItem(
  item: Pick<QueueTimelineItem, "status" | "userId">,
  user: Pick<SessionUser, "id" | "role"> | null,
): boolean {
  if (!user || item.status !== "queued") {
    return false;
  }
  return isAdminRole(user.role) || item.userId === user.id;
}

export function canEditQueueNote(
  item: Pick<QueueTimelineItem, "status" | "userId">,
  user: Pick<SessionUser, "id" | "role"> | null,
): boolean {
  return canSelectQueueItem(item, user);
}

/**
 * QOL-6: Automatically prunes stale IDs from local bulk selection whenever
 * WebSocket updates dispatch, remove, or expire queued items.
 */
export function pruneSelectedQueueIds(
  selectedIds: ReadonlySet<string>,
  items: readonly QueueTimelineItem[],
  user: Pick<SessionUser, "id" | "role"> | null,
): Set<string> {
  if (selectedIds.size === 0) {
    return new Set();
  }
  const itemById = new Map(items.map((item) => [item.id, item]));
  const next = new Set<string>();
  for (const id of selectedIds) {
    const item = itemById.get(id);
    if (item && canSelectQueueItem(item, user)) {
      next.add(id);
    }
  }
  return next;
}

/**
 * Authoritative client-side check ensuring the queue NEVER displays
 * "Mesa livre · Iniciar próximo" if bed confirmation expired while open,
 * or if the printer went offline, busy, into maintenance, or paused queue.
 */
export function isPrinterReadyForQueueStart(
  printer: { profile: PrinterProfile; status: PrinterStatus },
  nextItem: QueueNextForPrinter | null | undefined,
  nowMs: number = Date.now(),
  queueSyncHealthy = true,
): boolean {
  if (!queueSyncHealthy || !nextItem || !nextItem.canStartNow) {
    return false;
  }
  const { profile, status } = printer;
  return (
    !profile.maintenanceMode &&
    !profile.queuePaused &&
    status.state === "idle" &&
    isBedConfirmationValid(profile, nowMs)
  );
}

/**
 * Computes the exact milliseconds until the soonest valid `clear_confirmed`
 * printer expires so `HubContext` can schedule a single precision timeout
 * (zero polling) to immediately downgrade expired printers in the UI.
 */
export function computeNextBedExpiryDelayMs(
  printers: ReadonlyArray<{ profile: PrinterProfile }>,
  nowMs: number = Date.now(),
  clockMs: number = nowMs,
): number | null {
  let soonestMs: number | null = null;
  for (const entry of printers) {
    const { bedState, bedConfirmExpiresAt } = entry.profile;
    if (bedState !== "clear_confirmed" || typeof bedConfirmExpiresAt !== "string") {
      continue;
    }
    const expMs = Date.parse(bedConfirmExpiresAt);
    if (!Number.isFinite(expMs)) {
      continue;
    }
    const delta = expMs - nowMs;
    if (delta <= 0) {
      // A01: If telemetry updated `printers` right after expiry while `bedClockMs`
      // still reflects a pre-expiry timestamp, reconcile immediately (delay 0).
      if (clockMs < expMs) {
        return 0;
      }
      continue;
    }
    if (soonestMs === null || delta < soonestMs) {
      soonestMs = delta;
    }
  }
  if (soonestMs === null) {
    return null;
  }
  // Clamp to safe setTimeout range (max 24h) + 50ms cushion so Date.now() >= expMs when firing
  return Math.min(24 * 3600 * 1000, soonestMs + 50);
}

export function buildQueueModelTabs(
  printers: readonly PrinterWithStatus[],
  snapshot: QueueSnapshotResponse,
  nowMs: number = Date.now(),
  queueSyncHealthy = true,
): QueueModelTab[] {
  const byModel = new Map<string, QueueModelTab>();

  for (const summary of snapshot.modelSummaries) {
    const readyPrinterIds = summary.readyPrinterIds.filter((printerId) => {
      const p = printers.find((item) => item.profile.id === printerId);
      if (!p) return false;
      return isPrinterReadyForQueueStart(
        p,
        snapshot.nextByPrinterId[printerId],
        nowMs,
        queueSyncHealthy,
      );
    });
    byModel.set(summary.targetModel, {
      targetModel: summary.targetModel,
      label: formatShortModelLabel(summary.targetModelLabel),
      count: summary.activeCount,
      eligibleCount: summary.eligibleCount,
      hasReadyPrinter: readyPrinterIds.length > 0,
    });
  }

  for (const entry of printers) {
    const key =
      normalizePrinterModel(entry.profile.model) ||
      entry.profile.model.toLowerCase();
    if (!byModel.has(key)) {
      byModel.set(key, {
        targetModel: key,
        label: formatShortModelLabel(entry.profile.model),
        count: 0,
        eligibleCount: 0,
        hasReadyPrinter: false,
      });
    }
  }

  return Array.from(byModel.values());
}

export function formatShortModelLabel(raw: string): string {
  return raw.replace(/^Creality\s+/i, "").trim() || raw;
}

/** Row strides include the list gap. A tall dragged row must still fit in the last slot. */
export function queueDragTarget(strides: readonly number[], from: number, dy: number): number {
  const step = dy < 0 ? -1 : 1;
  let remaining = Math.abs(dy);
  let target = from;
  for (let i = from + step; i >= 0 && i < strides.length; i += step) {
    const stride = strides[i]!;
    if (remaining < stride / 2) break;
    target = i;
    remaining -= stride;
  }
  return target;
}

export function reorderIdList(
  ids: readonly string[],
  draggedId: string,
  targetId: string,
  position: "before" | "after",
): string[] {
  if (draggedId === targetId) {
    return [...ids];
  }
  const withoutDragged = ids.filter((id) => id !== draggedId);
  if (withoutDragged.length === ids.length) {
    return [...ids];
  }
  const targetIdx = withoutDragged.indexOf(targetId);
  if (targetIdx === -1) {
    return [...ids];
  }
  const insertAt = position === "before" ? targetIdx : targetIdx + 1;
  const result = withoutDragged.slice();
  result.splice(insertAt, 0, draggedId);
  return result;
}
