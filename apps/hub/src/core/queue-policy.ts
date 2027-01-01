import {
  validateGcodeForPrinter,
  validateGcodeMetadataForPrinter,
  type GcodeAnalysis,
} from "@lapin/gcode";
import {
  normalizePrinterModel,
  printerModelsMatch,
  type ErrorCode,
  type GcodeMetadata,
  type GcodePrinterAvailability,
  type GcodePrinterMatch,
  type GcodeRecommendedMode,
  type PrinterPhysicalLimits,
  type PrinterProfile,
  type PrinterStatus,
  type QueueItem,
  type QueueModelSummary,
  type QueueNextForPrinter,
  type QueueStartBlockedReason,
  type QueueTimelineItem,
} from "@lapin/shared";
import { computeBedConfirmExpiresAt } from "./bed-state.js";
import {
  classifyOperationalAvailability,
  collectPrinterReadinessFacts,
} from "./printer-readiness.js";
import { toValidationProfile } from "./validation-profile.js";

export interface QueuePrinterSnapshot {
  profile: PrinterProfile;
  status: PrinterStatus;
  hasActiveJob?: boolean | undefined;
}

export interface QueueTimelineResult {
  items: QueueTimelineItem[];
  modelSummaries: QueueModelSummary[];
  nextByPrinterId: Record<string, QueueNextForPrinter | null>;
}

export interface DirectPrintQueueBlockDecision {
  blocked: boolean;
  code?: ErrorCode | undefined;
  statusCode?: number | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface PrinterQueueReadiness {
  ready: boolean;
  blockedReason: QueueStartBlockedReason | null;
}

export interface MultiPrinterRankResult {
  detectedModel: string | null;
  detectedModelLabel: string | null;
  matches: GcodePrinterMatch[];
  recommendedMode: GcodeRecommendedMode;
  recommendedPrinterId: string | null;
}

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

function hasPhysicalLimits(
  p: Partial<PrinterPhysicalLimits>,
): p is PrinterPhysicalLimits {
  return (
    p.bedX !== undefined &&
    p.bedY !== undefined &&
    p.bedZ !== undefined &&
    p.maxNozzleTemp !== undefined &&
    p.maxBedTemp !== undefined
  );
}

/**
 * Pure matching rule respecting explicit `targetScope` AND physical/thermal
 * profile compatibility (A04):
 * - `printer`: MUST have a non-null `targetPrinterId` matching `printer.id`
 *   (so `ON DELETE SET NULL` on a deleted printer never turns a locked item into a free pool).
 *   Also requires matching model unless `modelUnknown === true` (guards against admin model edits).
 * - `model`: FORBIDDEN when `modelUnknown === true`; otherwise compares normalized model keys.
 * - Whenever `item.metadata` and printer physical/thermal limits are available, checks
 *   `validateGcodeMetadataForPrinter` (bed X/Y/Z with tolerances, max nozzle/bed temp, model)
 *   so same-model printers with different profiles never get offered incompatible jobs.
 */
export function doesQueueItemMatchPrinter(
  item: Pick<
    QueueItem,
    "targetScope" | "targetModel" | "targetModelLabel" | "targetPrinterId" | "modelUnknown"
  > & { metadata?: GcodeMetadata | null | undefined },
  printer: Pick<PrinterProfile, "id" | "model"> & Partial<PrinterPhysicalLimits>,
): boolean {
  let scopeAndModelOk = false;
  if (item.targetScope === "printer") {
    if (item.targetPrinterId === null || item.targetPrinterId !== printer.id) {
      return false;
    }
    if (item.modelUnknown) {
      scopeAndModelOk = true;
    } else {
      const printerModelKey = normalizePrinterModel(printer.model);
      if (!printerModelKey) return false;
      scopeAndModelOk =
        printerModelKey === item.targetModel ||
        printerModelsMatch(item.targetModelLabel, printer.model);
    }
  } else {
    // `targetScope === "model"`
    if (item.modelUnknown) {
      return false;
    }
    const printerModelKey = normalizePrinterModel(printer.model);
    if (!printerModelKey || !item.targetModel) {
      return false;
    }
    scopeAndModelOk = printerModelKey === item.targetModel;
  }

  if (!scopeAndModelOk) {
    return false;
  }

  if (item.metadata && hasPhysicalLimits(printer)) {
    const compat = validateGcodeMetadataForPrinter(
      item.metadata,
      toValidationProfile(printer),
    );
    if (!compat.ok) {
      return false;
    }
  }

  return true;
}

function compareActiveQueueItems(
  a: Pick<QueueItem, "id" | "skipped" | "sortOrder" | "createdAt">,
  b: Pick<QueueItem, "id" | "skipped" | "sortOrder" | "createdAt">,
): number {
  return (
    Number(a.skipped) - Number(b.skipped) ||
    a.sortOrder - b.sortOrder ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Sovereign execution ordering: `skipped ASC, sortOrder ASC, createdAt ASC, id ASC`.
 * `priority = "urgent"` is visual emphasis + optional promote shortcut so admins can drag freely.
 */
export function sortActiveQueueItems<
  T extends Pick<QueueItem, "id" | "skipped" | "sortOrder" | "createdAt">,
>(items: readonly T[]): T[] {
  return [...items].sort(compareActiveQueueItems);
}

/**
 * Single expiration rule for queued items: a `queued` item with a finite `expiresAt`
 * deadline is expired once `expiresAt <= nowMs`. Items without a deadline (`null`)
 * or outside `queued` do not expire.
 */
export function isQueueItemExpired(
  item: Pick<QueueItem, "status" | "expiresAt">,
  nowMs: number,
): boolean {
  if (item.status !== "queued" || item.expiresAt === null) {
    return false;
  }
  const expiresAtMs = Date.parse(item.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs;
}

/**
 * Separates expired queued items from remaining items in one pass without
 * copying `items` when nothing has expired at `nowMs`.
 */
export function partitionExpiredQueueItems<
  T extends Pick<QueueItem, "status" | "expiresAt">,
>(
  items: readonly T[],
  nowMs: number,
): { active: readonly T[]; expired: T[] } {
  const expired: T[] = [];
  let active: T[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (isQueueItemExpired(item, nowMs)) {
      if (active === null) {
        active = items.slice(0, i);
      }
      expired.push(item);
    } else if (active !== null) {
      active.push(item);
    }
  }
  return { active: active ?? items, expired };
}

export function findNextEligibleItemForPrinter<
  T extends Pick<
    QueueItem,
    | "id"
    | "status"
    | "skipped"
    | "sortOrder"
    | "createdAt"
    | "targetScope"
    | "targetModel"
    | "targetModelLabel"
    | "targetPrinterId"
    | "modelUnknown"
  > & { metadata?: GcodeMetadata | null | undefined },
>(
  items: readonly T[],
  printer: Pick<PrinterProfile, "id" | "model"> & Partial<PrinterPhysicalLimits>,
): T | null {
  let best: T | null = null;
  for (const item of items) {
    if (item.status !== "queued" || item.skipped) {
      continue;
    }
    if (best !== null && compareActiveQueueItems(item, best) >= 0) {
      continue;
    }
    if (doesQueueItemMatchPrinter(item, printer)) {
      best = item;
    }
  }
  return best;
}

export function evaluatePrinterQueueReadiness(
  printer: PrinterProfile,
  status: PrinterStatus,
  hasActiveJob: boolean,
  nowMs: number,
  bedConfirmTtlHours: number,
): PrinterQueueReadiness {
  const facts = collectPrinterReadinessFacts({
    printer,
    operationalState: status.state,
    hasActiveJob,
    nowMs,
    bedConfirmTtlHours,
  });

  if (facts.maintenance) {
    return { ready: false, blockedReason: "maintenance" };
  }
  if (facts.queuePaused) {
    return { ready: false, blockedReason: "queue_paused" };
  }
  if (facts.operational !== "idle") {
    return { ready: false, blockedReason: facts.operational };
  }
  if (!facts.bed.ready) {
    return { ready: false, blockedReason: facts.bed.reason };
  }
  return { ready: true, blockedReason: null };
}

export function checkDirectPrintQueueOverride(
  overrideQueue: boolean,
  actorIsAdmin: boolean,
): DirectPrintQueueBlockDecision | null {
  if (overrideQueue && !actorIsAdmin) {
    return {
      blocked: true,
      code: "FORBIDDEN",
      statusCode: 403,
      details: { reason: "Only admins may override active print queue" },
    };
  }
  return null;
}

export function shouldBlockDirectPrintForQueue(input: {
  printer: Pick<PrinterProfile, "id" | "model"> & Partial<PrinterPhysicalLimits>;
  activeQueueItems: readonly QueueItem[];
  overrideQueue: boolean;
  actorIsAdmin: boolean;
}): DirectPrintQueueBlockDecision {
  const overrideBlock = checkDirectPrintQueueOverride(
    input.overrideQueue,
    input.actorIsAdmin,
  );
  if (overrideBlock) {
    return overrideBlock;
  }
  if (input.overrideQueue && input.actorIsAdmin) {
    return { blocked: false };
  }

  const next = findNextEligibleItemForPrinter(
    input.activeQueueItems,
    input.printer,
  );
  if (next) {
    return {
      blocked: true,
      code: "QUEUE_NOT_HEAD",
      statusCode: 409,
      details: {
        nextQueueItemId: next.id,
        nextFilename: next.filename,
      },
    };
  }

  return { blocked: false };
}

interface SimPrinterSlot {
  printer: QueuePrinterSnapshot;
  modelKey: string;
  freeAtSec: number;
  lowerBound: boolean;
  paused: boolean;
}

function createSimulationSlots(
  printers: readonly QueuePrinterSnapshot[],
): SimPrinterSlot[] {
  const slots: SimPrinterSlot[] = [];
  for (const entry of printers) {
    const { profile, status } = entry;
    const operational = classifyOperationalAvailability(
      status.state,
      entry.hasActiveJob === true,
    );
    if (
      profile.maintenanceMode ||
      profile.queuePaused ||
      operational === "offline" ||
      operational === "error"
    ) {
      continue;
    }

    let freeAtSec = 0;
    let lowerBound = false;
    const isBusy = operational === "busy";

    if (status.state === "paused") {
      lowerBound = true;
      if (status.estimatedTotalSec !== null && status.estimatedTotalSec > 0) {
        freeAtSec = Math.max(0, status.estimatedTotalSec - status.printDurationSec);
      }
    } else if (isBusy) {
      if (status.estimatedTotalSec !== null && status.estimatedTotalSec > 0) {
        freeAtSec = Math.max(0, status.estimatedTotalSec - status.printDurationSec);
      } else {
        lowerBound = true;
      }
    }

    slots.push({
      printer: entry,
      modelKey: normalizePrinterModel(profile.model),
      freeAtSec,
      lowerBound,
      paused: status.state === "paused",
    });
  }
  return slots;
}

export function estimateQueueTimeline(
  rawItems: readonly QueueItem[],
  printers: readonly QueuePrinterSnapshot[],
  nowMs: number,
  bedConfirmTtlHours: number,
): QueueTimelineResult {
  const activeItems = sortActiveQueueItems(
    rawItems.filter(
      (item) => item.status === "queued" || item.status === "dispatching",
    ),
  );
  const allPrinterById = new Map(
    printers.map((entry) => [entry.profile.id, entry]),
  );
  const simSlots = createSimulationSlots(printers);
  const positionCounters = new Map<string, number>();

  const timelineItems: QueueTimelineItem[] = [];

  for (const item of activeItems) {
    const printerMissing =
      item.targetScope === "printer" &&
      (item.targetPrinterId === null || !allPrinterById.has(item.targetPrinterId));

    const itemDurationRaw = item.metadata?.estimatedTimeSec ?? null;
    const estimatedDurationSec =
      itemDurationRaw !== null && Number.isFinite(itemDurationRaw) && itemDurationRaw > 0
        ? Math.round(itemDurationRaw)
        : null;

    if (item.skipped) {
      const hasAnyActivePrinter =
        !printerMissing &&
        simSlots.some((slot) =>
          doesQueueItemMatchPrinter(item, slot.printer.profile),
        );
      timelineItems.push({
        ...item,
        positionInModel: null,
        estimatedDurationSec,
        estimatedStartInSec: null,
        estimatedFinishInSec: null,
        etaIsLowerBound: false,
        startIsLowerBound: false,
        startWaitingForResume: false,
        noActiveCompatiblePrinters: !hasAnyActivePrinter,
        printerMissing,
        assignedPrinterId: null,
      });
      continue;
    }

    const pos = (positionCounters.get(item.targetModel) ?? 0) + 1;
    positionCounters.set(item.targetModel, pos);

    if (printerMissing) {
      timelineItems.push({
        ...item,
        positionInModel: pos,
        estimatedDurationSec,
        estimatedStartInSec: null,
        estimatedFinishInSec: null,
        etaIsLowerBound: false,
        startIsLowerBound: false,
        startWaitingForResume: false,
        noActiveCompatiblePrinters: true,
        printerMissing: true,
        assignedPrinterId: null,
      });
      continue;
    }

    const candidates = simSlots.filter((slot) =>
      doesQueueItemMatchPrinter(item, slot.printer.profile),
    );
    if (candidates.length === 0) {
      timelineItems.push({
        ...item,
        positionInModel: pos,
        estimatedDurationSec,
        estimatedStartInSec: null,
        estimatedFinishInSec: null,
        etaIsLowerBound: false,
        startIsLowerBound: false,
        startWaitingForResume: false,
        noActiveCompatiblePrinters: true,
        printerMissing: false,
        assignedPrinterId: null,
      });
      continue;
    }

    let chosen = candidates[0]!;
    for (let i = 1; i < candidates.length; i += 1) {
      const next = candidates[i]!;
      if (next.freeAtSec < chosen.freeAtSec) {
        chosen = next;
      }
    }

    const startSec = Math.round(chosen.freeAtSec);
    const missingDuration = estimatedDurationSec === null;
    const startIsLowerBound = chosen.lowerBound;
    const startWaitingForResume = chosen.paused;
    const etaIsLowerBound = chosen.lowerBound || missingDuration;
    const finishSec = missingDuration ? null : startSec + estimatedDurationSec;

    chosen.freeAtSec += estimatedDurationSec ?? 0;
    if (missingDuration) {
      chosen.lowerBound = true;
    }

    timelineItems.push({
      ...item,
      positionInModel: pos,
      estimatedDurationSec,
      estimatedStartInSec: startSec,
      estimatedFinishInSec: finishSec,
      etaIsLowerBound,
      startIsLowerBound,
      startWaitingForResume,
      noActiveCompatiblePrinters: false,
      printerMissing: false,
      assignedPrinterId: chosen.printer.profile.id,
    });
  }

  // Group model summaries across every model present in active queue items
  // OR present in registered printers (keeps tabs deterministic when items exist).
  const modelMap = new Map<
    string,
    {
      targetModel: string;
      targetModelLabel: string;
      activeCount: number;
      eligibleCount: number;
      skippedCount: number;
      maxFinishSec: number | null;
      hasAnyEligibleWithEta: boolean;
      etaIsLowerBound: boolean;
      activePrinterCount: number;
      pausedPrinterCount: number;
      readyPrinterIds: string[];
    }
  >();

  for (const item of timelineItems) {
    let entry = modelMap.get(item.targetModel);
    if (!entry) {
      entry = {
        targetModel: item.targetModel,
        targetModelLabel: item.targetModelLabel,
        activeCount: 0,
        eligibleCount: 0,
        skippedCount: 0,
        maxFinishSec: null,
        hasAnyEligibleWithEta: false,
        etaIsLowerBound: false,
        activePrinterCount: 0,
        pausedPrinterCount: 0,
        readyPrinterIds: [],
      };
      modelMap.set(item.targetModel, entry);
    }
    entry.activeCount += 1;
    if (item.skipped) {
      entry.skippedCount += 1;
    } else {
      entry.eligibleCount += 1;
      if (item.etaIsLowerBound || item.noActiveCompatiblePrinters) {
        entry.etaIsLowerBound = true;
      }
      const finishCandidate =
        item.estimatedFinishInSec ?? item.estimatedStartInSec;
      if (finishCandidate !== null) {
        entry.hasAnyEligibleWithEta = true;
        entry.maxFinishSec =
          entry.maxFinishSec === null
            ? finishCandidate
            : Math.max(entry.maxFinishSec, finishCandidate);
      }
    }
  }

  // Build `nextByPrinterId` and enrich `modelSummaries` with printer counts & ready printers.
  const nextByPrinterId: Record<string, QueueNextForPrinter | null> = {};

  for (const entry of printers) {
    const { profile, status } = entry;
    const modelKey = normalizePrinterModel(profile.model);
    const hasActiveJob = entry.hasActiveJob === true;
    const readiness = evaluatePrinterQueueReadiness(
      profile,
      status,
      hasActiveJob,
      nowMs,
      bedConfirmTtlHours,
    );

    const eligibleForPrinter = timelineItems.filter(
      (item) =>
        item.status === "queued" &&
        !item.skipped &&
        doesQueueItemMatchPrinter(item, profile),
    );
    const nextItem = eligibleForPrinter[0] ?? null;

    nextByPrinterId[profile.id] = nextItem
      ? {
          printerId: profile.id,
          itemId: nextItem.id,
          filename: nextItem.filename,
          userDisplayName: nextItem.userDisplayName,
          priority: nextItem.priority,
          note: nextItem.note,
          copyIndex: nextItem.copyIndex,
          copyTotal: nextItem.copyTotal,
          filamentType: nextItem.metadata?.filamentType ?? null,
          filamentGrams: nextItem.metadata?.filamentGrams ?? null,
          estimatedDurationSec: nextItem.estimatedDurationSec,
          confirmWarnings: nextItem.confirmWarnings,
          modelUnknown: nextItem.modelUnknown,
          canStartNow: readiness.ready,
          blockedReason: readiness.blockedReason,
          eligibleCount: eligibleForPrinter.length,
        }
      : null;

    const modelSummary = modelMap.get(modelKey);
    if (modelSummary) {
      if (profile.queuePaused) {
        modelSummary.pausedPrinterCount += 1;
      } else if (
        !profile.maintenanceMode &&
        status.state !== "offline" &&
        status.state !== "error"
      ) {
        modelSummary.activePrinterCount += 1;
      }
      if (readiness.ready && nextItem !== null) {
        modelSummary.readyPrinterIds.push(profile.id);
      }
    }
  }

  const modelSummaries: QueueModelSummary[] = Array.from(modelMap.values()).map(
    (entry) => ({
      targetModel: entry.targetModel,
      targetModelLabel: entry.targetModelLabel,
      activeCount: entry.activeCount,
      eligibleCount: entry.eligibleCount,
      skippedCount: entry.skippedCount,
      totalRemainingSec: entry.hasAnyEligibleWithEta ? entry.maxFinishSec : null,
      etaIsLowerBound: entry.etaIsLowerBound,
      activePrinterCount: entry.activePrinterCount,
      pausedPrinterCount: entry.pausedPrinterCount,
      readyPrinterIds: entry.readyPrinterIds,
    }),
  );

  return {
    items: timelineItems,
    modelSummaries,
    nextByPrinterId,
  };
}

function availabilityRank(availability: GcodePrinterAvailability): number {
  switch (availability) {
    case "ready_now":
      return 0;
    case "needs_bed_confirm":
      return 1;
    case "bed_expired":
      return 2;
    case "busy":
    case "queued_ahead":
      return 3;
    case "queue_paused":
      return 4;
    case "maintenance":
    case "offline":
    case "error":
      return 5;
    case "incompatible":
      return 6;
  }
}

export function rankPrintersForGcodeAnalysis(
  analysis: GcodeAnalysis,
  printers: readonly QueuePrinterSnapshot[],
  activeQueueItems: readonly QueueItem[],
  nowMs: number,
  bedConfirmTtlHours: number,
): MultiPrinterRankResult {
  const detectedModelLabel = analysis.metadata.printerModel;
  const detectedModel =
    detectedModelLabel !== null
      ? normalizePrinterModel(detectedModelLabel) || null
      : null;

  // Simulate current queue first so we know when each active printer finishes its current backlog.
  const simSlots = createSimulationSlots(printers);
  const slotByPrinterId = new Map(
    simSlots.map((slot) => [slot.printer.profile.id, slot]),
  );

  const orderedActive = sortActiveQueueItems(
    activeQueueItems.filter(
      (item) =>
        (item.status === "queued" || item.status === "dispatching") &&
        !item.skipped,
    ),
  );
  for (const item of orderedActive) {
    const candidates = simSlots.filter((slot) =>
      doesQueueItemMatchPrinter(item, slot.printer.profile),
    );
    if (candidates.length === 0) continue;
    let chosen = candidates[0]!;
    for (let i = 1; i < candidates.length; i += 1) {
      if (candidates[i]!.freeAtSec < chosen.freeAtSec) {
        chosen = candidates[i]!;
      }
    }
    const dur = item.metadata?.estimatedTimeSec ?? null;
    if (dur !== null && Number.isFinite(dur) && dur > 0) {
      chosen.freeAtSec += Math.round(dur);
    } else {
      chosen.lowerBound = true;
    }
  }

  const matches: GcodePrinterMatch[] = printers.map((entry) => {
    const { profile, status } = entry;
    const validation = validateGcodeForPrinter(analysis, toValidationProfile(profile));
    const compatible = validation.ok;
    const hasActiveJob = entry.hasActiveJob === true;
    const queueAhead = orderedActive.filter(
      (item) =>
        item.status === "queued" && doesQueueItemMatchPrinter(item, profile),
    ).length;

    const bedConfirmExpiresAt = computeBedConfirmExpiresAt(
      {
        bedState: profile.bedState,
        bedConfirmedBy: profile.bedConfirmedBy,
        bedConfirmedAt: profile.bedConfirmedAt,
      },
      bedConfirmTtlHours,
    );

    if (!compatible) {
      return {
        printerId: profile.id,
        printerName: profile.name,
        printerModel: profile.model,
        adapterType: profile.adapterType,
        compatible: false,
        validation,
        availability: "incompatible",
        estimatedStartInSec: null,
        etaIsLowerBound: false,
        queueLengthAhead: queueAhead,
        canPrintNow: false,
        canEnqueue: false,
        bedConfirmExpiresAt,
      };
    }

    const slot = slotByPrinterId.get(profile.id);
    const facts = collectPrinterReadinessFacts({
      printer: profile,
      operationalState: status.state,
      hasActiveJob,
      nowMs,
      bedConfirmTtlHours,
    });

    let availability: GcodePrinterAvailability;
    let canPrintNow = false;
    let estimatedStartInSec: number | null = slot ? Math.round(slot.freeAtSec) : null;
    let etaIsLowerBound = slot ? slot.lowerBound : false;

    if (facts.maintenance) {
      availability = "maintenance";
      estimatedStartInSec = null;
      etaIsLowerBound = false;
    } else if (facts.operational === "offline" || facts.operational === "error") {
      availability = facts.operational;
      estimatedStartInSec = null;
      etaIsLowerBound = false;
    } else if (facts.queuePaused) {
      availability = "queue_paused";
      estimatedStartInSec = null;
      etaIsLowerBound = false;
    } else if (facts.operational === "busy") {
      availability = "busy";
    } else if (queueAhead > 0) {
      availability = "queued_ahead";
    } else if (facts.bed.ready) {
      availability = "ready_now";
      canPrintNow = true;
      estimatedStartInSec = 0;
      etaIsLowerBound = false;
    } else if (facts.bed.reason === "bed_expired") {
      availability = "bed_expired";
      estimatedStartInSec = 0;
      etaIsLowerBound = false;
    } else {
      availability = "needs_bed_confirm";
      estimatedStartInSec = 0;
      etaIsLowerBound = false;
    }

    return {
      printerId: profile.id,
      printerName: profile.name,
      printerModel: profile.model,
      adapterType: profile.adapterType,
      compatible: true,
      validation,
      availability,
      estimatedStartInSec,
      etaIsLowerBound,
      queueLengthAhead: queueAhead,
      canPrintNow,
      canEnqueue: true,
      bedConfirmExpiresAt,
    };
  });

  matches.sort((a, b) => {
    const rankDiff =
      availabilityRank(a.availability) - availabilityRank(b.availability);
    if (rankDiff !== 0) return rankDiff;
    const etaA = a.estimatedStartInSec ?? Number.POSITIVE_INFINITY;
    const etaB = b.estimatedStartInSec ?? Number.POSITIVE_INFINITY;
    if (etaA !== etaB) return etaA - etaB;
    return a.printerName.localeCompare(b.printerName);
  });

  const compatibleMatches = matches.filter((m) => m.compatible);
  const top = compatibleMatches[0] ?? null;
  let recommendedMode: GcodeRecommendedMode = "none";
  let recommendedPrinterId: string | null = null;

  if (top) {
    recommendedPrinterId = top.printerId;
    if (top.availability === "ready_now") {
      recommendedMode = "print_now";
    } else if (
      (top.availability === "needs_bed_confirm" ||
        top.availability === "bed_expired") &&
      top.queueLengthAhead === 0
    ) {
      recommendedMode = "print_now";
    } else if (detectedModel !== null) {
      recommendedMode = "enqueue_model";
    } else {
      recommendedMode = "enqueue_printer";
    }
  }

  return {
    detectedModel,
    detectedModelLabel,
    matches,
    recommendedMode,
    recommendedPrinterId,
  };
}
