import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GcodeAnalysis } from "@lapin/gcode";
import type {
  GcodeMetadata,
  PrinterPhysicalLimits,
  PrinterProfile,
  PrinterStatus,
  QueueItem,
} from "@lapin/shared";
import { computeBedConfirmExpiresAt } from "../../dist/core/bed-state.js";
import {
  doesQueueItemMatchPrinter,
  estimateQueueTimeline,
  evaluatePrinterQueueReadiness,
  findNextEligibleItemForPrinter,
  isQueueItemExpired,
  partitionExpiredQueueItems,
  rankPrintersForGcodeAnalysis,
  shouldBlockDirectPrintForQueue,
  sortActiveQueueItems,
  type QueuePrinterSnapshot,
} from "../../dist/core/queue-policy.js";
import { openDatabase } from "../../dist/db/database.js";
import { PrintersRepository } from "../../dist/db/printers.repo.js";
import { QueueRepository } from "../../dist/db/queue.repo.js";
import { UsersRepository } from "../../dist/db/users.repo.js";

const BASE_NOW_ISO = "2026-12-13T12:00:00.000Z";
const BASE_NOW_MS = Date.parse(BASE_NOW_ISO);

function makePrinter(overrides: Partial<PrinterProfile> = {}): PrinterProfile {
  return {
    id: "k1-a",
    name: "K1 Max A",
    model: "Creality K1 Max",
    adapterType: "mock",
    connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
    bedX: 300,
    bedY: 300,
    bedZ: 300,
    maxNozzleTemp: 300,
    maxBedTemp: 100,
    cameraUrl: null,
    bedState: "clear_confirmed",
    bedConfirmedBy: "John Doe",
    bedConfirmedAt: BASE_NOW_ISO,
    bedConfirmExpiresAt: "2026-12-14T12:00:00.000Z",
    maintenanceMode: false,
    queuePaused: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

function makeStatus(
  printerId: string,
  overrides: Partial<PrinterStatus> = {},
): PrinterStatus {
  return {
    printerId,
    state: "idle",
    temperatures: {
      nozzleCurrent: 26,
      nozzleTarget: 0,
      bedCurrent: 25,
      bedTarget: 0,
    },
    temperaturesAvailable: true,
    temperaturesUpdatedAt: BASE_NOW_ISO,
    progress: 0,
    currentFilename: null,
    printDurationSec: 0,
    estimatedTotalSec: null,
    message: null,
    updatedAt: BASE_NOW_ISO,
    ...overrides,
  };
}

function makeMetadata(overrides: Partial<GcodeMetadata> = {}): GcodeMetadata {
  return {
    slicer: "orcaslicer",
    printerModel: "Creality K1 Max",
    filamentType: "PLA",
    filamentGrams: 42,
    estimatedTimeSec: 1800,
    declaredBedX: 300,
    declaredBedY: 300,
    declaredBedZ: 300,
    maxNozzleTemp: 220,
    maxBedTemp: 60,
    bounds: { minX: 20, maxX: 140, minY: 20, maxY: 140, minZ: 0.2, maxZ: 40 },
    commandLines: 100,
    movementCommands: 80,
    totalLines: 120,
    hasEndCommand: true,
    thumbnail: null,
    ...overrides,
  };
}

function makeQueueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    id: "q-1",
    batchId: null,
    copyIndex: 1,
    copyTotal: 1,
    targetScope: "model",
    targetModel: "k1 max",
    targetModelLabel: "Creality K1 Max",
    targetPrinterId: null,
    modelUnknown: false,
    userId: "u-1",
    userDisplayName: "Jane Doe",
    filename: "suporte.gcode",
    sha256: "a".repeat(64),
    metadata: makeMetadata(),
    hasThumbnail: false,
    confirmWarnings: false,
    priority: "normal",
    sortOrder: 10,
    skipped: false,
    skipReason: null,
    note: null,
    status: "queued",
    sourceJobId: null,
    dispatchedPrinterId: null,
    dispatchedJobId: null,
    resolvedBy: null,
    resolvedReason: null,
    expiresAt: "2026-12-27T12:00:00.000Z",
    createdAt: BASE_NOW_ISO,
    updatedAt: BASE_NOW_ISO,
    ...overrides,
  };
}

describe("Q1 queue-policy pure rules & bed expiry", () => {
  it("computes bed confirmation expiration strictly from server TTL", () => {
    assert.equal(
      computeBedConfirmExpiresAt(
        {
          bedState: "clear_confirmed",
          bedConfirmedBy: "John",
          bedConfirmedAt: BASE_NOW_ISO,
        },
        24,
      ),
      "2026-12-14T12:00:00.000Z",
    );
    assert.equal(
      computeBedConfirmExpiresAt(
        {
          bedState: "clear_confirmed",
          bedConfirmedBy: "John",
          bedConfirmedAt: BASE_NOW_ISO,
        },
        0.5,
      ),
      "2026-12-13T12:30:00.000Z",
    );
    assert.equal(
      computeBedConfirmExpiresAt(
        {
          bedState: "unknown",
          bedConfirmedBy: null,
          bedConfirmedAt: null,
        },
        24,
      ),
      null,
    );
  });

  it("enforces explicit targetScope so deleted printer (targetPrinterId=null) or modelUnknown never falls into free pool (R2)", () => {
    const k1 = makePrinter({ id: "k1-a", model: "Creality K1 Max" });
    const k1b = makePrinter({ id: "k1-b", model: "Creality K1 Max" });
    const ender = makePrinter({ id: "ender-1", model: "Creality Ender-3 V2" });

    // Printer-locked item whose printer was deleted (`targetPrinterId: null`) MUST NOT match any printer
    const orphanedPrinterItem = makeQueueItem({
      targetScope: "printer",
      targetPrinterId: null,
      modelUnknown: true,
    });
    assert.equal(doesQueueItemMatchPrinter(orphanedPrinterItem, k1), false);
    assert.equal(doesQueueItemMatchPrinter(orphanedPrinterItem, k1b), false);

    // Model-pool item with `modelUnknown: true` MUST fail closed
    const illegalUnknownPoolItem = makeQueueItem({
      targetScope: "model",
      targetPrinterId: null,
      modelUnknown: true,
    });
    assert.equal(doesQueueItemMatchPrinter(illegalUnknownPoolItem, k1), false);

    // Printer-locked item matches only its exact printer (and rejects if admin edited model)
    const lockedToA = makeQueueItem({
      targetScope: "printer",
      targetPrinterId: "k1-a",
      modelUnknown: false,
    });
    assert.equal(doesQueueItemMatchPrinter(lockedToA, k1), true);
    assert.equal(doesQueueItemMatchPrinter(lockedToA, k1b), false);
    assert.equal(
      doesQueueItemMatchPrinter(
        lockedToA,
        makePrinter({ id: "k1-a", model: "Creality Ender-3 V2" }),
      ),
      false,
    );

    // Model-pool item matches any printer of same normalized model
    const poolItem = makeQueueItem({ targetScope: "model", targetModel: "k1 max" });
    assert.equal(doesQueueItemMatchPrinter(poolItem, k1), true);
    assert.equal(doesQueueItemMatchPrinter(poolItem, k1b), true);
    assert.equal(doesQueueItemMatchPrinter(poolItem, ender), false);
  });

  it("orders strictly by skipped ASC, sortOrder ASC, createdAt ASC (urgent does not break drag order)", () => {
    const ordered = sortActiveQueueItems([
      makeQueueItem({ id: "q3", sortOrder: 30, priority: "urgent", skipped: false }),
      makeQueueItem({ id: "q1", sortOrder: 10, priority: "normal", skipped: false }),
      makeQueueItem({ id: "q2", sortOrder: 5, priority: "urgent", skipped: true }),
    ]);
    assert.deepEqual(
      ordered.map((x) => x.id),
      ["q1", "q3", "q2"],
    );
  });

  it("never reports a printer with expired bed confirmation as ready for queue start (Astra 3.2)", () => {
    const expiredPrinter = makePrinter({
      bedState: "clear_confirmed",
      bedConfirmedAt: "2026-12-12T10:00:00.000Z", // 26h before BASE_NOW_ISO
    });
    const status = makeStatus(expiredPrinter.id, { state: "idle" });

    const readiness = evaluatePrinterQueueReadiness(
      expiredPrinter,
      status,
      false,
      BASE_NOW_MS,
      24,
    );
    assert.deepEqual(readiness, { ready: false, blockedReason: "bed_expired" });

    const timeline = estimateQueueTimeline(
      [makeQueueItem({ id: "q1" })],
      [{ profile: expiredPrinter, status, hasActiveJob: false }],
      BASE_NOW_MS,
      24,
    );
    assert.equal(timeline.nextByPrinterId[expiredPrinter.id]?.canStartNow, false);
    assert.equal(
      timeline.nextByPrinterId[expiredPrinter.id]?.blockedReason,
      "bed_expired",
    );
    assert.deepEqual(timeline.modelSummaries[0]?.readyPrinterIds, []);
  });

  it("fixes evaluatePrinterQueueReadiness precedence (queue_paused before offline/error) and exact TTL boundary", () => {
    const exactTtlMs = BASE_NOW_MS + 24 * 3600 * 1000;
    const unconfirmed = { bedState: "unknown", bedConfirmedBy: null, bedConfirmedAt: null } as const;

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter({ ...unconfirmed, maintenanceMode: true, queuePaused: true }),
        makeStatus("k1-a", { state: "offline" }),
        true,
        exactTtlMs + 1,
        24,
      ),
      { ready: false, blockedReason: "maintenance" },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter({ ...unconfirmed, queuePaused: true }),
        makeStatus("k1-a", { state: "offline" }),
        true,
        exactTtlMs + 1,
        24,
      ),
      { ready: false, blockedReason: "queue_paused" },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter({ ...unconfirmed, queuePaused: true }),
        makeStatus("k1-a", { state: "error" }),
        true,
        exactTtlMs + 1,
        24,
      ),
      { ready: false, blockedReason: "queue_paused" },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter({ ...unconfirmed }),
        makeStatus("k1-a", { state: "offline" }),
        true,
        exactTtlMs + 1,
        24,
      ),
      { ready: false, blockedReason: "offline" },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter({ ...unconfirmed }),
        makeStatus("k1-a", { state: "error" }),
        true,
        exactTtlMs + 1,
        24,
      ),
      { ready: false, blockedReason: "error" },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter({ ...unconfirmed }),
        makeStatus("k1-a", { state: "idle" }),
        true,
        exactTtlMs + 1,
        24,
      ),
      { ready: false, blockedReason: "busy" },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter({ bedState: "printing" }),
        makeStatus("k1-a", { state: "idle" }),
        false,
        exactTtlMs,
        24,
      ),
      { ready: false, blockedReason: "bed_not_confirmed" },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter(),
        makeStatus("k1-a", { state: "idle" }),
        false,
        exactTtlMs,
        24,
      ),
      { ready: true, blockedReason: null },
    );

    assert.deepEqual(
      evaluatePrinterQueueReadiness(
        makePrinter(),
        makeStatus("k1-a", { state: "idle" }),
        false,
        exactTtlMs + 1,
        24,
      ),
      { ready: false, blockedReason: "bed_expired" },
    );
  });

  it("propagates etaIsLowerBound when a printer is paused or an item lacks estimatedTimeSec (R8)", () => {
    const k1Paused = makePrinter({ id: "k1-a" });
    const pausedStatus = makeStatus("k1-a", {
      state: "paused",
      printDurationSec: 300,
      estimatedTotalSec: 900,
    });
    const timelinePaused = estimateQueueTimeline(
      [
        makeQueueItem({
          id: "q1",
          sortOrder: 10,
          metadata: makeMetadata({ estimatedTimeSec: 1200 }),
        }),
      ],
      [{ profile: k1Paused, status: pausedStatus, hasActiveJob: true }],
      BASE_NOW_MS,
      24,
    );
    assert.equal(timelinePaused.items[0]?.estimatedStartInSec, 600);
    assert.equal(timelinePaused.items[0]?.estimatedFinishInSec, 1800);
    assert.equal(timelinePaused.items[0]?.etaIsLowerBound, true);
    assert.equal(timelinePaused.modelSummaries[0]?.etaIsLowerBound, true);

    const k1Idle = makePrinter({ id: "k1-b" });
    const idleStatus = makeStatus("k1-b", { state: "idle" });
    const timelineNoEst = estimateQueueTimeline(
      [
        makeQueueItem({
          id: "q1",
          sortOrder: 10,
          metadata: makeMetadata({ estimatedTimeSec: null }),
        }),
        makeQueueItem({
          id: "q2",
          sortOrder: 20,
          metadata: makeMetadata({ estimatedTimeSec: 600 }),
        }),
      ],
      [{ profile: k1Idle, status: idleStatus, hasActiveJob: false }],
      BASE_NOW_MS,
      24,
    );
    assert.equal(timelineNoEst.items[0]?.estimatedDurationSec, null);
    assert.equal(timelineNoEst.items[0]?.estimatedFinishInSec, null);
    assert.equal(timelineNoEst.items[0]?.etaIsLowerBound, true);
    assert.equal(timelineNoEst.items[1]?.etaIsLowerBound, true);
  });

  it("blocks direct print when compatible queue has items and forbids member overrideQueue (R5)", () => {
    const k1 = makePrinter();
    const items = [makeQueueItem({ id: "q1" })];

    const blockedMember = shouldBlockDirectPrintForQueue({
      printer: k1,
      activeQueueItems: items,
      overrideQueue: false,
      actorIsAdmin: false,
    });
    assert.equal(blockedMember.blocked, true);
    assert.equal(blockedMember.code, "QUEUE_NOT_HEAD");

    const forbiddenMemberOverride = shouldBlockDirectPrintForQueue({
      printer: k1,
      activeQueueItems: items,
      overrideQueue: true,
      actorIsAdmin: false,
    });
    assert.equal(forbiddenMemberOverride.blocked, true);
    assert.equal(forbiddenMemberOverride.code, "FORBIDDEN");

    const allowedAdminOverride = shouldBlockDirectPrintForQueue({
      printer: k1,
      activeQueueItems: items,
      overrideQueue: true,
      actorIsAdmin: true,
    });
    assert.equal(allowedAdminOverride.blocked, false);

    assert.equal(findNextEligibleItemForPrinter(items, k1)?.id, "q1");
  });

  it("ranks printers by lowest ETA and distinguishes bed_expired vs ready_now", () => {
    const k1Expired = makePrinter({
      id: "k1-expired",
      name: "K1 Expired",
      bedConfirmedAt: "2026-12-12T10:00:00.000Z",
    });
    const k1Busy = makePrinter({ id: "k1-busy", name: "K1 Busy" });
    const k1Ready = makePrinter({ id: "k1-ready", name: "K1 Ready" });
    const ender = makePrinter({
      id: "ender",
      name: "Ender-3 V2",
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
    });

    const analysis: GcodeAnalysis = {
      sha256: "b".repeat(64),
      sizeBytes: 2048,
      isBinary: false,
      dangerousCommands: [],
      metadata: makeMetadata(),
    };

    const ranked = rankPrintersForGcodeAnalysis(
      analysis,
      [
        { profile: ender, status: makeStatus("ender") },
        {
          profile: k1Busy,
          status: makeStatus("k1-busy", {
            state: "printing",
            printDurationSec: 100,
            estimatedTotalSec: 1000,
          }),
          hasActiveJob: true,
        },
        { profile: k1Expired, status: makeStatus("k1-expired") },
        { profile: k1Ready, status: makeStatus("k1-ready") },
      ],
      [],
      BASE_NOW_MS,
      24,
    );

    assert.deepEqual(
      ranked.matches.map((m) => [m.printerId, m.availability]),
      [
        ["k1-ready", "ready_now"],
        ["k1-expired", "bed_expired"],
        ["k1-busy", "busy"],
        ["ender", "incompatible"],
      ],
    );
    assert.equal(ranked.recommendedMode, "print_now");
    assert.equal(ranked.recommendedPrinterId, "k1-ready");
  });

  it("A04: excludes physically or thermally incompatible printers of the same model from eligibility, nextByPrinterId, timeline, and direct-print blocking", () => {
    const k1Full = makePrinter({
      id: "k1-full",
      name: "K1 Max Full",
      bedX: 300,
      bedY: 300,
      bedZ: 300,
      maxNozzleTemp: 300,
      maxBedTemp: 100,
    });
    const k1Small = makePrinter({
      id: "k1-small",
      name: "K1 Max 100x100",
      bedX: 100,
      bedY: 100,
      bedZ: 100,
      maxNozzleTemp: 240,
      maxBedTemp: 80,
    });

    const bigItem = makeQueueItem({
      id: "q-big",
      sortOrder: 10,
      filename: "peca-140mm.gcode",
      metadata: makeMetadata({
        bounds: { minX: 10, maxX: 140, minY: 10, maxY: 140, minZ: 0.2, maxZ: 20 },
        maxNozzleTemp: 220,
        maxBedTemp: 60,
        estimatedTimeSec: 1800,
      }),
    });
    const hotItem = makeQueueItem({
      id: "q-hot",
      sortOrder: 15,
      filename: "peca-abs-260c.gcode",
      metadata: makeMetadata({
        bounds: { minX: 10, maxX: 80, minY: 10, maxY: 80, minZ: 0.2, maxZ: 20 },
        maxNozzleTemp: 260,
        maxBedTemp: 95,
        estimatedTimeSec: 1200,
      }),
    });
    const smallItem = makeQueueItem({
      id: "q-small",
      sortOrder: 20,
      filename: "peca-80mm.gcode",
      metadata: makeMetadata({
        bounds: { minX: 10, maxX: 80, minY: 10, maxY: 80, minZ: 0.2, maxZ: 20 },
        maxNozzleTemp: 215,
        maxBedTemp: 60,
        estimatedTimeSec: 900,
      }),
    });

    assert.equal(doesQueueItemMatchPrinter(bigItem, k1Full), true);
    assert.equal(doesQueueItemMatchPrinter(bigItem, k1Small), false);
    assert.equal(doesQueueItemMatchPrinter(hotItem, k1Full), true);
    assert.equal(doesQueueItemMatchPrinter(hotItem, k1Small), false);
    assert.equal(doesQueueItemMatchPrinter(smallItem, k1Small), true);

    // When ONLY bigItem is queued, k1Small has NO eligible item and is NOT blocked for direct print
    const onlyBigTimeline = estimateQueueTimeline(
      [bigItem],
      [
        { profile: k1Full, status: makeStatus("k1-full", { state: "printing", estimatedTotalSec: 3600, printDurationSec: 600 }), hasActiveJob: true },
        { profile: k1Small, status: makeStatus("k1-small") },
      ],
      BASE_NOW_MS,
      24,
    );
    assert.equal(onlyBigTimeline.nextByPrinterId["k1-small"], null);
    assert.equal(
      onlyBigTimeline.items[0]?.assignedPrinterId,
      "k1-full",
      "140mm item must never be assigned to the 100x100 K1 Max slot",
    );
    assert.equal(
      shouldBlockDirectPrintForQueue({
        printer: k1Small,
        activeQueueItems: [bigItem],
        overrideQueue: false,
        actorIsAdmin: false,
      }).blocked,
      false,
    );

    // When bigItem + hotItem + smallItem are queued, k1Small sees smallItem directly as next!
    const multiTimeline = estimateQueueTimeline(
      [bigItem, hotItem, smallItem],
      [
        { profile: k1Full, status: makeStatus("k1-full") },
        { profile: k1Small, status: makeStatus("k1-small") },
      ],
      BASE_NOW_MS,
      24,
    );
    assert.equal(multiTimeline.nextByPrinterId["k1-small"]?.itemId, "q-small");
    assert.equal(multiTimeline.nextByPrinterId["k1-small"]?.eligibleCount, 1);
    assert.equal(multiTimeline.nextByPrinterId["k1-full"]?.itemId, "q-big");
    assert.equal(multiTimeline.nextByPrinterId["k1-full"]?.eligibleCount, 3);
  });

  it("compares an item with the printer limits only when all five are present", () => {
    // The item breaks every limit, so the ones left would still refuse it.
    const item = makeQueueItem({
      metadata: makeMetadata({
        bounds: { minX: 10, maxX: 140, minY: 10, maxY: 140, minZ: 0.2, maxZ: 140 },
        maxNozzleTemp: 260,
        maxBedTemp: 95,
      }),
    });
    const printer = { id: "k1-small", model: "Creality K1 Max" };
    const limits = { bedX: 100, bedY: 100, bedZ: 100, maxNozzleTemp: 240, maxBedTemp: 80 };

    for (const missing of ["bedX", "bedY", "bedZ", "maxNozzleTemp", "maxBedTemp"] as const) {
      const partial: Partial<PrinterPhysicalLimits> = { ...limits };
      delete partial[missing];
      assert.equal(doesQueueItemMatchPrinter(item, { ...printer, ...partial }), true, missing);
    }
    assert.equal(doesQueueItemMatchPrinter(item, { ...printer, ...limits }), false);
    assert.equal(
      doesQueueItemMatchPrinter({ ...item, metadata: null }, { ...printer, ...limits }),
      true,
    );
  });

  it("M05: distinguishes unknown duration on an idle printer from an actually paused printer", () => {
    const k1 = makePrinter({ id: "k1-m05" });
    const unknownDurItem = makeQueueItem({
      id: "q-unknown-dur",
      sortOrder: 10,
      metadata: makeMetadata({ estimatedTimeSec: null }),
    });
    const secondItem = makeQueueItem({
      id: "q-second",
      sortOrder: 20,
      metadata: makeMetadata({ estimatedTimeSec: 1800 }),
    });

    const idleTimeline = estimateQueueTimeline(
      [unknownDurItem, secondItem],
      [{ profile: k1, status: makeStatus("k1-m05", { state: "idle" }) }],
      BASE_NOW_MS,
      24,
    );
    const first = idleTimeline.items[0] as unknown as Record<string, unknown>;
    const second = idleTimeline.items[1] as unknown as Record<string, unknown>;
    assert.equal(first["estimatedStartInSec"], 0);
    assert.equal(first["etaIsLowerBound"], true);
    assert.equal(first["startWaitingForResume"], false);
    assert.equal(first["startIsLowerBound"], false);
    assert.equal(second["startWaitingForResume"], false);
    assert.equal(second["startIsLowerBound"], true);

    const pausedTimeline = estimateQueueTimeline(
      [secondItem],
      [
        {
          profile: k1,
          status: makeStatus("k1-m05", {
            state: "paused",
            estimatedTotalSec: null,
          }),
          hasActiveJob: true,
        },
      ],
      BASE_NOW_MS,
      24,
    );
    const pausedFirst = pausedTimeline.items[0] as unknown as Record<string, unknown>;
    assert.equal(pausedFirst["startWaitingForResume"], true);
    assert.equal(pausedFirst["startIsLowerBound"], true);
  });
});

describe("queue forecast across a fleet", () => {
  const forecast = (items: QueueItem[], printers: QueuePrinterSnapshot[]) =>
    estimateQueueTimeline(items, printers, BASE_NOW_MS, 24);
  const printerWith = (
    id: string,
    profile: Partial<PrinterProfile> = {},
    status: Partial<PrinterStatus> = {},
    hasActiveJob = false,
  ): QueuePrinterSnapshot => ({
    profile: makePrinter({ id, ...profile }),
    status: makeStatus(id, status),
    hasActiveJob,
  });
  const pinnedTo = (targetPrinterId: string) => ({
    targetScope: "printer" as const,
    targetPrinterId,
  });
  const lasting = (estimatedTimeSec: number) => makeMetadata({ estimatedTimeSec });
  const plan = ({ items }: ReturnType<typeof forecast>) =>
    items.map((item) => [
      item.id,
      item.assignedPrinterId,
      item.estimatedStartInSec,
      item.estimatedFinishInSec,
      item.etaIsLowerBound,
    ]);

  it("plans work only on printers that can take it and says why the others cannot start", () => {
    // The ready printer comes last, so any other one let in would win the tie at zero seconds.
    const result = forecast(
      [
        makeQueueItem({ id: "any", sortOrder: 1 }),
        makeQueueItem({ id: "pinned", sortOrder: 2, ...pinnedTo("paused") }),
        makeQueueItem({ id: "orphan", sortOrder: 3, ...pinnedTo("deleted") }),
        makeQueueItem({ id: "skipped", sortOrder: 4, ...pinnedTo("paused"), skipped: true }),
      ],
      [
        printerWith("offline", {}, { state: "offline" }),
        printerWith("error", {}, { state: "error" }),
        printerWith("paused", { queuePaused: true }),
        printerWith("maintenance", { maintenanceMode: true }),
        printerWith("printing", {}, { state: "printing", estimatedTotalSec: 600 }),
        printerWith("ready"),
      ],
    );

    assert.deepEqual(plan(result), [
      ["any", "ready", 0, 1800, false],
      ["pinned", null, null, null, false],
      ["orphan", null, null, null, false],
      ["skipped", null, null, null, false],
    ]);
    assert.deepEqual(
      result.items.map((item) => [item.noActiveCompatiblePrinters, item.printerMissing]),
      [
        [false, false],
        [true, false],
        [true, true],
        [true, false],
      ],
    );
    assert.deepEqual(
      Object.values(result.nextByPrinterId).map((next) => [next?.printerId, next?.blockedReason]),
      [
        ["offline", "offline"],
        ["error", "error"],
        ["paused", "queue_paused"],
        ["maintenance", "maintenance"],
        ["printing", "busy"],
        ["ready", null],
      ],
    );
    const [summary] = result.modelSummaries;
    assert.equal(summary?.activePrinterCount, 2);
    assert.equal(summary?.pausedPrinterCount, 1);
    assert.deepEqual(summary?.readyPrinterIds, ["ready"]);
    assert.equal(summary?.etaIsLowerBound, true);
  });

  it("gives each item to the printer that is free first and ends with the last one to finish", () => {
    const result = forecast(
      [
        makeQueueItem({ id: "long", sortOrder: 1, metadata: lasting(3000) }),
        makeQueueItem({ id: "pinned", sortOrder: 2, ...pinnedTo("b"), metadata: lasting(900) }),
        makeQueueItem({ id: "third", sortOrder: 3, metadata: lasting(900) }),
        // Same place as the third, so the older one goes first.
        makeQueueItem({
          id: "fourth",
          sortOrder: 3,
          createdAt: "2026-12-13T12:00:01.000Z",
          metadata: lasting(300),
        }),
      ],
      [
        printerWith("a"),
        printerWith("b"),
        printerWith("c", {}, { state: "heating", estimatedTotalSec: 1000, printDurationSec: 400 }),
      ],
    );

    assert.deepEqual(plan(result), [
      ["long", "a", 0, 3000, false],
      ["pinned", "b", 0, 900, false],
      ["third", "c", 600, 1500, false],
      ["fourth", "b", 900, 1200, false],
    ]);
    assert.equal(result.modelSummaries[0]?.totalRemainingSec, 3000);
    assert.equal(result.modelSummaries[0]?.etaIsLowerBound, false);
  });

  it("marks a time as a minimum only behind something of unknown duration", () => {
    const result = forecast(
      [
        makeQueueItem({ id: "before", sortOrder: 1, ...pinnedTo("a"), metadata: lasting(600) }),
        makeQueueItem({ id: "unknown", sortOrder: 2, ...pinnedTo("a"), metadata: lasting(0) }),
        makeQueueItem({ id: "after", sortOrder: 3, ...pinnedTo("a"), metadata: lasting(300) }),
        makeQueueItem({ id: "starting", sortOrder: 4, ...pinnedTo("b"), metadata: lasting(300) }),
        makeQueueItem({ id: "printing", sortOrder: 5, ...pinnedTo("c"), metadata: lasting(300) }),
      ],
      [
        printerWith("a"),
        // The Hub already started a job here, but the printer still answers idle.
        printerWith("b", {}, {}, true),
        printerWith("c", {}, { state: "printing" }),
      ],
    );

    assert.deepEqual(plan(result), [
      ["before", "a", 0, 600, false],
      ["unknown", "a", 600, null, true],
      ["after", "a", 600, 900, true],
      ["starting", "b", 0, 300, true],
      ["printing", "c", 0, 300, true],
    ]);
  });

  it("counts each model apart and keeps skipped items out of the plan", () => {
    const ender = {
      targetModel: "ender 3 v2",
      targetModelLabel: "Creality Ender-3 V2",
      metadata: makeMetadata({ printerModel: "Creality Ender-3 V2" }),
    };
    const result = forecast(
      [
        makeQueueItem({ id: "k1-skipped", sortOrder: 1, skipped: true }),
        makeQueueItem({ id: "k1-first", sortOrder: 2 }),
        makeQueueItem({ id: "ender-first", sortOrder: 3, ...ender }),
        makeQueueItem({ id: "k1-second", sortOrder: 4 }),
      ],
      [
        printerWith("k1"),
        // Ready, but every file in the queue needs a hotter nozzle.
        printerWith("k1-limited", { maxNozzleTemp: 200 }),
        printerWith("ender", { model: "Creality Ender-3 V2" }),
      ],
    );

    assert.deepEqual(
      result.items.map((item) => [item.id, item.positionInModel, item.noActiveCompatiblePrinters]),
      [
        ["k1-first", 1, false],
        ["ender-first", 1, false],
        ["k1-second", 2, false],
        ["k1-skipped", null, false],
      ],
    );
    assert.deepEqual(
      result.modelSummaries.map((model) => [
        model.targetModel,
        model.activeCount,
        model.eligibleCount,
        model.skippedCount,
        model.totalRemainingSec,
        model.readyPrinterIds,
      ]),
      [
        ["k1 max", 3, 2, 1, 3600, ["k1"]],
        ["ender 3 v2", 1, 1, 0, 1800, ["ender"]],
      ],
    );
    assert.equal(result.nextByPrinterId["k1"]?.eligibleCount, 2);
    assert.equal(result.nextByPrinterId["k1-limited"], null);
  });

  it("accepts a file at the exact temperature limit and refuses one degree above", () => {
    const printer = makePrinter({ maxNozzleTemp: 300, maxBedTemp: 100 });
    for (const [maxNozzleTemp, maxBedTemp, fits] of [
      [300, 100, true],
      [301, 100, false],
      [300, 101, false],
    ] as const) {
      const item = makeQueueItem({ metadata: makeMetadata({ maxNozzleTemp, maxBedTemp }) });
      assert.equal(doesQueueItemMatchPrinter(item, printer), fits, `${maxNozzleTemp}/${maxBedTemp}`);
    }
  });

  describe("printers ranked for an uploaded file", () => {
    const rank = (
      printers: QueuePrinterSnapshot[],
      queue: QueueItem[] = [],
      metadata: Partial<GcodeMetadata> = {},
    ) => {
      const file: GcodeAnalysis = {
        sha256: "b".repeat(64),
        sizeBytes: 2048,
        isBinary: false,
        dangerousCommands: [],
        metadata: makeMetadata(metadata),
      };
      return rankPrintersForGcodeAnalysis(file, printers, queue, BASE_NOW_MS, 24);
    };
    const unconfirmed = { bedState: "unknown", bedConfirmedBy: null, bedConfirmedAt: null } as const;

    it("suggests the first printer that fits, which may still need its bed confirmed", () => {
      // The names go against the expected order, so a tie between two groups would show. Only
      // the three printers that cannot work are really tied. The one that is printing has no
      // estimate, so its wait does not keep it behind the free ones either.
      const fleet = [
        printerWith("low-limit", { name: "A", maxNozzleTemp: 200 }),
        printerWith("offline", { name: "D" }, { state: "offline" }),
        printerWith("maintenance", { name: "C", maintenanceMode: true }),
        printerWith("error", { name: "B" }, { state: "error" }),
        printerWith("paused", { name: "E", queuePaused: true }),
        printerWith("printing", { name: "F" }, { state: "printing" }),
        printerWith("expired", { name: "G", bedConfirmedAt: "2026-12-12T10:00:00.000Z" }),
        printerWith("unconfirmed", { name: "H", ...unconfirmed }),
        printerWith("ready", { name: "I" }),
      ];

      // Takes the first printer away each time, to see what is suggested without it.
      const suggested = [];
      let left = fleet;
      while (left.length > 0) {
        const { matches, recommendedMode, recommendedPrinterId } = rank(left);
        const first = matches[0]!;
        assert.equal(recommendedPrinterId, first.compatible ? first.printerId : null);
        suggested.push([
          first.printerId,
          first.availability,
          first.etaIsLowerBound ? "unknown" : first.estimatedStartInSec,
          first.canPrintNow,
          first.canEnqueue,
          recommendedMode,
        ]);
        left = left.filter(({ profile }) => profile.id !== first.printerId);
      }

      assert.deepEqual(suggested, [
        ["ready", "ready_now", 0, true, true, "print_now"],
        ["unconfirmed", "needs_bed_confirm", 0, false, true, "print_now"],
        ["expired", "bed_expired", 0, false, true, "print_now"],
        ["printing", "busy", "unknown", false, true, "enqueue_model"],
        ["paused", "queue_paused", null, false, true, "enqueue_model"],
        ["error", "error", null, false, true, "enqueue_model"],
        ["maintenance", "maintenance", null, false, true, "enqueue_model"],
        ["offline", "offline", null, false, true, "enqueue_model"],
        ["low-limit", "incompatible", null, false, false, "none"],
      ]);
      assert.deepEqual(
        rank(fleet).matches.map((match) => match.printerId),
        suggested.map(([printerId]) => printerId),
      );
    });

    it("orders the printers that have to wait by when each one is free, then by name", () => {
      const waits = ({ matches }: ReturnType<typeof rank>) =>
        matches.map((match) => [
          match.printerName,
          match.availability,
          match.estimatedStartInSec,
          match.etaIsLowerBound,
          match.queueLengthAhead,
        ]);
      const result = rank(
        [
          printerWith("1", { name: "Bench A" }),
          printerWith("2", { name: "Bench B" }, { state: "printing", estimatedTotalSec: 600 }),
          printerWith("3", { name: "Bench D" }, { state: "printing", estimatedTotalSec: 300 }),
          printerWith("4", { name: "Bench C" }, { state: "printing", estimatedTotalSec: 900 }),
        ],
        // Only sortOrder says who goes first. By then, Bench D is the one that is free first for
        // the piece that any of them can take.
        [
          makeQueueItem({ id: "any", sortOrder: 4, metadata: lasting(600) }),
          makeQueueItem({ id: "skipped", sortOrder: 5, ...pinnedTo("3"), skipped: true }),
          makeQueueItem({ id: "for-b", sortOrder: 3, ...pinnedTo("2"), metadata: lasting(900) }),
          makeQueueItem({ id: "other-model", sortOrder: 1, targetModel: "ender 3 v2" }),
          makeQueueItem({ id: "for-a", sortOrder: 2, ...pinnedTo("1"), metadata: lasting(1200) }),
        ],
      );

      assert.deepEqual(waits(result), [
        ["Bench C", "busy", 900, false, 1],
        ["Bench D", "busy", 900, false, 1],
        ["Bench A", "queued_ahead", 1200, false, 2],
        ["Bench B", "busy", 1500, false, 2],
      ]);
      assert.deepEqual([result.recommendedMode, result.recommendedPrinterId], ["enqueue_model", "4"]);

      // A piece on its way to a printer has left the queue, but that printer still has to make it.
      const sending = rank(
        [printerWith("other", { name: "Other" }), printerWith("target", { name: "Target" }, {}, true)],
        [
          makeQueueItem({
            id: "sending",
            sortOrder: 1,
            ...pinnedTo("target"),
            status: "dispatching",
            dispatchedPrinterId: "target",
            metadata: lasting(900),
          }),
          makeQueueItem({ id: "waiting", sortOrder: 2, ...pinnedTo("other"), metadata: lasting(600) }),
        ],
      );
      assert.deepEqual(waits(sending), [
        ["Other", "queued_ahead", 600, false, 1],
        ["Target", "busy", 900, true, 0],
      ]);
    });

    it("gives the wait as a minimum behind something of unknown duration", () => {
      const { matches } = rank(
        [
          printerWith("free"),
          printerWith("no-estimate", {}, { state: "printing" }),
          printerWith("paused", {}, { state: "paused", estimatedTotalSec: 500 }),
          printerWith("printing", {}, { state: "printing", estimatedTotalSec: 600 }),
        ],
        [
          makeQueueItem({ id: "unknown", sortOrder: 1, ...pinnedTo("free"), metadata: lasting(0) }),
          makeQueueItem({ id: "after", sortOrder: 2, ...pinnedTo("free") }),
        ],
      );

      // By printer, because this is not about the order.
      assert.deepEqual(
        Object.fromEntries(matches.map((match) => [match.printerId, match.etaIsLowerBound])),
        { free: true, "no-estimate": true, paused: true, printing: false },
      );
    });

    it("shows the reason that comes first when a printer has several", () => {
      // None has a confirmed bed, and a piece in the queue is waiting for all of them.
      const paused = { ...unconfirmed, queuePaused: true };
      const maintenance = { ...paused, maintenanceMode: true };
      const { matches } = rank(
        [
          printerWith("low-limit-maintenance", { ...maintenance, maxNozzleTemp: 200 }, { state: "offline" }),
          printerWith("maintenance-offline", maintenance, { state: "offline" }),
          printerWith("maintenance-error", maintenance, { state: "error" }),
          printerWith("offline-paused", paused, { state: "offline" }),
          printerWith("error-paused", paused, { state: "error" }),
          printerWith("paused-printing", paused, { state: "printing" }),
          // The Hub already started a job here, but the printer still answers idle.
          printerWith("started-queued", unconfirmed, {}, true),
          printerWith("queued-unconfirmed", unconfirmed),
        ],
        [makeQueueItem()],
      );

      assert.deepEqual(
        Object.fromEntries(matches.map((match) => [match.printerId, match.availability])),
        {
          "low-limit-maintenance": "incompatible",
          "maintenance-offline": "maintenance",
          "maintenance-error": "maintenance",
          "offline-paused": "offline",
          "error-paused": "error",
          "paused-printing": "queue_paused",
          "started-queued": "busy",
          "queued-unconfirmed": "queued_ahead",
        },
      );
    });

    it("suggests the queue of the model, or of one printer when the file names no model", () => {
      const printers = [
        printerWith("k1"),
        printerWith(
          "ender",
          { name: "Ender-3 V2", model: "Creality Ender-3 V2" },
          { state: "printing", estimatedTotalSec: 600 },
        ),
      ];
      const suggestionFor = (printerModel: string | null) => {
        // The piece in the queue is for the K1, so it does not delay the Ender.
        const result = rank(printers, [makeQueueItem()], { printerModel });
        return [
          result.detectedModel,
          result.detectedModelLabel,
          result.matches.map((match) => [match.printerId, match.compatible]),
          result.recommendedMode,
          result.recommendedPrinterId,
        ];
      };

      assert.deepEqual(suggestionFor("Creality K1 Max 0.4 nozzle"), [
        "k1 max",
        "Creality K1 Max 0.4 nozzle",
        [["k1", true], ["ender", false]],
        "enqueue_model",
        "k1",
      ]);
      assert.deepEqual(suggestionFor(null), [
        null,
        null,
        [["ender", true], ["k1", true]],
        "enqueue_printer",
        "ender",
      ]);
      assert.deepEqual(suggestionFor("Prusa MK4"), [
        "mk4",
        "Prusa MK4",
        [["ender", false], ["k1", false]],
        "none",
        null,
      ]);
    });

    it("keeps a confirmed bed ready at exact TTL and marks it expired 1 ms later", () => {
      const exactTtlMs = BASE_NOW_MS + 24 * 3600 * 1000;
      const file: GcodeAnalysis = {
        sha256: "b".repeat(64),
        sizeBytes: 2048,
        isBinary: false,
        dangerousCommands: [],
        metadata: makeMetadata(),
      };
      const printers = [printerWith("k1")];

      const atTtl = rankPrintersForGcodeAnalysis(file, printers, [], exactTtlMs, 24);
      assert.equal(atTtl.matches[0]?.availability, "ready_now");
      assert.equal(atTtl.matches[0]?.canPrintNow, true);

      const afterTtl = rankPrintersForGcodeAnalysis(file, printers, [], exactTtlMs + 1, 24);
      assert.equal(afterTtl.matches[0]?.availability, "bed_expired");
      assert.equal(afterTtl.matches[0]?.canPrintNow, false);
    });
  });
});

describe("Q1 Migration 005 & QueueRepository SQLite invariants", () => {
  it("applies migration 005, manages copies, promote, reorder, claim/revert/dispatch, expiry, and ON DELETE SET NULL safely", () => {
    const db = openDatabase(":memory:");
    try {
      const usersRepo = new UsersRepository(db);
      const printersRepo = new PrintersRepository(db);
      const queueRepo = new QueueRepository(db);

      const user = usersRepo.create({
        username: "jane.doe",
        displayName: "Jane Doe",
        passwordHash: "scrypt:mock",
        role: "member",
      });

      const printer = printersRepo.create(
        {
          name: "K1 Max 01",
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
          cameraUrl: null,
          maintenanceMode: false,
        },
        "p-k1-1",
      );

      assert.equal(printer.queuePaused, false);
      const paused = printersRepo.updateQueuePaused(printer.id, true);
      assert.equal(paused?.queuePaused, true);
      printersRepo.updateQueuePaused(printer.id, false);

      const batch = queueRepo.createBatch({
        copies: 3,
        targetScope: "model",
        targetModel: "k1 max",
        targetModelLabel: "Creality K1 Max",
        targetPrinterId: null,
        modelUnknown: false,
        userId: user.id,
        userDisplayName: user.displayName,
        filename: "peca.gcode",
        sha256: "c".repeat(64),
        filePath: "/tmp/c.gcode",
        metadata: makeMetadata(),
        hasThumbnail: false,
        confirmWarnings: false,
        note: "PLA cinza",
        expiresAt: "2026-12-27T12:00:00.000Z",
        nowIso: BASE_NOW_ISO,
      });

      assert.equal(batch.length, 3);
      assert.ok(batch[0]!.batchId);
      assert.equal(batch[0]!.copyIndex, 1);
      assert.equal(batch[2]!.copyIndex, 3);
      assert.equal(batch[2]!.copyTotal, 3);
      assert.equal(queueRepo.hasActiveSha256("c".repeat(64)), true);

      // Promote item 3 to top
      const promoted = queueRepo.promoteToTop(batch[2]!.id);
      assert.ok(promoted && promoted.sortOrder < batch[0]!.sortOrder);

      // Reorder explicitly and preserve concurrent item appended afterwards
      const extra = queueRepo.createBatch({
        copies: 1,
        targetScope: "model",
        targetModel: "k1 max",
        targetModelLabel: "Creality K1 Max",
        targetPrinterId: null,
        modelUnknown: false,
        userId: user.id,
        userDisplayName: user.displayName,
        filename: "nova.gcode",
        sha256: "d".repeat(64),
        filePath: "/tmp/d.gcode",
        metadata: makeMetadata(),
        hasThumbnail: false,
        confirmWarnings: false,
        expiresAt: "2026-12-13T11:00:00.000Z", // already expired relative to BASE_NOW_ISO
        nowIso: BASE_NOW_ISO,
      })[0]!;

      const reordered = queueRepo.reorderModel("k1 max", [
        batch[1]!.id,
        batch[0]!.id,
        batch[2]!.id,
      ]);
      // Concurrent `extra` item not in `orderedIds` is preserved at the end!
      assert.deepEqual(
        reordered.map((x) => x.id),
        [batch[1]!.id, batch[0]!.id, batch[2]!.id, extra.id],
      );

      // Expire stale items
      const expired = queueRepo.expireStaleItems(BASE_NOW_ISO);
      assert.deepEqual(
        expired.map((x) => x.id),
        [extra.id],
      );
      assert.equal(queueRepo.hasActiveSha256("d".repeat(64)), false);

      // Claim for dispatch -> second concurrent claim returns null -> deterministic revert restores queued;
      // crash with dispatched_job_id recorded settles fail-closed to dispatched on startup
      db.prepare(
        `INSERT INTO jobs (id, printer_id, printer_name, user_id, user_display_name, filename, sha256, file_path, state, has_thumbnail, created_at)
         VALUES (?, ?, ?, ?, ?, 'suporte.gcode', ?, '/tmp/a.gcode', 'starting', 0, ?)`,
      ).run("job-claim-1", printer.id, printer.name, user.id, user.displayName, "c".repeat(64), BASE_NOW_ISO);
      db.prepare(
        `INSERT INTO jobs (id, printer_id, printer_name, user_id, user_display_name, filename, sha256, file_path, state, has_thumbnail, created_at)
         VALUES (?, ?, ?, ?, ?, 'suporte.gcode', ?, '/tmp/a.gcode', 'starting', 0, ?)`,
      ).run("job-crash-1", printer.id, printer.name, user.id, user.displayName, "c".repeat(64), BASE_NOW_ISO);

      const claimed = queueRepo.claimForDispatch(batch[1]!.id, printer.id, "job-claim-1");
      assert.equal(claimed?.status, "dispatching");
      assert.equal(claimed?.dispatchedJobId, "job-claim-1");
      assert.equal(queueRepo.claimForDispatch(batch[1]!.id, printer.id, "job-crash-1"), null);
      const reverted = queueRepo.revertDispatchToQueued(batch[1]!.id, "job-claim-1");
      assert.equal(reverted?.status, "queued");
      assert.equal(reverted?.dispatchedJobId, null);

      queueRepo.claimForDispatch(batch[1]!.id, printer.id, "job-crash-1");
      const resetCount = queueRepo.resetOrphanDispatchingOnStartup();
      assert.equal(resetCount, 1);
      assert.equal(queueRepo.findById(batch[1]!.id)?.status, "dispatched");

      // Printer-locked item survives printer deletion with targetScope still 'printer' and targetPrinterId=null
      const locked = queueRepo.createBatch({
        copies: 1,
        targetScope: "printer",
        targetModel: "k1 max",
        targetModelLabel: "Creality K1 Max",
        targetPrinterId: printer.id,
        modelUnknown: true,
        userId: user.id,
        userDisplayName: user.displayName,
        filename: "desconhecido.gcode",
        sha256: "e".repeat(64),
        filePath: "/tmp/e.gcode",
        metadata: makeMetadata({ printerModel: null }),
        hasThumbnail: false,
        confirmWarnings: true,
        nowIso: BASE_NOW_ISO,
      })[0]!;

      printersRepo.delete(printer.id);
      const afterDelete = queueRepo.findById(locked.id);
      assert.equal(afterDelete?.targetScope, "printer");
      assert.equal(afterDelete?.targetPrinterId, null);
      assert.equal(afterDelete?.modelUnknown, true);
    } finally {
      db.close();
    }
  });

  it("applies the single <= expiration rule across isQueueItemExpired, partitionExpiredQueueItems, findNextEligibleItemForPrinter, expireItems, and expireStaleItems", () => {
    const deadlineMs = BASE_NOW_MS + 1_000;
    const deadlineIso = new Date(deadlineMs).toISOString();
    const k1 = makePrinter();

    const expiring = makeQueueItem({ id: "q-exp", sortOrder: 10, expiresAt: deadlineIso });
    const nextValid = makeQueueItem({
      id: "q-next",
      sortOrder: 20,
      expiresAt: new Date(deadlineMs + 60_000).toISOString(),
    });
    const noDeadline = makeQueueItem({ id: "q-null", sortOrder: 30, expiresAt: null });

    // Boundary <= on queued items, null never expires, non-queued statuses do not expire.
    assert.equal(isQueueItemExpired(expiring, deadlineMs - 1), false);
    assert.equal(isQueueItemExpired(expiring, deadlineMs), true);
    assert.equal(isQueueItemExpired(expiring, deadlineMs + 1), true);
    assert.equal(isQueueItemExpired(noDeadline, deadlineMs + 86_400_000), false);
    assert.equal(
      isQueueItemExpired({ status: "queued", expiresAt: "2026-12-13T12:00:01Z" }, deadlineMs),
      true,
    );
    for (const status of ["dispatching", "dispatched", "expired", "canceled", "removed"] as const) {
      assert.equal(
        isQueueItemExpired({ status, expiresAt: deadlineIso }, deadlineMs + 1),
        false,
        status,
      );
    }

    // Exercise the exact Hub selection path: partitionExpiredQueueItems -> findNextEligibleItemForPrinter.
    const selectHead = (items: readonly QueueItem[], nowMs: number) => {
      const { active, expired } = partitionExpiredQueueItems(items, nowMs);
      return {
        active,
        expiredIds: expired.map((item) => item.id),
        headId: findNextEligibleItemForPrinter(active, k1)?.id ?? null,
      };
    };

    const allThree = [expiring, nextValid, noDeadline];
    const beforeExpiry = selectHead(allThree, deadlineMs - 1);
    assert.equal(beforeExpiry.active, allThree, "0 expired items must avoid copying the input array");
    assert.deepEqual(beforeExpiry.expiredIds, []);
    assert.equal(beforeExpiry.headId, "q-exp");

    const atExpiry = selectHead(allThree, deadlineMs);
    assert.deepEqual(atExpiry.expiredIds, ["q-exp"]);
    assert.equal(atExpiry.headId, "q-next");

    const onlyExpired = selectHead([expiring], deadlineMs);
    assert.deepEqual(onlyExpired.expiredIds, ["q-exp"]);
    assert.equal(onlyExpired.headId, null);

    const expiredAndNull = selectHead([expiring, noDeadline], deadlineMs);
    assert.deepEqual(expiredAndNull.expiredIds, ["q-exp"]);
    assert.equal(expiredAndNull.headId, "q-null");

    // QueueRepository.expireItems and expireStaleItems enforce the same <= boundary and stay idempotent.
    const db = openDatabase(":memory:");
    try {
      const usersRepo = new UsersRepository(db);
      const queueRepo = new QueueRepository(db);
      const user = usersRepo.create({
        username: "jane.doe",
        displayName: "Jane Doe",
        passwordHash: "scrypt:mock",
        role: "member",
      });
      const [itemExp] = queueRepo.createBatch({
        copies: 1,
        targetScope: "model",
        targetModel: "k1 max",
        targetModelLabel: "Creality K1 Max",
        targetPrinterId: null,
        modelUnknown: false,
        userId: user.id,
        userDisplayName: user.displayName,
        filename: "exp.gcode",
        sha256: "f".repeat(64),
        filePath: "/tmp/f.gcode",
        metadata: makeMetadata(),
        hasThumbnail: false,
        confirmWarnings: false,
        expiresAt: deadlineIso,
        nowIso: BASE_NOW_ISO,
      });
      const [itemNull] = queueRepo.createBatch({
        copies: 1,
        targetScope: "model",
        targetModel: "k1 max",
        targetModelLabel: "Creality K1 Max",
        targetPrinterId: null,
        modelUnknown: false,
        userId: user.id,
        userDisplayName: user.displayName,
        filename: "null.gcode",
        sha256: "0".repeat(64),
        filePath: "/tmp/0.gcode",
        metadata: makeMetadata(),
        hasThumbnail: false,
        confirmWarnings: false,
        expiresAt: null,
        nowIso: BASE_NOW_ISO,
      });

      assert.deepEqual(
        queueRepo.expireItems([itemExp!, itemNull!], new Date(deadlineMs - 1).toISOString()),
        [],
      );
      const expired = queueRepo.expireItems([itemExp!, itemNull!], deadlineIso);
      assert.deepEqual(
        expired.map((row) => [row.id, row.status, row.resolvedReason, row.updatedAt]),
        [[itemExp!.id, "expired", "expired", deadlineIso]],
      );
      // Idempotent once already expired, and null item stays queued.
      assert.deepEqual(queueRepo.expireItems([itemExp!, itemNull!], deadlineIso), []);
      assert.deepEqual(queueRepo.expireStaleItems(deadlineIso), []);
      assert.equal(queueRepo.findById(itemNull!.id)?.status, "queued");
    } finally {
      db.close();
    }
  });

  it("picks the same head from unsorted items without sorting the full list", () => {
    const deadlineMs = BASE_NOW_MS + 1_000;
    const deadlineIso = new Date(deadlineMs).toISOString();
    const k1 = makePrinter();
    const unsorted = [
      makeQueueItem({
        id: "q-b",
        sortOrder: 20,
        createdAt: "2026-12-13T12:00:00.000Z",
        expiresAt: new Date(deadlineMs + 10_000).toISOString(),
      }),
      makeQueueItem({
        id: "q-other-model",
        sortOrder: 1,
        targetModel: "ender 3 v2",
        targetModelLabel: "Creality Ender-3 V2",
        metadata: makeMetadata({ printerModel: "Creality Ender-3 V2" }),
      }),
      makeQueueItem({
        id: "q-expired",
        sortOrder: 5,
        expiresAt: deadlineIso,
      }),
      makeQueueItem({
        id: "q-a2",
        sortOrder: 10,
        createdAt: "2026-12-13T12:00:00.000Z",
        expiresAt: null,
      }),
      makeQueueItem({
        id: "q-a1",
        sortOrder: 10,
        createdAt: "2026-12-13T12:00:00.000Z",
        expiresAt: new Date(deadlineMs + 1).toISOString(),
      }),
      makeQueueItem({
        id: "q-skipped",
        sortOrder: 2,
        skipped: true,
      }),
    ];

    const beforeDeadline = partitionExpiredQueueItems(unsorted, deadlineMs - 1);
    assert.equal(beforeDeadline.active, unsorted);
    assert.deepEqual(beforeDeadline.expired, []);
    assert.equal(findNextEligibleItemForPrinter(beforeDeadline.active, k1)?.id, "q-expired");

    const atDeadline = partitionExpiredQueueItems(unsorted, deadlineMs);
    assert.deepEqual(
      atDeadline.expired.map((item) => item.id),
      ["q-expired"],
    );
    assert.equal(findNextEligibleItemForPrinter(atDeadline.active, k1)?.id, "q-a1");
  });

  it("pre-selects stale rows strictly via bounded idx_print_queue_expires probes without materializing future items or calling findByIds", (t) => {
    const deadlineMs = BASE_NOW_MS + 1_000;
    const deadlineIso = new Date(deadlineMs).toISOString(); // 2026-12-13T12:00:01.000Z
    const db = openDatabase(":memory:");
    try {
      const usersRepo = new UsersRepository(db);
      const queueRepo = new QueueRepository(db);
      const user = usersRepo.create({
        username: "jane.doe",
        displayName: "Jane Doe",
        passwordHash: "scrypt:mock",
        role: "member",
      });

      const insertRow = db.prepare(
        `INSERT INTO print_queue (
          id, copy_index, copy_total, target_scope, target_model, target_model_label,
          target_printer_id, model_unknown, user_id, user_display_name, filename, sha256,
          file_path, has_thumbnail, confirm_warnings, priority, sort_order, skipped, status,
          expires_at, created_at, updated_at
        ) VALUES (
          ?, 1, 1, 'model', 'k1 max', 'Creality K1 Max',
          NULL, 0, ?, ?, ?, ?,
          '/tmp/future.gcode', 0, 0, 'normal', ?, 0, 'queued',
          ?, ?, ?
        )`,
      );

      db.exec("BEGIN IMMEDIATE;");
      try {
        // 500 future rows including +1 ms and +14 days, plus one NULL deadline.
        for (let i = 0; i < 500; i += 1) {
          const futureIso =
            i === 0
              ? new Date(deadlineMs + 1).toISOString()
              : new Date(deadlineMs + (i + 1) * 1_000).toISOString();
          insertRow.run(
            `future-${i}`,
            user.id,
            user.displayName,
            `future-${i}.gcode`,
            "a".repeat(64),
            (i + 1) * 10,
            futureIso,
            BASE_NOW_ISO,
            BASE_NOW_ISO,
          );
        }
        insertRow.run(
          "no-deadline",
          user.id,
          user.displayName,
          "no-deadline.gcode",
          "b".repeat(64),
          6000,
          null,
          BASE_NOW_ISO,
          BASE_NOW_ISO,
        );
        db.exec("COMMIT;");
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }

      const findByIdsSpy = t.mock.method(queueRepo, "findByIds");
      const origPrepare = db.prepare.bind(db);
      const capturedSelects: Array<{ sql: string; args: unknown[]; rowCount: number }> = [];
      const prepareSpy = t.mock.method(db, "prepare", (sql: string) => {
        const stmt = origPrepare(sql);
        if (/^\s*SELECT\b/i.test(sql)) {
          const rawStmt = stmt as unknown as {
            all: (...args: unknown[]) => unknown[];
          };
          const origAll = rawStmt.all.bind(stmt);
          rawStmt.all = (...args: unknown[]) => {
            const rows = origAll(...args);
            capturedSelects.push({ sql, args, rowCount: rows.length });
            return rows;
          };
        }
        return stmt;
      });

      const noneExpired = queueRepo.expireStaleItems(deadlineIso);
      prepareSpy.mock.restore();

      assert.deepEqual(noneExpired, []);
      assert.equal(findByIdsSpy.mock.callCount(), 0);
      assert.equal(capturedSelects.length, 1);
      assert.equal(
        capturedSelects[0]!.rowCount,
        0,
        "Future deadlines (even +1 ms) must materialize 0 rows",
      );

      const planRows = db
        .prepare(`EXPLAIN QUERY PLAN ${capturedSelects[0]!.sql}`)
        .all(...(capturedSelects[0]!.args as string[])) as Array<{ detail: string }>;
      const accessLines = planRows
        .map((row) => row.detail)
        .filter((detail) => /\b(SCAN|SEARCH)\b/.test(detail));
      assert.ok(accessLines.length >= 1, `Expected SEARCH lines in plan: ${JSON.stringify(planRows)}`);
      for (const line of accessLines) {
        assert.match(
          line,
          /SEARCH print_queue USING INDEX idx_print_queue_expires \(status=\? AND (?:expires_at>\? AND expires_at<\?|expires_at=\?)\)/,
          `Unexpected unindexed or unbounded query plan step: ${line}`,
        );
      }

      // Now add expired and boundary rows in both canonical `.sssZ` and whole-second `Z` formats.
      insertRow.run(
        "exp-earlier-whole",
        user.id,
        user.displayName,
        "exp-earlier-whole.gcode",
        "c".repeat(64),
        7000,
        "2026-12-13T12:00:00Z",
        BASE_NOW_ISO,
        BASE_NOW_ISO,
      );
      insertRow.run(
        "exp-exact-ms",
        user.id,
        user.displayName,
        "exp-exact-ms.gcode",
        "d".repeat(64),
        7010,
        "2026-12-13T12:00:01.000Z",
        BASE_NOW_ISO,
        BASE_NOW_ISO,
      );
      insertRow.run(
        "exp-exact-whole",
        user.id,
        user.displayName,
        "exp-exact-whole.gcode",
        "e".repeat(64),
        7020,
        "2026-12-13T12:00:01Z",
        BASE_NOW_ISO,
        BASE_NOW_ISO,
      );
      insertRow.run(
        "future-whole",
        user.id,
        user.displayName,
        "future-whole.gcode",
        "f".repeat(64),
        7030,
        "2026-12-13T12:00:02Z",
        BASE_NOW_ISO,
        BASE_NOW_ISO,
      );

      // 1 ms before 12:00:01.000Z: only 12:00:00Z expires.
      const beforeBoundary = queueRepo.expireStaleItems(new Date(deadlineMs - 1).toISOString());
      assert.deepEqual(
        beforeBoundary.map((item) => item.id),
        ["exp-earlier-whole"],
      );

      // Exact <= boundary: both canonical `.000Z` and whole-second `Z` expire without findByIds.
      const atBoundary = queueRepo.expireStaleItems(deadlineIso);
      assert.deepEqual(
        atBoundary.map((item) => item.id).sort(),
        ["exp-exact-ms", "exp-exact-whole"],
      );
      assert.equal(findByIdsSpy.mock.callCount(), 0);

      // Repeat call is idempotent; future rows (+1 ms, +1 s whole, NULL) stay queued.
      assert.deepEqual(queueRepo.expireStaleItems(deadlineIso), []);
      assert.equal(queueRepo.findById("future-0")?.status, "queued");
      assert.equal(queueRepo.findById("future-whole")?.status, "queued");
      assert.equal(queueRepo.findById("no-deadline")?.status, "queued");
    } finally {
      db.close();
    }
  });
});
