import type {
  BedState,
  EventCursor,
  HubEvent,
  PrintJob,
  PrinterStatus,
} from "@lapin/shared";
import type { PrinterWithStatus } from "../api/types.js";

export interface StampedOverlayEntry<T> {
  bootId: string;
  seq: number;
  payload: T;
}

export interface BedStateOverlayPayload {
  bedState: BedState;
  bedConfirmedBy: string | null;
  bedConfirmedAt: string | null;
  bedConfirmExpiresAt?: string | null | undefined;
}

export interface WsRefreshOverlay {
  statusByPrinter: Map<string, StampedOverlayEntry<PrinterStatus>>;
  bedByPrinter: Map<string, StampedOverlayEntry<BedStateOverlayPayload>>;
  jobsById: Map<string, StampedOverlayEntry<PrintJob>>;
}

export const DEFAULT_MAX_JOBS = 100;

export function parseEventCursorHeaders(
  bootIdHeader: string | null | undefined,
  seqHeader: string | null | undefined,
): EventCursor | null {
  const bootId = bootIdHeader?.trim();
  const rawSeq = seqHeader?.trim();
  if (!bootId || !rawSeq || !/^\d+$/.test(rawSeq)) {
    return null;
  }
  const seq = Number(rawSeq);
  if (!Number.isSafeInteger(seq) || seq < 0) {
    return null;
  }
  return { bootId, seq };
}

export function createWsRefreshOverlay(): WsRefreshOverlay {
  return {
    statusByPrinter: new Map(),
    bedByPrinter: new Map(),
    jobsById: new Map(),
  };
}

export function clearWsRefreshOverlay(overlay: WsRefreshOverlay): void {
  overlay.statusByPrinter.clear();
  overlay.bedByPrinter.clear();
  overlay.jobsById.clear();
}

function isValidStatusRev(rev: unknown): rev is number {
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0;
}

function setStatusOverlayEntry(
  map: Map<string, StampedOverlayEntry<PrinterStatus>>,
  key: string,
  bootId: string,
  seq: number,
  payload: PrinterStatus,
): void {
  const existing = map.get(key);
  if (existing && existing.bootId === bootId) {
    const existingRev = existing.payload.statusRev;
    const nextRev = payload.statusRev;
    if (isValidStatusRev(existingRev) && isValidStatusRev(nextRev)) {
      if (nextRev < existingRev || (nextRev === existingRev && seq < existing.seq)) {
        return;
      }
    } else if (seq < existing.seq) {
      return;
    }
  }
  map.set(key, { bootId, seq, payload });
}

function setOverlayEntry<T>(
  map: Map<string, StampedOverlayEntry<T>>,
  key: string,
  bootId: string,
  seq: number,
  payload: T,
): void {
  const existing = map.get(key);
  if (existing && existing.bootId === bootId && seq < existing.seq) {
    return;
  }
  map.set(key, { bootId, seq, payload });
}

export function extractEventCursor(event: HubEvent): EventCursor | null {
  const { bootId, seq } = event;
  if (
    typeof bootId !== "string" ||
    bootId.length === 0 ||
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 0
  ) {
    return null;
  }
  return { bootId, seq };
}

export function needsHelloReconcile(
  helloCursor: EventCursor | null,
  snapshotCursors: ReadonlyArray<EventCursor | null>,
): boolean {
  if (!helloCursor) {
    return false;
  }
  return snapshotCursors.some(
    (cursor) =>
      cursor !== null &&
      (cursor.bootId !== helloCursor.bootId || helloCursor.seq > cursor.seq),
  );
}

export function recordEventInOverlay(
  overlay: WsRefreshOverlay,
  event: HubEvent,
): void {
  const cursor = extractEventCursor(event);
  if (!cursor) {
    return;
  }
  const { bootId, seq } = cursor;

  if (event.type === "printer.status") {
    setStatusOverlayEntry(
      overlay.statusByPrinter,
      event.status.printerId,
      bootId,
      seq,
      event.status,
    );
    return;
  }

  if (event.type === "printer.bed_state") {
    setOverlayEntry(overlay.bedByPrinter, event.printerId, bootId, seq, {
      bedState: event.bedState,
      bedConfirmedBy: event.bedConfirmedBy,
      bedConfirmedAt: event.bedConfirmedAt,
      ...(event.bedConfirmExpiresAt !== undefined
        ? { bedConfirmExpiresAt: event.bedConfirmExpiresAt }
        : {}),
    });
    return;
  }

  if (event.type === "job.updated") {
    setOverlayEntry(overlay.jobsById, event.job.id, bootId, seq, event.job);
  }
}

export function isOverlayEntryNewerThanCursor(
  entry: StampedOverlayEntry<unknown> | undefined,
  cursor: EventCursor | null,
): boolean {
  return (
    entry !== undefined &&
    cursor !== null &&
    entry.bootId === cursor.bootId &&
    entry.seq > cursor.seq
  );
}

export function shouldApplyStatusOverlay(
  snapshotStatus: PrinterStatus,
  statusEntry: StampedOverlayEntry<PrinterStatus> | undefined,
  cursor: EventCursor | null,
): boolean {
  if (!statusEntry || !cursor || statusEntry.bootId !== cursor.bootId) {
    return false;
  }
  const overlayRev = statusEntry.payload.statusRev;
  const snapshotRev = snapshotStatus.statusRev;
  if (isValidStatusRev(overlayRev) && isValidStatusRev(snapshotRev)) {
    return overlayRev > snapshotRev;
  }
  // Backward-compatible fallback when either side omits `statusRev`.
  return statusEntry.seq > cursor.seq;
}

export function applyLivePrinterStatus(
  prev: PrinterWithStatus[],
  event: Extract<HubEvent, { type: "printer.status" }>,
  knownBootId: string | null,
): PrinterWithStatus[] {
  const eventBootId = extractEventCursor(event)?.bootId ?? null;
  const sameBoot =
    knownBootId !== null &&
    eventBootId !== null &&
    knownBootId === eventBootId;

  return prev.map((item) => {
    if (item.profile.id !== event.status.printerId) {
      return item;
    }
    if (
      sameBoot &&
      isValidStatusRev(item.status.statusRev) &&
      isValidStatusRev(event.status.statusRev) &&
      event.status.statusRev <= item.status.statusRev
    ) {
      return item;
    }
    return { ...item, status: event.status };
  });
}

export function mergePrintersWithOverlay(
  snapshot: PrinterWithStatus[],
  cursor: EventCursor | null,
  overlay: WsRefreshOverlay,
): PrinterWithStatus[] {
  if (
    !cursor ||
    (overlay.statusByPrinter.size === 0 && overlay.bedByPrinter.size === 0)
  ) {
    return snapshot;
  }

  return snapshot.map((item) => {
    const statusEntry = overlay.statusByPrinter.get(item.profile.id);
    const bedEntry = overlay.bedByPrinter.get(item.profile.id);
    const applyStatus = shouldApplyStatusOverlay(
      item.status,
      statusEntry,
      cursor,
    );
    const applyBed = isOverlayEntryNewerThanCursor(bedEntry, cursor);

    if (!applyStatus && !applyBed) {
      return item;
    }

    return {
      ...item,
      ...(applyStatus && statusEntry ? { status: statusEntry.payload } : {}),
      ...(applyBed && bedEntry
        ? {
            profile: {
              ...item.profile,
              bedState: bedEntry.payload.bedState,
              bedConfirmedBy: bedEntry.payload.bedConfirmedBy,
              bedConfirmedAt: bedEntry.payload.bedConfirmedAt,
              ...(bedEntry.payload.bedConfirmExpiresAt !== undefined
                ? { bedConfirmExpiresAt: bedEntry.payload.bedConfirmExpiresAt }
                : bedEntry.payload.bedState !== "clear_confirmed"
                  ? { bedConfirmExpiresAt: null }
                  : {}),
            },
          }
        : {}),
    };
  });
}

export function mergeJobsWithOverlay(
  snapshot: PrintJob[],
  cursor: EventCursor | null,
  overlay: WsRefreshOverlay,
  maxItems = DEFAULT_MAX_JOBS,
): PrintJob[] {
  if (!cursor || overlay.jobsById.size === 0) {
    return snapshot.length > maxItems ? snapshot.slice(0, maxItems) : snapshot;
  }

  const applicable: PrintJob[] = [];
  for (const entry of overlay.jobsById.values()) {
    if (isOverlayEntryNewerThanCursor(entry, cursor)) {
      applicable.push(entry.payload);
    }
  }
  if (applicable.length === 0) {
    return snapshot.length > maxItems ? snapshot.slice(0, maxItems) : snapshot;
  }

  const byId = new Map<string, PrintJob>();
  for (const job of snapshot) {
    byId.set(job.id, job);
  }
  for (const job of applicable) {
    byId.set(job.id, job);
  }

  return Array.from(byId.values())
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, maxItems);
}

export function upsertJobInList(
  prev: PrintJob[],
  job: PrintJob,
  maxItems = DEFAULT_MAX_JOBS,
): PrintJob[] {
  const idx = prev.findIndex((j) => j.id === job.id);
  if (idx === -1) {
    return [...prev, job]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, maxItems);
  }
  const next = prev.slice();
  next[idx] = job;
  return next;
}
