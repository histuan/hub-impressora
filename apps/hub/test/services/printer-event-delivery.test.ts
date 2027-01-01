import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { AppError, type ErrorCode, type HubEvent, type SessionUser } from "@lapin/shared";
import { MockPrinterAdapter, type MockAdapterCallbacks } from "../../dist/adapters/mock.adapter.js";
import { createHubServices } from "../../dist/composition.js";
import { loadHubConfig } from "../../dist/config.js";
import { openDatabase } from "../../dist/db/database.js";
import { PrintersRepository } from "../../dist/db/printers.repo.js";
import { PrinterEventDelivery } from "../../dist/services/printer-event-delivery.js";
import { GcodeStore } from "../../dist/storage/gcode-store.js";
import {
  ENDER_GCODE,
  SIMULATED_MARLIN_IPC_TOKEN,
  SimulatedMarlinDaemon,
} from "./simulated-marlin-daemon.js";

const K1 = "mock-k1-max";
const ENDER = "mock-ender-3-v2";
const START = Date.parse("2026-12-20T12:00:00.000Z");
const TEN_MINUTES = 600_000;
const INACTIVE_JOB = { code: "PRINT_JOB_NOT_ACTIVE", statusCode: 409 };
const GCODE = [
  "; printer_model = Creality K1 Max",
  "M140 S60",
  "M104 S220",
  "G28",
  "G1 X20 Y20 Z0.2 F3000",
  "G1 X140 Y140 E10 F1800",
  "M104 S0",
  "M140 S0",
].join("\n");
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const THUMBNAIL_GCODE = `; thumbnail begin 1x1 ${PNG_1X1.length}
; ${PNG_1X1}
; thumbnail end
${GCODE}`;
const upload = (gcode = GCODE) => Readable.from([Buffer.from(gcode)]);
const KEPT = "[printer-events] A printer event was not saved and will be tried again: constraint failed";

/** In small steps, because a mocked timer that starts another one needs a later tick to run it. */
function pass(t: TestContext, ms: number): void {
  for (let elapsed = 0; elapsed < ms; elapsed += 250) t.mock.timers.tick(250);
}

/**
 * What SQLite can be told to refuse, so no repository is replaced. The audit entry is the last
 * write of its transaction, so refusing it also shows that the job and the bed are rolled back.
 */
const JOB_END = `INSERT ON main.audit_log
  WHEN NEW.action IN ('print.completed', 'print.failed', 'print.canceled')`;
const EXTERNAL_PRINT = `INSERT ON main.audit_log
  WHEN NEW.action = 'printer.external_print_detected'`;
const OCCUPIED_BED = "UPDATE ON main.printers WHEN NEW.bed_state = 'occupied'";
const PAUSE = "UPDATE ON main.jobs WHEN NEW.state = 'paused'";

type Rig = Awaited<ReturnType<typeof openRig>>;

/** The real services over SQLite, with a clock that only moves when a test moves it. */
async function openRig(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  const logs = t.mock.method(console, "error", () => {});
  const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-printer-events-"));
  const config = loadHubConfig({
    LAPIN_DB_PATH: ":memory:",
    LAPIN_GCODE_DIR: dir,
    LAPIN_SEED_MOCK_PRINTERS: "true",
  });
  const db = openDatabase(":memory:");
  const startHub = () => createHubServices(config, db, { onSessionsRevoked: () => {} });
  const hub = await startHub();
  t.after(async () => {
    await hub.dispose();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const user: SessionUser = hub.usersRepo.create({
    username: "jane.doe",
    displayName: "Jane Doe",
    passwordHash: "unused",
    role: "master_admin",
  });

  const events: HubEvent[] = [];
  const dispatches: (string | undefined)[] = [];
  hub.eventBus.subscribe((event) => {
    if (event.type === "job.updated" || event.type === "printer.bed_state") events.push(event);
    if (event.type === "queue.updated" && event.action === "dispatched") dispatches.push(event.itemId);
  });
  const starts = t.mock.method(MockPrinterAdapter.prototype, "startPrint");

  let refusals = 0;
  db.function("counts_as_refusal", () => (refusals += 1));
  const accept = () => db.exec("PRAGMA query_only = OFF; DROP TRIGGER IF EXISTS temp.refusal");

  const confirm = (printerId = K1) =>
    hub.printerService.confirmBedClear(user, printerId, { mode: "local", confirmedTwice: true });
  const adapter = (printerId = K1) => hub.registry.getMockAdapter(printerId)!;
  const start = (gcode?: string) =>
    hub.printService.startUploadedPrint(user, K1, "part.gcode", upload(gcode), {
      confirmWarnings: false,
      allowDuplicate: true,
    });
  await confirm();
  await confirm(ENDER);

  return {
    db,
    hub,
    user,
    logs,
    starts,
    startHub,
    adapter,
    confirm,
    start,
    /** What the composition hands the adapters. An adapter lets whatever this throws escape. */
    report: Reflect.get(adapter(), "callbacks") as Required<MockAdapterCallbacks>,
    /** SQLite refuses these writes until `accept`. */
    refuse: (writes: string) =>
      db.exec(`CREATE TEMP TRIGGER refusal BEFORE ${writes} AND counts_as_refusal()
        BEGIN SELECT RAISE(ABORT, 'no: /data/part.gcode'); END`),
    refuseEverything: () => db.exec("PRAGMA query_only = ON"),
    accept,
    refusals: () => refusals,
    /** The queue items that the pages were told have left the queue. */
    dispatches,
    /** A print started at the machine, over by the time anyone looks at the printer again. */
    printAtTheMachine: async (filename = "local.gcode", printerId = K1) => {
      adapter(printerId).simulateExternalPrint(filename);
      await adapter(printerId).cancel();
    },
    printing: async () => {
      const { job } = await start();
      events.length = 0;
      return job.id;
    },
    takeEvents: () =>
      events.splice(0).map((event) =>
        event.type === "job.updated"
          ? `job ${event.job.state}`
          : event.type === "printer.bed_state" && `bed ${event.bedState}`,
      ),
    bed: (printerId = K1) => hub.printerService.requirePrinter(printerId).bedState,
    jobs: () =>
      db
        .prepare("SELECT state, finished_at, error_code FROM jobs ORDER BY created_at")
        .all()
        .map((row) => [row.state, row.finished_at, row.error_code]),
    /** What the audit log says about the printer. The queue has entries of its own. */
    audits: () =>
      db
        .prepare(
          `SELECT action, details_json FROM audit_log
           WHERE printer_id = ? AND action NOT LIKE 'queue.%' ORDER BY rowid`,
        )
        .all(K1)
        .map((row) => ({ action: row.action, details: JSON.parse(String(row.details_json)) })),
  };
}

const actions = (rig: Rig) => rig.audits().map(({ action }) => action);
const jobStates = (rig: Rig) => rig.jobs().map(([state]) => state);

/** The printer reports how its print ended. */
const ends = {
  completed: (rig: Rig, id: string) => rig.report.onJobCompleted(K1, id),
  canceled: (rig: Rig, id: string) => rig.report.onJobCanceled(K1, id),
  failed: (rig: Rig, id: string) => rig.report.onJobFailed(K1, id, "nozzle clog"),
};

/** The three ways to start a print. Each must be refused without a command to the printer. */
async function assertNoStart(rig: Rig, refusal: Partial<AppError> | RegExp): Promise<void> {
  const { hub, user } = rig;
  const [item] = await hub.queueService.enqueueUploaded(user, "queued.gcode", upload(), {
    targetScope: "printer",
    targetPrinterId: K1,
    copies: 1,
    confirmWarnings: false,
  });
  const { stagedUploadId } = await hub.queueService.analyzeMultiPrinterUpload(user, "p.gcode", upload());
  const before = rig.starts.mock.callCount();
  const options = { confirmWarnings: false, allowDuplicate: true, overrideQueue: true };
  await assert.rejects(
    hub.printService.startUploadedPrint(user, K1, "direct.gcode", upload(), options),
    refusal,
  );
  await assert.rejects(hub.printService.startStagedPrint(user, K1, stagedUploadId!, options), refusal);
  await assert.rejects(
    hub.queueService.startQueuedItem(user, item!.id, { printerId: K1, confirmWarnings: false }),
    refusal,
  );
  assert.equal(rig.starts.mock.callCount(), before, "Nothing may reach the printer");
  hub.queueService.deleteItem(user, item!.id);
}

/** The beds that the list shows, and the printers that the queue would start on. */
async function seen({ hub, user }: Rig) {
  const printers = await hub.printerService.listPrintersWithStatus("member");
  const [item] = await hub.queueService.enqueueUploaded(user, "next.gcode", upload(), {
    targetScope: "printer",
    targetPrinterId: K1,
    copies: 1,
    confirmWarnings: false,
  });
  const { modelSummaries } = await hub.queueService.getQueueSnapshot("member");
  hub.queueService.deleteItem(user, item!.id);
  return {
    beds: Object.fromEntries(printers.map(({ profile }) => [profile.id, profile.bedState])),
    ready: modelSummaries.flatMap(({ readyPrinterIds }) => readyPrinterIds),
  };
}

describe("The end of a print that the database refuses", () => {
  const outcomes = [
    {
      outcome: "completed",
      send: (rig: Rig, id: string) => rig.report.onJobCompleted(K1, id),
      errorCode: null,
      details: {},
    },
    {
      outcome: "canceled",
      send: (rig: Rig, id: string) => rig.report.onJobCanceled(K1, id),
      errorCode: null,
      details: { source: "printer_or_daemon" },
    },
    {
      outcome: "failed",
      send: (rig: Rig, id: string) => rig.report.onJobFailed(K1, id, "nozzle clog"),
      errorCode: "ADAPTER_ERROR",
      details: { reason: "nozzle clog" },
    },
  ];
  for (const { outcome, send, errorCode, details } of outcomes) {
    it(`is saved once as ${outcome}, at the time it was reported`, async (t) => {
      const rig = await openRig(t);
      const id = await rig.printing();
      pass(t, TEN_MINUTES);
      const reportedAt = new Date().toISOString();

      rig.refuse(JOB_END);
      send(rig, id);
      pass(t, 250);
      pass(t, 1_000);
      assert.equal(rig.refusals(), 3);
      assert.deepEqual(rig.jobs(), [["printing", null, null]]);
      assert.equal(rig.bed(), "printing");
      assert.deepEqual(rig.takeEvents(), [], "Nobody hears of an end that is not saved");
      await assertNoStart(rig, /constraint|no:|busy|PRINTER_BUSY/i);
      assert.deepEqual(rig.takeEvents(), []);

      rig.accept();
      pass(t, 5_000);
      assert.deepEqual(rig.jobs(), [[outcome, reportedAt, errorCode]]);
      assert.equal(rig.bed(), "occupied");
      assert.deepEqual(rig.takeEvents(), [`job ${outcome}`, "bed occupied"]);

      send(rig, id);
      pass(t, TEN_MINUTES);
      assert.deepEqual(rig.takeEvents(), []);
      assert.deepEqual(actions(rig), ["bed.confirmed_clear", "print.started", `print.${outcome}`]);
      assert.deepEqual(rig.audits().at(-1)!.details, { jobId: id, ...details });
      await rig.adapter().cancel(); // Only stops the simulated machine.
      await assertNoStart(rig, { code: "BED_NOT_CONFIRMED" });
    });
  }

  it("keeps the first report when another arrives meanwhile", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    rig.refuse(JOB_END);
    rig.report.onJobCompleted(K1, id);
    rig.report.onJobFailed(K1, id, "late");
    rig.report.onJobCanceled(K1, id);
    rig.accept();
    pass(t, 250);
    assert.deepEqual(jobStates(rig), ["completed"]);
    assert.deepEqual(actions(rig).slice(-1), ["print.completed"]);
    assert.deepEqual(rig.takeEvents(), ["job completed", "bed occupied"]);
  });

  it("leaves a print canceled from the Hub canceled, with one end", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    rig.refuse(JOB_END);
    rig.report.onJobCompleted(K1, id);
    rig.accept();
    await rig.hub.printService.cancelPrint(rig.user, K1);
    await rig.confirm();
    pass(t, TEN_MINUTES);
    assert.deepEqual(jobStates(rig), ["canceled"]);
    assert.equal(rig.bed(), "clear_confirmed", "A later confirmation must stand");
    assert.deepEqual(actions(rig).slice(-3), ["print.started", "print.canceled", "bed.confirmed_clear"]);
  });

  it("does not touch the next print of the same printer", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    rig.refuse(JOB_END);
    rig.report.onJobCompleted(K1, id);
    rig.accept();
    await rig.adapter().cancel();
    // The person at the printer does not have to wait for the next try.
    await rig.confirm();
    await rig.start();
    rig.takeEvents();
    pass(t, TEN_MINUTES);
    assert.deepEqual(jobStates(rig).sort(), ["completed", "printing"]);
    assert.equal(rig.bed(), "printing");
    assert.deepEqual(rig.takeEvents(), []);
  });

  for (const answer of ["accepts", "fails"]) {
    it(`wins over a start command that ${answer} after it`, async (t) => {
      const rig = await openRig(t);
      rig.starts.mock.mockImplementationOnce(async ({ jobId }) => {
        rig.refuse(JOB_END);
        rig.report.onJobCompleted(K1, jobId);
        rig.accept();
        if (answer === "fails") throw new Error("connection lost");
      });
      const started = rig.start();
      await (answer === "fails" ? assert.rejects(started, /connection lost/) : started);
      pass(t, 250);
      assert.deepEqual(jobStates(rig), ["completed"]);
      assert.equal(rig.bed(), "occupied");
      assert.equal(actions(rig).filter((action) => action === "print.completed").length, 1);
    });
  }

  for (const [outcome, report] of Object.entries(ends)) {
    for (const over of [true, false]) {
      const database = over ? "accepts again" : "still refuses";
      it(`as ${outcome}, is never followed by a running print when the start is accepted and the database ${database}`, async (t) => {
        const rig = await openRig(t);
        rig.takeEvents();
        rig.starts.mock.mockImplementationOnce(async ({ jobId }) => {
          rig.refuse(JOB_END);
          report(rig, jobId);
          t.mock.timers.tick(100);
          if (over) rig.accept();
        });
        if (over) {
          assert.equal((await rig.start()).job.state, outcome);
        } else {
          await assert.rejects(rig.start(), /no:/);
          assert.deepEqual(rig.takeEvents(), [], "Nobody hears of a print that already ended");
          await assertNoStart(rig, /no:|PRINTER_BUSY/);
          rig.accept();
          pass(t, 5_000);
        }
        assert.deepEqual(rig.takeEvents(), [`job ${outcome}`, "bed occupied"]);
        assert.deepEqual(actions(rig), ["bed.confirmed_clear", `print.${outcome}`]);
        const times = rig.db.prepare("SELECT started_at, finished_at FROM jobs").get()!;
        assert.deepEqual({ ...times }, { started_at: null, finished_at: new Date(START).toISOString() });
        pass(t, TEN_MINUTES);
        assert.deepEqual(rig.takeEvents(), []);
        assert.equal(rig.bed(), "occupied");
        assert.equal(rig.starts.mock.callCount(), 1);
      });
    }
  }

  for (const action of ["pausePrint", "resumePrint"] as const) {
    it(`is not followed by the ${action} of the Hub`, async (t) => {
      const rig = await openRig(t);
      const id = await rig.printing();
      if (action === "resumePrint") await rig.hub.printService.pausePrint(rig.user, K1);
      rig.takeEvents();
      const before = actions(rig);
      rig.refuse(JOB_END);
      rig.report.onJobCanceled(K1, id);
      rig.accept();
      await assert.rejects(rig.hub.printService[action](rig.user, K1), INACTIVE_JOB);
      pass(t, TEN_MINUTES);
      assert.deepEqual(rig.takeEvents(), ["job canceled", "bed occupied"]);
      assert.deepEqual(actions(rig), [...before, "print.canceled"]);
    });
  }

  it("survives a start command that fails while the database still refuses", async (t) => {
    const rig = await openRig(t);
    rig.starts.mock.mockImplementationOnce(async ({ jobId }) => {
      rig.refuse(JOB_END);
      rig.report.onJobCompleted(K1, jobId);
      throw new Error("connection lost");
    });
    await assert.rejects(rig.start());
    assert.equal(rig.bed(), "printing");
    await assertNoStart(rig, /no:|PRINTER_BUSY/);
    rig.accept();
    pass(t, 5_000);
    assert.deepEqual(jobStates(rig), ["completed"]);
    assert.equal(rig.bed(), "occupied");
  });
});

describe("The queue item of a print that was sent while the database refuses", () => {
  /** One item in the queue of the K1, with a second one behind it. */
  async function queued(t: TestContext) {
    const rig = await openRig(t);
    const [item, next] = await rig.hub.queueService.enqueueUploaded(rig.user, "q.gcode", upload(), {
      targetScope: "printer",
      targetPrinterId: K1,
      copies: 2,
      confirmWarnings: false,
    });
    const startItem = (id = item!.id) =>
      rig.hub.queueService.startQueuedItem(rig.user, id, { printerId: K1, confirmWarnings: false });
    const rows = () =>
      rig.db
        .prepare(
          `SELECT q.id, q.status, j.state AS job FROM print_queue q
           LEFT JOIN jobs j ON j.id = q.dispatched_job_id ORDER BY q.sort_order`,
        )
        .all()
        .map((row) => ({ ...row }));
    /** What the queue page shows. */
    const shown = async () =>
      (await rig.hub.queueService.getQueueSnapshot("member")).items.map(({ id }) => id);
    return { ...rig, item: item!.id, next: next!.id, startItem, rows, shown };
  }

  /** What is refused when the printer reports the end, and whether that is over before it answers. */
  const refusals = {
    "every write": { refuse: (rig: Rig) => rig.refuseEverything(), over: false },
    "only the audit entry of the end": { refuse: (rig: Rig) => rig.refuse(JOB_END), over: false },
    "the end, until just before the answer,": { refuse: (rig: Rig) => rig.refuse(JOB_END), over: true },
  };
  for (const [outcome, report] of Object.entries(ends)) {
    for (const [refused, { refuse, over }] of Object.entries(refusals)) {
      for (const answer of ["accepted", "with its answer lost"]) {
        it(`leaves the queue once: start ${answer}, print ${outcome}, ${refused} refused`, async (t) => {
          const rig = await queued(t);
          rig.takeEvents();
          rig.starts.mock.mockImplementationOnce(async ({ jobId }) => {
            refuse(rig);
            report(rig, jobId);
            t.mock.timers.tick(100);
            if (over) rig.accept();
            if (answer !== "accepted") throw new Error("connection lost");
          });
          if (over && answer === "accepted") {
            const { job, item } = await rig.startItem();
            assert.deepEqual([job.state, item.status], [outcome, "dispatched"]);
          } else {
            await assert.rejects(rig.startItem());
          }
          pass(t, 5_000);
          await assert.rejects(rig.startItem(rig.next), over ? /BED_NOT/ : /no:|readonly/);

          rig.accept();
          pass(t, TEN_MINUTES);
          assert.deepEqual(rig.rows(), [
            { id: rig.item, status: "dispatched", job: outcome },
            { id: rig.next, status: "queued", job: null },
          ]);
          assert.deepEqual(await rig.shown(), [rig.next]);
          assert.deepEqual(rig.dispatches, [rig.item]);
          assert.deepEqual(rig.takeEvents(), [`job ${outcome}`, "bed occupied"]);
          assert.equal(rig.bed(), "occupied");
          assert.equal(rig.starts.mock.callCount(), 1);
          assert.equal(actions(rig).filter((action) => action === `print.${outcome}`).length, 1);
        });
      }
    }
  }

  for (const answer of ["accepted", "with its answer lost"]) {
    it(`does not wait for the end of the print: start ${answer}`, async (t) => {
      const rig = await queued(t);
      rig.starts.mock.mockImplementationOnce(async () => {
        rig.refuseEverything();
        if (answer !== "accepted") throw new Error("connection lost");
      });
      await assert.rejects(rig.startItem());
      pass(t, 5_000);
      rig.accept();
      pass(t, 5_000);
      assert.deepEqual(await rig.shown(), [rig.next]);
      assert.deepEqual(rig.dispatches, [rig.item]);
      assert.equal(rig.starts.mock.callCount(), 1);
    });
  }

  it("leaves the queue when the print is canceled from the Hub before the next try", async (t) => {
    const rig = await queued(t);
    rig.starts.mock.mockImplementationOnce(async ({ jobId }) => {
      rig.refuseEverything();
      rig.report.onJobCompleted(K1, jobId);
      throw new Error("connection lost");
    });
    await assert.rejects(rig.startItem());
    rig.accept();
    await rig.hub.printService.cancelPrint(rig.user, K1);
    pass(t, TEN_MINUTES);
    assert.deepEqual(rig.rows()[0], { id: rig.item, status: "dispatched", job: "canceled" });
    assert.deepEqual(rig.dispatches, [rig.item]);
    assert.deepEqual(actions(rig).slice(-1), ["print.canceled"]);
  });

  it("is told to the pages also when only the audit entry of the start is refused", async (t) => {
    const rig = await queued(t);
    rig.starts.mock.mockImplementationOnce(async () => {
      rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.start_failed'");
      throw new Error("connection lost");
    });
    await assert.rejects(rig.startItem());
    rig.accept();
    pass(t, TEN_MINUTES);
    assert.deepEqual(rig.rows()[0], { id: rig.item, status: "dispatched", job: "failed" });
    assert.deepEqual(rig.dispatches, [rig.item]);
  });

  it("is never taken for sent when the printer proved that nothing started", async (t) => {
    const rig = await queued(t);
    rig.starts.mock.mockImplementationOnce(async () => {
      rig.refuseEverything();
      throw new AppError("PRINTER_OFFLINE", 503, { preStartConfirmedNotStarted: true });
    });
    await assert.rejects(rig.startItem());
    rig.accept();
    pass(t, TEN_MINUTES);
    assert.notEqual(rig.rows()[0]!.status, "dispatched");
    assert.deepEqual(rig.dispatches, []);
    assert.equal(rig.starts.mock.callCount(), 1);
  });

  it("is left alone once it belongs to another job", async (t) => {
    const rig = await queued(t);
    const { job: other } = await rig.startItem();
    await rig.hub.printService.cancelPrint(rig.user, K1);
    await rig.confirm();
    rig.starts.mock.mockImplementationOnce(async () => {
      rig.refuseEverything();
      throw new Error("connection lost");
    });
    await assert.rejects(rig.startItem(rig.next));
    rig.accept();
    rig.db.prepare("UPDATE print_queue SET dispatched_job_id = ? WHERE id = ?").run(other.id, rig.next);
    pass(t, TEN_MINUTES);
    assert.deepEqual(rig.rows()[1], { id: rig.next, status: "dispatching", job: "canceled" });
    assert.deepEqual(rig.dispatches, [rig.item]);
  });

  it("leaves the queue at the next start of the Hub if this one stops before saving", async (t) => {
    const rig = await queued(t);
    rig.starts.mock.mockImplementationOnce(async ({ jobId }) => {
      rig.refuseEverything();
      rig.report.onJobCompleted(K1, jobId);
    });
    await assert.rejects(rig.startItem());
    await rig.hub.dispose();
    rig.accept();
    const next = await rig.startHub();
    t.after(() => next.dispose());
    assert.deepEqual(rig.rows().map(({ status }) => status), ["dispatched", "queued"]);
    assert.equal(rig.starts.mock.callCount(), 1);
  });

  describe("when the start fails", () => {
    const refusedBy = (code: ErrorCode, details = {}) => () =>
      new AppError(code, 502, { preStartConfirmedNotStarted: true, ...details });
    /** What proves that nothing started: said by the printer, or found by the Hub before sending. */
    const proofs = {
      "an offline printer": refusedBy("PRINTER_OFFLINE"),
      "a busy printer": refusedBy("PRINTER_BUSY"),
      "a printer that did not start it": refusedBy("ADAPTER_ERROR"),
      "a full printer": () => new AppError("PRINTER_STORAGE_LOW", 409, { sentToPrinter: false }),
    };
    /** The answer is gone, the proof is denied or the printer holds the file: it may still print. */
    const doubts = {
      "a lost answer": () => new Error("connection lost"),
      "an error with no proof": () => new AppError("ADAPTER_ERROR", 502),
      "an explicit denial of the proof": refusedBy("PRINTER_BUSY", { preStartConfirmedNotStarted: false }),
      "a file queued by Moonraker": () => new AppError("ADAPTER_ERROR", 502, { moonrakerPrintQueued: true }),
      "a file queued by Moonraker, whatever else it says": refusedBy("PRINTER_OFFLINE", {
        moonrakerPrintQueued: true,
      }),
      "only the word that the preview is free": () => new AppError("ADAPTER_ERROR", 502, { sentToPrinter: false }),
    };
    const everything = (rig: Rig) => rig.refuseEverything();
    const only = (writes: string) => (rig: Rig) => rig.refuse(writes);
    const refusals = {
      "every write": everything,
      "only the job": only("UPDATE ON main.jobs WHEN NEW.state = 'failed'"),
      "only the bed": only("UPDATE ON main.printers WHEN NEW.bed_state = 'unknown'"),
      "only the queue item": only("UPDATE ON main.print_queue WHEN OLD.status = 'dispatching'"),
      "only the audit entry": only("INSERT ON main.audit_log WHEN NEW.action = 'print.start_failed'"),
    };
    /** A start that failed with this error while the database refuses, and what the person was told. */
    async function failing(t: TestContext, error: () => Error, refuse: (rig: Rig) => void = everything) {
      const rig = await queued(t);
      rig.takeEvents();
      rig.starts.mock.mockImplementationOnce(async () => {
        refuse(rig);
        throw error();
      });
      const answer = await rig.startItem().then(
        () => null,
        (err: unknown) => err,
      );
      return { ...rig, answer };
    }
    /** The audit entries of the failed start, with whether each one gave the item back. */
    const failures = (rig: Rig) =>
      rig
        .audits()
        .filter(({ action }) => action === "print.start_failed")
        .map(({ details }) => details.requeuedPreStart);

    for (const [proof, error] of Object.entries(proofs)) {
      for (const [refused, refuse] of Object.entries(refusals)) {
        it(`goes back to the queue, once and whole, after a refusal by ${proof}: ${refused} refused`, async (t) => {
          const rig = await failing(t, error, refuse);
          pass(t, 30_000);
          const waiting = rig.db.prepare("SELECT status FROM print_queue ORDER BY sort_order").all();
          assert.deepEqual(waiting.map(({ status }) => status), ["dispatching", "queued"]);
          assert.deepEqual([rig.jobs(), rig.bed(), failures(rig)], [[["starting", null, null]], "printing", []]);
          assert.deepEqual(rig.takeEvents(), [], "Nobody hears of a refusal that is not saved");
          await assert.rejects(rig.startItem(rig.next));
          await assert.rejects(rig.confirm());

          rig.accept();
          pass(t, 15_000);
          assert.deepEqual(rig.rows(), [
            { id: rig.item, status: "queued", job: null },
            { id: rig.next, status: "queued", job: null },
          ]);
          const refusal = error();
          assert.deepEqual(rig.jobs(), [["failed", new Date(START).toISOString(), refusal.code]]);
          assert.deepEqual([rig.bed(), failures(rig)], ["unknown", [true]]);
          assert.deepEqual([rig.takeEvents(), rig.dispatches], [["job failed", "bed unknown"], []]);
          assert.deepEqual(rig.answer, refusal, "The person is told what the printer said");

          // Only a new confirmation and a new request start it, and that is the second command.
          pass(t, TEN_MINUTES);
          await assert.rejects(rig.startItem(), { code: "BED_NOT_CONFIRMED" });
          await rig.confirm();
          pass(t, TEN_MINUTES);
          assert.equal(rig.bed(), "clear_confirmed");
          assert.equal(rig.starts.mock.callCount(), 1);
          assert.equal((await rig.startItem()).item.status, "dispatched");
          assert.equal(rig.starts.mock.callCount(), 2);
          assert.equal(failures(rig).length, 1);
        });
      }
    }

    for (const [doubt, error] of Object.entries(doubts)) {
      for (const [refused, refuse] of Object.entries({ ...refusals, nothing: () => {} })) {
        it(`never goes back to the queue after ${doubt}: ${refused} refused`, async (t) => {
          const rig = await failing(t, error, refuse);
          assert.notEqual(rig.answer, null);
          pass(t, 5_000);
          rig.accept();
          pass(t, TEN_MINUTES);
          assert.equal(rig.rows()[0]!.status, "dispatched");
          assert.deepEqual(rig.dispatches, [rig.item]);
          assert.ok(!failures(rig).includes(true));
          await assert.rejects(rig.startItem(rig.next), /BED_NOT|PRINTER_BUSY/);
          assert.equal(rig.starts.mock.callCount(), 1);
        });
      }
    }

    it("does not take back a confirmation made before the next try", async (t) => {
      const rig = await failing(t, proofs["an offline printer"]);
      rig.accept();
      await rig.confirm();
      pass(t, TEN_MINUTES);
      assert.equal(rig.bed(), "clear_confirmed");
      assert.deepEqual(actions(rig).slice(-2), ["print.start_failed", "bed.confirmed_clear"]);
      assert.equal((await rig.startItem()).item.status, "dispatched");
    });

    for (const when of ["before", "after"]) {
      it(`never goes back to the queue if the printer reports an end ${when} the refusal`, async (t) => {
        const rig = await queued(t);
        rig.starts.mock.mockImplementationOnce(async ({ jobId }) => {
          rig.refuseEverything();
          if (when === "before") rig.report.onJobCompleted(K1, jobId);
          throw proofs["a printer that did not start it"]();
        });
        await assert.rejects(rig.startItem());
        const { id } = rig.db.prepare("SELECT id FROM jobs").get()!;
        if (when === "after") rig.report.onJobCompleted(K1, String(id));
        rig.accept();
        pass(t, TEN_MINUTES);
        assert.deepEqual(rig.rows()[0], { id: rig.item, status: "dispatched", job: "completed" });
        assert.deepEqual([rig.dispatches, rig.bed()], [[rig.item], "occupied"]);
        assert.ok(!failures(rig).includes(true));
      });
    }

    const cancels = {
      "and it is saved": { during: "", error: null, over: true, job: "canceled", bed: "occupied" },
      "while the next try comes": { during: "try", error: null, over: true, job: "failed", bed: "occupied" },
      "and the printer does not answer": { during: "", error: "no answer", over: true, job: "failed", bed: "unknown" },
      "and the database refuses that too": { during: "", error: null, over: false, job: "failed", bed: "occupied" },
    };
    for (const [how, { during, error, over, job, bed }] of Object.entries(cancels)) {
      it(`never goes back to the queue once someone cancels ${how}`, async (t) => {
        const rig = await failing(t, proofs["an offline printer"]);
        if (over) rig.accept();
        const sent = t.mock.method(MockPrinterAdapter.prototype, "cancel", async () => {
          if (during === "try") pass(t, 250);
          if (error) throw new Error(error);
        });
        const canceled = rig.hub.printService.cancelPrint(rig.user, K1);
        await (over && !error ? canceled : assert.rejects(canceled));
        rig.accept();
        pass(t, TEN_MINUTES);
        assert.deepEqual(rig.rows()[0], { id: rig.item, status: "dispatched", job });
        assert.deepEqual([rig.bed(), rig.dispatches, failures(rig)], [bed, [rig.item], [false]]);
        const cancelAudits = rig.db
          .prepare("SELECT user_id FROM audit_log WHERE printer_id = ? AND action = 'print.canceled' ORDER BY rowid")
          .all(K1)
          .map((row) => row.user_id);
        assert.deepEqual(cancelAudits, error ? [] : [rig.user.id]);
        await rig.confirm();
        pass(t, TEN_MINUTES);
        assert.equal(rig.bed(), "clear_confirmed");
        assert.deepEqual([sent.mock.callCount(), rig.starts.mock.callCount()], [1, 1]);
      });
    }

    it("is left alone after a refusal once it belongs to another job", async (t) => {
      const rig = await failing(t, proofs["an offline printer"]);
      rig.accept();
      const { id, ...copy } = rig.db.prepare("SELECT * FROM jobs").get()!;
      const other = { ...copy, id: "another-job", state: "completed" };
      rig.db
        .prepare(`INSERT INTO jobs (${Object.keys(other)}) VALUES (${Object.keys(other).map(() => "?")})`)
        .run(...Object.values(other));
      rig.db.prepare("UPDATE print_queue SET dispatched_job_id = 'another-job' WHERE id = ?").run(rig.item);
      pass(t, TEN_MINUTES);
      assert.deepEqual(rig.rows()[0], { id: rig.item, status: "dispatching", job: "completed" });
      assert.equal(rig.db.prepare("SELECT state FROM jobs WHERE id = ?").get(id!)!.state, "failed");
      assert.deepEqual([rig.dispatches, failures(rig)], [[], [false]]);
    });

    for (const saved of [true, false]) {
      it(`${saved ? "is back in" : "stays out of"} the queue at the next start of the Hub if the refusal was ${saved ? "" : "not "}saved`, async (t) => {
        const rig = await failing(t, proofs["an offline printer"]);
        if (saved) rig.accept();
        await rig.hub.dispose();
        rig.accept();
        const next = await rig.startHub();
        t.after(() => next.dispose());
        // Not saved, it looks the same as a print cut short.
        assert.deepEqual(rig.rows().map(({ status }) => status), [saved ? "queued" : "dispatched", "queued"]);
        assert.deepEqual([jobStates(rig), rig.bed()], [["failed"], "unknown"]);
        assert.equal(rig.starts.mock.callCount(), 1);
      });
    }

    it("saves a refused direct print the same way", async (t) => {
      const rig = await openRig(t);
      rig.takeEvents();
      const refusal = proofs["a full printer"]();
      rig.starts.mock.mockImplementationOnce(async () => {
        rig.refuseEverything();
        throw refusal;
      });
      const answer = await rig.start().catch((err: unknown) => err);
      await assert.rejects(rig.confirm());
      rig.accept();
      pass(t, TEN_MINUTES);
      assert.deepEqual([jobStates(rig), rig.bed()], [["failed"], "unknown"]);
      assert.deepEqual(rig.takeEvents(), ["job failed", "bed unknown"]);
      assert.deepEqual(failures(rig), [undefined]);
      assert.deepEqual(answer, refusal);
      await assertNoStart(rig, { code: "BED_NOT_CONFIRMED" });
    });
  });
});

describe("A print started at the machine that the database refuses", () => {
  it("blocks every start until it is saved, and shows only that bed as unknown", async (t) => {
    const rig = await openRig(t);
    assert.deepEqual(await seen(rig), {
      beds: { [K1]: "clear_confirmed", [ENDER]: "clear_confirmed" },
      ready: [K1],
    });
    rig.takeEvents();
    rig.refuse(EXTERNAL_PRINT);
    await rig.printAtTheMachine();
    assert.equal(rig.bed(), "clear_confirmed", "The refused write is the reason for the rest");
    await assertNoStart(rig, /no:/);
    const refusals = rig.refusals();
    assert.deepEqual(await seen(rig), {
      beds: { [K1]: "unknown", [ENDER]: "clear_confirmed" },
      ready: [],
    });
    assert.equal(rig.refusals(), refusals, "Reading must not write");
    await assert.rejects(rig.confirm(), /no:/);

    // No clock tick here: the start itself saves the event, then finds the bed occupied.
    rig.accept();
    await assertNoStart(rig, { code: "BED_NOT_CONFIRMED" });
    assert.equal(rig.bed(), "occupied");
    assert.deepEqual(rig.takeEvents(), ["bed occupied"]);
    assert.deepEqual(rig.audits().slice(1), [
      { action: "printer.external_print_detected", details: { filename: "local.gcode" } },
    ]);
    pass(t, TEN_MINUTES);
    assert.deepEqual(rig.takeEvents(), []);
  });

  it("does not take back a later confirmation, and keeps its own audit entry", async (t) => {
    const rig = await openRig(t);
    rig.refuse(EXTERNAL_PRINT);
    await rig.printAtTheMachine();
    rig.accept();
    await rig.confirm();
    pass(t, TEN_MINUTES);
    assert.equal(rig.bed(), "clear_confirmed");
    assert.deepEqual(actions(rig).slice(-2), [
      "printer.external_print_detected",
      "bed.confirmed_clear",
    ]);
    await rig.start();
    assert.equal(rig.starts.mock.callCount(), 1);
  });

  const moments = [
    { during: "the upload", target: GcodeStore.prototype, method: "ingestStream" },
    { during: "the status check", target: MockPrinterAdapter.prototype, method: "getStatus" },
    { during: "the thumbnail write", target: GcodeStore.prototype, method: "saveThumbnail" },
  ];
  for (const { during, target, method } of moments) {
    it(`stops a start already past ${during}`, async (t) => {
      const rig = await openRig(t);
      type Methods = Record<string, (...args: unknown[]) => Promise<unknown>>;
      const original = Reflect.get(target, method) as Methods[string];
      let reported = false;
      t.mock.method(
        target as unknown as Methods,
        method,
        async function (this: unknown, ...args: unknown[]) {
          const result = await original.apply(this, args);
          if (!reported) {
            rig.refuse(EXTERNAL_PRINT);
            rig.report.onExternalPrintDetected(K1, "local.gcode");
          }
          reported = true;
          return result;
        },
      );
      await assert.rejects(rig.start(THUMBNAIL_GCODE), /no:/);
      assert.equal(reported, true);
      assert.equal(rig.starts.mock.callCount(), 0);
      assert.deepEqual(rig.jobs(), []);
    });
  }

  it("is not blamed on the machine at a new address", async (t) => {
    const rig = await openRig(t);
    rig.refuse(EXTERNAL_PRINT);
    await rig.printAtTheMachine();
    rig.accept();
    await rig.hub.printerService.updatePrinter(rig.user, K1, {
      connectionConfig: { type: "mock", preset: "ender-3-v2", speedMultiplier: 60 },
    });
    assert.deepEqual(actions(rig).slice(-2), ["printer.external_print_detected", "printer.updated"]);
    const bed = rig.bed();
    pass(t, TEN_MINUTES);
    assert.equal(rig.bed(), bed, "Nothing may reach the new machine later");
  });

  it("stops being retried once its printer is deleted", async (t) => {
    const rig = await openRig(t);
    rig.refuse(EXTERNAL_PRINT);
    await rig.printAtTheMachine();
    await rig.hub.printerService.deletePrinter(rig.user, K1);
    const updates = t.mock.method(PrintersRepository.prototype, "updateBedState");
    pass(t, 250);
    assert.equal(updates.mock.callCount(), 1);
    pass(t, TEN_MINUTES);
    assert.equal(updates.mock.callCount(), 1);
    assert.deepEqual(actions(rig).slice(-1), ["printer.deleted"]);
  });
});

describe("An offline printer whose bed the database does not take back", () => {
  it("reads as unknown in the list and in the queue, which still answers", async (t) => {
    const rig = await openRig(t);
    rig.refuse("UPDATE ON main.printers WHEN NEW.bed_state = 'unknown'");
    rig.adapter().setOffline(true);
    rig.adapter().setOffline(false);
    assert.equal(rig.bed(), "clear_confirmed");
    assert.deepEqual(await seen(rig), {
      beds: { [K1]: "unknown", [ENDER]: "clear_confirmed" },
      ready: [],
    });
    await assertNoStart(rig, /no:/);
    rig.accept();
    await seen(rig);
    assert.equal(rig.bed(), "unknown");
  });
});

describe("A cancel while the Hub has no job on the printer", () => {
  const failure = new AppError("ADAPTER_ERROR", 502, { reason: "no answer" });
  /** What the printer answers to every cancel, and how often one was sent. */
  const answer = (t: TestContext, error: Error | null) =>
    t.mock.method(MockPrinterAdapter.prototype, "cancel", async () => {
      if (error) throw error;
    });
  const cancel = ({ hub, user }: Rig, actor = user) => hub.printService.cancelPrint(actor, K1);
  const isFailure = (err: unknown) => err === failure;
  /** The audit entries after the two confirmations of the rig, with who caused them. */
  const entries = ({ db }: Rig) =>
    db
      .prepare(
        `SELECT action, user_id, details_json FROM audit_log
         WHERE action IN ('print.canceled', 'bed.revoked_cancel_failed') ORDER BY rowid`,
      )
      .all()
      .map((row) => [row.action, row.user_id, JSON.parse(String(row.details_json))]);

  const outcomes = [
    {
      result: "fails",
      error: failure,
      rejection: isFailure,
      bed: "unknown",
      action: "bed.revoked_cancel_failed",
      details: { reason: "cancel_not_confirmed" },
    },
    {
      result: "succeeds",
      error: null,
      rejection: /no:/,
      bed: "occupied",
      action: "print.canceled",
      details: { jobId: null },
    },
  ];

  it("takes back the confirmation of that bed when it fails", async (t) => {
    const rig = await openRig(t);
    const sent = answer(t, failure);
    rig.takeEvents();
    await assert.rejects(cancel(rig), isFailure);
    assert.deepEqual([rig.bed(), rig.bed(ENDER)], ["unknown", "clear_confirmed"]);
    assert.deepEqual(rig.takeEvents(), ["bed unknown"]);
    assert.deepEqual(entries(rig), [
      ["bed.revoked_cancel_failed", rig.user.id, { reason: "cancel_not_confirmed" }],
    ]);
    await assertNoStart(rig, { code: "BED_NOT_CONFIRMED" });

    await rig.confirm();
    await rig.start();
    assert.equal(rig.starts.mock.callCount(), 1);
    assert.equal(sent.mock.callCount(), 1);
  });

  it("leaves an occupied bed occupied when it fails", async (t) => {
    const rig = await openRig(t);
    await rig.printAtTheMachine();
    rig.takeEvents();
    answer(t, failure);
    await assert.rejects(cancel(rig), isFailure);
    assert.equal(rig.bed(), "occupied");
    assert.deepEqual(rig.takeEvents(), []);
    assert.deepEqual(entries(rig), []);
  });

  it("changes neither job nor bed when it fails and the Hub does have a job", async (t) => {
    const rig = await openRig(t);
    await rig.printing();
    answer(t, failure);
    await assert.rejects(cancel(rig), isFailure);
    pass(t, TEN_MINUTES);
    assert.deepEqual(jobStates(rig), ["printing"]);
    assert.equal(rig.bed(), "printing");
    assert.deepEqual(rig.takeEvents(), []);
    assert.deepEqual(entries(rig), []);
  });

  for (const { result, error, rejection, bed, action, details } of outcomes) {
    it(`reaches the printer before any write, also when SQLite refuses them all: it ${result}`, async (t) => {
      const rig = await openRig(t);
      rig.refuseEverything();
      const transactions = t.mock.method(rig.db, "exec");
      const before: number[] = [];
      t.mock.method(MockPrinterAdapter.prototype, "cancel", async () => {
        before.push(transactions.mock.callCount());
        if (error) throw error;
      });
      await assert.rejects(cancel(rig), error ? isFailure : /readonly/);
      assert.deepEqual(before, [0]);
      assert.notEqual(transactions.mock.callCount(), 0, "The write is tried after the command");
    });

    it(`blocks every start while SQLite refuses its result, and repeats only the write: it ${result}`, async (t) => {
      const rig = await openRig(t);
      const sent = answer(t, error);
      rig.takeEvents();
      rig.refuse(`INSERT ON main.audit_log WHEN NEW.action = '${action}'`);
      await assert.rejects(cancel(rig), rejection);
      assert.equal(rig.refusals(), 1, "A locked database may hold the Hub once, not twice");
      assert.equal(rig.bed(), "clear_confirmed", "The refused write is the reason for the rest");
      await assertNoStart(rig, /no:/);
      assert.deepEqual(await seen(rig), {
        beds: { [K1]: "unknown", [ENDER]: "clear_confirmed" },
        ready: [],
      });
      await assert.rejects(rig.confirm(), /no:/);
      const refusals = rig.refusals();
      pass(t, 1_250);
      assert.equal(rig.refusals(), refusals + 2);
      assert.deepEqual(rig.takeEvents(), []);

      rig.accept();
      pass(t, 5_000);
      assert.equal(rig.bed(), bed);
      assert.deepEqual(rig.takeEvents(), [`bed ${bed}`]);
      assert.deepEqual(entries(rig), [[action, rig.user.id, details]]);
      await assertNoStart(rig, { code: "BED_NOT_CONFIRMED" });

      await rig.confirm();
      pass(t, TEN_MINUTES);
      assert.equal(rig.bed(), "clear_confirmed");
      await rig.start();
      assert.equal(rig.starts.mock.callCount(), 1);
      assert.equal(sent.mock.callCount(), 1);
    });

    it(`does not take back a confirmation made before the next try: it ${result}`, async (t) => {
      const rig = await openRig(t);
      answer(t, error);
      rig.refuse(`INSERT ON main.audit_log WHEN NEW.action = '${action}'`);
      await assert.rejects(cancel(rig), rejection);
      rig.accept();
      await rig.confirm();
      pass(t, TEN_MINUTES);
      assert.equal(rig.bed(), "clear_confirmed");
      assert.deepEqual(actions(rig).slice(-2), [action, "bed.confirmed_clear"]);
    });
  }

  it("keeps the name of each person, once, while SQLite refuses", async (t) => {
    const rig = await openRig(t);
    const john = rig.hub.usersRepo.create({
      username: "john.doe",
      displayName: "John Doe",
      passwordHash: "unused",
      role: "member",
    });
    const sent = answer(t, null);
    rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.canceled'");
    for (const person of [rig.user, john, john]) await assert.rejects(cancel(rig, person), /no:/);
    rig.accept();
    pass(t, 250);
    assert.deepEqual(entries(rig), [
      ["print.canceled", rig.user.id, { jobId: null }],
      ["print.canceled", john.id, { jobId: null }],
    ]);
    assert.equal(sent.mock.callCount(), 3, "One command for each request");
  });
});

describe("A pause that the database refuses", () => {
  it("is reported, never repeated, and corrected by the end of the print", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    rig.refuse(PAUSE);
    rig.report.onJobPaused(K1, id);
    rig.accept();
    pass(t, TEN_MINUTES);
    assert.deepEqual(jobStates(rig), ["printing"]);
    rig.report.onJobCompleted(K1, id);
    assert.deepEqual(jobStates(rig), ["completed"]);
    assert.deepEqual(rig.logs.mock.calls.map((call) => call.arguments), [
      ["[printer-events] A pause or resume was not saved"],
    ]);
  });
});

describe("Printer events kept through an outage", () => {
  it("cost a bounded amount of memory and log, and no file name reaches the log", async (t) => {
    const rig = await openRig(t);
    rig.refuse(EXTERNAL_PRINT);
    for (let i = 0; i < 40; i += 1) {
      rig.report.onExternalPrintDetected(K1, `local-${i}.gcode`);
      rig.report.onExternalPrintDetected(K1, `local-${i}.gcode`);
    }
    const refusals = rig.refusals();
    assert.equal(refusals, 1, "A burst may not try the database once for each report");
    pass(t, TEN_MINUTES);
    assert.equal(rig.refusals() - refusals, 3 + Math.floor((TEN_MINUTES - 6_250) / 15_000));
    assert.deepEqual(rig.logs.mock.calls.map((call) => call.arguments), [
      ...Array(9).fill([KEPT]),
      [
        "[printer-events] Too many events of one printer are not saved. Later ones will be lost: constraint failed",
      ],
    ]);

    rig.accept();
    pass(t, 15_000);
    assert.equal(rig.bed(), "occupied");
    assert.equal(
      actions(rig).filter((action) => action === "printer.external_print_detected").length,
      10,
    );
  });

  it("are saved while the Hub stops", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    rig.refuse(JOB_END);
    rig.report.onJobCompleted(K1, id);
    rig.accept();
    await rig.hub.dispose();
    assert.deepEqual(jobStates(rig), ["completed"]);
    assert.equal(rig.bed(), "occupied");
  });

  it("are gone after a stop that could not save them, and the next Hub trusts no bed", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    rig.refuse(OCCUPIED_BED); // Part of both the end of a print and an external one.
    rig.report.onJobCompleted(K1, id);
    await rig.printAtTheMachine("local.gcode", ENDER);
    assert.deepEqual([rig.bed(), rig.bed(ENDER)], ["printing", "clear_confirmed"]);
    await rig.hub.dispose();
    assert.deepEqual(rig.logs.mock.calls.at(-1)!.arguments, [
      "[printer-events] The Hub stopped with printer events not saved",
    ]);
    pass(t, TEN_MINUTES);
    rig.accept();

    const next = await rig.startHub();
    t.after(() => next.dispose());
    assert.deepEqual([rig.bed(), rig.bed(ENDER)], ["unknown", "unknown"]);
    // The simulated printer forgets its print. A real one is asked how it ended.
    assert.deepEqual(jobStates(rig), ["failed"]);
  });
});

describe("PrinterEventDelivery", () => {
  /** A write that fails, slowly if asked to, until `works` is set. */
  function write(t: TestContext, name: string, order: string[], takesMs = 0) {
    const state = { works: false, tries: 0 };
    return Object.assign(state, {
      save: () => {
        state.tries += 1;
        if (state.works) return void order.push(name);
        clock(t).ms += takesMs;
        throw new Error(name);
      },
    });
  }
  const clocks = new WeakMap<TestContext, { ms: number }>();
  const clock = (t: TestContext) => clocks.get(t)!;
  function open(t: TestContext) {
    clocks.set(t, { ms: 0 });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(performance, "now", () => clock(t).ms);
    t.mock.method(console, "error", () => {});
    return { delivery: new PrinterEventDelivery(), order: [] as string[] };
  }

  it("saves the events of a printer in order, and others past one that always fails", (t) => {
    const { delivery, order } = open(t);
    const [stuck, first, second] = ["stuck", "first", "second"].map((name) => write(t, name, order));
    delivery.deliver("a", "stuck", stuck!.save);
    delivery.deliver("b", "first", first!.save);
    delivery.deliver("b", "second", second!.save);
    assert.equal(second!.tries, 0, "The second event may not pass the first");
    first!.works = second!.works = true;
    pass(t, 250);
    assert.deepEqual(order, ["first", "second"]);
    assert.deepEqual([delivery.has("a"), delivery.has("b")], [true, false]);
  });

  it("tries once for a request, gives the error back and keeps the event in its place", (t) => {
    const { delivery, order } = open(t);
    const [first, second] = ["first", "second"].map((name) => write(t, name, order));
    delivery.deliver("a", "first", first!.save);
    assert.throws(() => delivery.saveOrKeep("a", "second", second!.save), /first/);
    assert.deepEqual([first!.tries, second!.tries], [2, 0], "The second event may not pass the first");
    first!.works = true;
    assert.throws(() => delivery.saveOrKeep("a", "third", write(t, "third", order).save), /second/);
    second!.works = true;
    pass(t, 250);
    assert.deepEqual(order, ["first", "second"]);
    assert.deepEqual([delivery.has("a", "second"), delivery.has("a", "third")], [false, true]);
  });

  it("saves a job cancel ahead of other reports while none is kept, then preserves job order without flushing unrelated events", (t) => {
    const { delivery, order } = open(t);
    const [external, otherJobEnd, otherJobCancel, jobEnd, firstA, secondA, firstB] = [
      "external",
      "other-job-end",
      "other-job-cancel",
      "job-end",
      "cancel-a-t1",
      "cancel-a-t2",
      "cancel-b-t2",
    ].map((name) => write(t, name, order));

    // With no pending cancel for job-1, a healthy cancel writes ahead of job-1's kept report.
    delivery.deliver("p", "job:job-1", jobEnd!.save);
    const ahead = write(t, "ahead", order);
    ahead.works = true;
    delivery.saveJobCancelOrKeep("p", "job-1", "u0", ahead.save);
    assert.deepEqual(order, ["ahead"]);
    assert.equal(jobEnd!.tries, 1);

    // Unrelated events (external + prefix-similar job-10) must not be touched by job-1 cancels.
    delivery.deliver("p", "external:local.gcode", external!.save);
    delivery.deliver("p", "job:job-10", otherJobEnd!.save);
    assert.throws(() => delivery.saveJobCancelOrKeep("p", "job-10", "a", otherJobCancel!.save), /other-job-cancel/);

    // First cancel for job-1 fails and queues behind job:job-1.
    assert.throws(() => delivery.saveJobCancelOrKeep("p", "job-1", "a", firstA!.save), /cancel-a-t1/);
    assert.equal(jobEnd!.tries, 1);

    // While SQLite still refuses, retrying by A tries job-1 once and keeps original A (T1) intact.
    assert.throws(() => delivery.saveJobCancelOrKeep("p", "job-1", "a", secondA!.save), /job-end/);
    assert.deepEqual([jobEnd!.tries, firstA!.tries, secondA!.tries], [2, 1, 0]);
    assert.equal(external!.tries, 0, "Unrelated events must not be retried");

    // Once job-1 events succeed while unrelated events still fail, B flushes job:job-1 then A (T1) then B (T2).
    jobEnd!.works = firstA!.works = firstB!.works = true;
    delivery.saveJobCancelOrKeep("p", "job-1", "b", firstB!.save);
    assert.deepEqual(order, ["ahead", "job-end", "cancel-a-t1", "cancel-b-t2"]);
    assert.equal(secondA!.tries, 0, "Original T1 attempt must not be replaced by T2");
    assert.deepEqual(
      [
        delivery.has("p", "external:local.gcode"),
        delivery.has("p", "job:job-10"),
        delivery.has("p", "cancel:job-10:a"),
        delivery.has("p", "job:job-1"),
        delivery.has("p", "cancel:job-1:a"),
        delivery.has("p", "cancel:job-1:b"),
      ],
      [true, true, true, false, false, false],
    );
  });

  it("stops after an already-kept actor succeeds without re-queuing it on a later actor failure", (t) => {
    const { delivery, order } = open(t);
    const [firstA, firstB, retryA] = ["a-t1", "b-t1", "a-t2"].map((name) => write(t, name, order));
    assert.throws(() => delivery.saveJobCancelOrKeep("p", "job-1", "a", firstA!.save), /a-t1/);
    assert.throws(() => delivery.saveJobCancelOrKeep("p", "job-1", "b", firstB!.save), /a-t1/);
    assert.equal(firstB!.tries, 0, "Second actor waits behind pending first actor");

    firstA!.works = true;
    delivery.saveJobCancelOrKeep("p", "job-1", "a", retryA!.save);
    assert.deepEqual(order, ["a-t1"]);
    assert.deepEqual(
      [retryA!.tries, delivery.has("p", "cancel:job-1:a"), delivery.has("p", "cancel:job-1:b")],
      [0, false, true],
    );

    firstB!.works = true;
    pass(t, 250);
    assert.deepEqual(order, ["a-t1", "b-t1"]);
    assert.equal(delivery.has("p"), false);
  });

  it("flushPendingJobEnd flushes only terminal jobs and ignores queue-only or unrelated printer events", (t) => {
    const { delivery, order } = open(t);
    const [external, otherCancel, queueOnly, jobEnd, cancelA, refused] = [
      "external",
      "other-cancel",
      "queue-only",
      "job-end",
      "cancel-a",
      "refused",
    ].map((name) => write(t, name, order));

    delivery.deliver("p", "external:local.gcode", external!.save);
    assert.throws(() => delivery.saveJobCancelOrKeep("p", "job-10", "u", otherCancel!.save), /other-cancel/);
    delivery.deliver("p", "queue:job-1", queueOnly!.save);

    assert.equal(delivery.flushPendingJobEnd("p", "job-1"), false);
    assert.equal(queueOnly!.tries, 0, "Queue-only settlement is not a job end");

    delivery.deliver("p", "job:job-1", jobEnd!.save);
    assert.throws(() => delivery.saveJobCancelOrKeep("p", "job-1", "a", cancelA!.save), /cancel-a/);
    assert.throws(() => delivery.flushPendingJobEnd("p", "job-1"), /queue-only/);
    assert.equal(external!.tries, 1, "Unrelated printer event must not be flushed");

    queueOnly!.works = jobEnd!.works = cancelA!.works = true;
    assert.equal(delivery.flushPendingJobEnd("p", "job-1"), true);
    assert.deepEqual(order, ["queue-only", "job-end", "cancel-a"]);
    assert.deepEqual(
      [delivery.has("p", "external:local.gcode"), delivery.has("p", "cancel:job-10:u")],
      [true, true],
    );

    delivery.deliver("p", "refused:job-2", refused!.save);
    refused!.works = true;
    assert.equal(delivery.flushPendingJobEnd("p", "job-2"), true);
    assert.deepEqual(order, ["queue-only", "job-end", "cancel-a", "refused"]);
  });

  it("gives up on a round once a failure is slow, also while stopping", (t) => {
    const { delivery, order } = open(t);
    const writes = ["a", "b", "c"].map((name) => write(t, name, order, 5_000));
    for (const [i, { save }] of writes.entries()) delivery.deliver(`printer-${i}`, "event", save);
    const tries = () => writes.reduce((sum, { tries }) => sum + tries, 0) - writes.length;
    pass(t, 250);
    assert.equal(tries(), 1);
    delivery.dispose();
    assert.equal(tries(), 2);
    const late = write(t, "late", order);
    delivery.deliver("printer-0", "late", late.save);
    pass(t, TEN_MINUTES);
    assert.deepEqual([tries(), late.tries], [2, 1], "Nothing is retried after the stop");
  });

  it("saves one printer in the next round when another fails slowly", (t) => {
    const { delivery, order } = open(t);
    const slow = write(t, "slow", order, 1_100);
    const ready = write(t, "ready", order);
    delivery.deliver("a", "slow", slow.save);
    delivery.deliver("b", "ready", ready.save);
    ready.works = true;
    pass(t, 250);
    assert.deepEqual([slow.tries, ready.tries], [2, 1], "The slow failure ends the first round");
    pass(t, 750);
    assert.deepEqual([slow.tries, ready.tries], [2, 1], "The next round is not early");
    pass(t, 250);
    assert.deepEqual(order, ["ready"]);
    assert.deepEqual([delivery.has("a"), delivery.has("b")], [true, false]);
  });

  it("goes first to the printers that a round did not reach, then to those that failed", (t) => {
    const { delivery, order } = open(t);
    const failing = Object.entries({ a: 900, b: 100, c: 100, d: 100 }).map(([name, takesMs]) =>
      write(t, name, order, takesMs),
    );
    for (const [i, { save }] of failing.entries()) delivery.deliver("abcd"[i]!, "event", save);
    const [first, second] = ["first", "second"].map((name) => write(t, name, order));
    delivery.deliver("e", "first", first!.save);
    delivery.deliver("e", "second", second!.save);
    first!.works = second!.works = true;
    const tries = () => failing.map(({ tries }) => tries);

    pass(t, 250);
    assert.deepEqual(tries(), [2, 2, 1, 1], "Quick failures count toward the limit of a round");
    pass(t, 1_000);
    assert.deepEqual(order, ["first", "second"]);
    assert.deepEqual(tries(), [3, 2, 2, 2]);
    for (const write of failing) write.works = true;
    pass(t, 5_000);
    assert.deepEqual(order, ["first", "second", "b", "c", "d", "a"]);
  });

  it("keeps what is left of a printer that saved a part before it failed slowly", (t) => {
    const { delivery, order } = open(t);
    const [saved, stuck, behind, later] = ["saved", "stuck", "behind", "later"].map((name) =>
      write(t, name, order, 1_100),
    );
    const other = write(t, "other", order);
    delivery.deliver("a", "saved", saved!.save);
    delivery.deliver("a", "stuck", stuck!.save);
    delivery.deliver("a", "behind", behind!.save);
    delivery.deliver("b", "other", other.save);
    saved!.works = other.works = true;
    pass(t, 250);
    assert.deepEqual(order, ["saved"]);
    delivery.deliver("a", "later", later!.save);
    pass(t, 1_000);
    assert.deepEqual(order, ["saved", "other"]);
    assert.deepEqual([stuck!.tries, behind!.tries, later!.tries], [2, 0, 0]);

    stuck!.works = behind!.works = later!.works = true;
    pass(t, 5_000);
    assert.deepEqual(order, ["saved", "other", "stuck", "behind", "later"]);
    pass(t, TEN_MINUTES);
    assert.deepEqual([saved!.tries, other.tries], [2, 2], "A saved event may not come back");
  });

  it("stops after one more round, which starts with the printers that the last one did not reach", (t) => {
    const { delivery, order } = open(t);
    const writes = ["a", "b", "c", "d"].map((name) => write(t, name, order, 1_100));
    const [a, b, c, d] = writes;
    for (const [i, { save }] of writes.entries()) delivery.deliver("abcd"[i]!, "event", save);
    b!.works = d!.works = true;
    pass(t, 250);
    delivery.dispose();
    assert.deepEqual(order, ["b"]);
    pass(t, TEN_MINUTES);
    assert.deepEqual([a!.tries, b!.tries, c!.tries, d!.tries], [2, 2, 2, 1]);
  });

  it("tries sooner again after everything was saved", (t) => {
    const { delivery, order } = open(t);
    const outage = write(t, "outage", order);
    delivery.deliver("a", "outage", outage.save);
    pass(t, 60_000);
    outage.works = true;
    pass(t, 15_000);
    const next = write(t, "next", order);
    delivery.deliver("a", "next", next.save);
    next.works = true;
    pass(t, 250);
    assert.deepEqual(order, ["outage", "next"]);
  });
});

describe("A manual cancel of an active print that the database refuses", () => {
  const terminalAudits = ({ db }: Rig) =>
    db
      .prepare(
        `SELECT action, user_id, details_json FROM audit_log
         WHERE printer_id = ? AND action IN ('print.completed', 'print.canceled', 'print.failed')
         ORDER BY rowid`,
      )
      .all(K1)
      .map((row) => ({
        action: String(row.action),
        userId: row.user_id === null ? null : String(row.user_id),
        details: JSON.parse(String(row.details_json)) as Record<string, unknown>,
      }));

  const refusals = [
    ["audit entry", (rig: Rig) => rig.refuse(JOB_END), /no:/],
    ["occupied bed", (rig: Rig) => rig.refuse(OCCUPIED_BED), /no:/],
    ["every write", (rig: Rig) => rig.refuseEverything(), /readonly/],
  ] as const;

  for (const [label, applyRefusal, expectedError] of refusals) {
    it(`returns the error, sends one physical command, and saves canceled + occupied + actor at machine response time (${label} refused)`, async (t) => {
      const rig = await openRig(t);
      const id = await rig.printing();
      pass(t, TEN_MINUTES);

      let respondedAt = "";
      const originalCancel = MockPrinterAdapter.prototype.cancel;
      const sent = t.mock.method(MockPrinterAdapter.prototype, "cancel", async function (this: MockPrinterAdapter) {
        await originalCancel.call(this);
        t.mock.timers.tick(1_000);
        respondedAt = new Date().toISOString();
      });

      const [queuedItem] = await rig.hub.queueService.enqueueUploaded(rig.user, "queued.gcode", upload(), {
        targetScope: "printer",
        targetPrinterId: K1,
        copies: 1,
        confirmWarnings: false,
      });
      const { stagedUploadId } = await rig.hub.queueService.analyzeMultiPrinterUpload(
        rig.user,
        "staged.gcode",
        upload(),
      );

      applyRefusal(rig);
      await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), expectedError);
      assert.equal(sent.mock.callCount(), 1);
      assert.deepEqual(rig.jobs(), [["printing", null, null]]);
      assert.equal(rig.bed(), "printing");
      assert.deepEqual(rig.takeEvents(), [], "Nobody hears of a cancel that was not saved");
      const startsBefore = rig.starts.mock.callCount();
      const startOpts = { confirmWarnings: false, allowDuplicate: true, overrideQueue: true };
      await assert.rejects(
        rig.hub.printService.startUploadedPrint(rig.user, K1, "direct.gcode", upload(), startOpts),
        expectedError,
      );
      await assert.rejects(
        rig.hub.printService.startStagedPrint(rig.user, K1, stagedUploadId!, startOpts),
        expectedError,
      );
      await assert.rejects(
        rig.hub.queueService.startQueuedItem(rig.user, queuedItem!.id, {
          printerId: K1,
          confirmWarnings: false,
        }),
        expectedError,
      );
      assert.equal(rig.starts.mock.callCount(), startsBefore, "Nothing may reach the printer");
      await assert.rejects(rig.confirm(), expectedError);

      pass(t, TEN_MINUTES);
      rig.accept();
      pass(t, 15_000);
      rig.hub.queueService.deleteItem(rig.user, queuedItem!.id);

      assert.deepEqual(rig.jobs(), [["canceled", respondedAt, null]]);
      assert.equal(rig.bed(), "occupied");
      assert.deepEqual(rig.takeEvents(), ["job canceled", "bed occupied"]);
      assert.deepEqual(terminalAudits(rig), [
        { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
      ]);
      assert.equal(sent.mock.callCount(), 1, "Only the write is repeated, never the physical command");
      await assertNoStart(rig, { code: "BED_NOT_CONFIRMED" });

      await rig.confirm();
      pass(t, TEN_MINUTES);
      assert.equal(rig.bed(), "clear_confirmed");
    });
  }

  it("keeps one audit entry for each person when two people cancel while SQLite refuses", async (t) => {
    const rig = await openRig(t);
    const john = rig.hub.usersRepo.create({
      username: "john.doe",
      displayName: "John Doe",
      passwordHash: "unused",
      role: "member",
    });
    const id = await rig.printing();
    const sent = t.mock.method(MockPrinterAdapter.prototype, "cancel");

    rig.refuse(JOB_END);
    pass(t, 60_000);
    const firstCancelAt = new Date().toISOString();
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);
    pass(t, 60_000);
    await assert.rejects(rig.hub.printService.cancelPrint(john, K1), /no:/);
    pass(t, 60_000);
    await assert.rejects(rig.hub.printService.cancelPrint(john, K1), /no:/);
    assert.equal(sent.mock.callCount(), 3);

    rig.accept();
    pass(t, 15_000);

    assert.deepEqual(rig.jobs(), [["canceled", firstCancelAt, null]]);
    assert.equal(rig.bed(), "occupied");
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
      { action: "print.canceled", userId: john.id, details: { jobId: id } },
    ]);
  });

  it("keeps completed from the printer and still records the person's cancel when SQLite refuses both", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    pass(t, 60_000);
    const completedAt = new Date().toISOString();

    rig.refuse(JOB_END);
    rig.report.onJobCompleted(K1, id);
    pass(t, 60_000);
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);

    rig.accept();
    pass(t, 15_000);

    assert.deepEqual(rig.jobs(), [["completed", completedAt, null]]);
    assert.equal(rig.bed(), "occupied");
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.completed", userId: null, details: { jobId: id } },
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
    ]);
  });

  it("does not undo a bed confirmation made right after SQLite recovers, before the retry timer fires", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    rig.refuse(JOB_END);
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);

    rig.accept();
    await rig.confirm();
    pass(t, TEN_MINUTES);

    assert.deepEqual(jobStates(rig), ["canceled"]);
    assert.equal(rig.bed(), "clear_confirmed");
    assert.deepEqual(actions(rig).slice(-2), ["print.canceled", "bed.confirmed_clear"]);
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
    ]);
    await rig.start();
    assert.equal(rig.starts.mock.callCount(), 2);
  });

  it("keeps the first end time when the same person cancels again once SQLite accepts", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    const sent = t.mock.method(MockPrinterAdapter.prototype, "cancel");
    rig.refuse(JOB_END);
    const firstCancelAt = new Date().toISOString();
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);

    pass(t, 60_000);
    rig.accept();
    await rig.hub.printService.cancelPrint(rig.user, K1);
    pass(t, TEN_MINUTES);

    assert.deepEqual(rig.jobs(), [["canceled", firstCancelAt, null]]);
    assert.equal(rig.bed(), "occupied");
    assert.equal(sent.mock.callCount(), 2);
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
    ]);

    await rig.confirm();
    pass(t, TEN_MINUTES);
    assert.equal(rig.bed(), "clear_confirmed");
  });

  it("preserves the first end time and actor order when another person cancels after SQLite recovers", async (t) => {
    const rig = await openRig(t);
    const john = rig.hub.usersRepo.create({
      username: "john.doe",
      displayName: "John Doe",
      passwordHash: "unused",
      role: "member",
    });
    const id = await rig.printing();
    const sent = t.mock.method(MockPrinterAdapter.prototype, "cancel");
    rig.refuse(JOB_END);
    const firstCancelAt = new Date().toISOString();
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);

    pass(t, 60_000);
    rig.accept();
    await rig.hub.printService.cancelPrint(john, K1);
    pass(t, TEN_MINUTES);

    assert.deepEqual(rig.jobs(), [["canceled", firstCancelAt, null]]);
    assert.equal(rig.bed(), "occupied");
    assert.equal(sent.mock.callCount(), 2);
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
      { action: "print.canceled", userId: john.id, details: { jobId: id } },
    ]);

    await rig.confirm();
    pass(t, TEN_MINUTES);
    assert.equal(rig.bed(), "clear_confirmed");
  });

  it("keeps the first end time and tries SQLite once when the same person retries while SQLite still refuses", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    const sent = t.mock.method(MockPrinterAdapter.prototype, "cancel");
    rig.refuse(JOB_END);
    const firstCancelAt = new Date().toISOString();
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);

    pass(t, 60_000);
    const refusalsBefore = rig.refusals();
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);
    assert.equal(rig.refusals(), refusalsBefore + 1);

    rig.accept();
    pass(t, TEN_MINUTES);

    assert.deepEqual(rig.jobs(), [["canceled", firstCancelAt, null]]);
    assert.equal(rig.bed(), "occupied");
    assert.equal(sent.mock.callCount(), 2);
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
    ]);
  });

  for (const until of ["auto", "same", "other", "confirm", "other-then-confirm"] as const) {
    for (const order of ["early", "late", "none"] as const) {
      it(`preserves outcome, end time, and actor order with ${order} printer end and recovery by ${until}`, async (t) => {
        const rig = await openRig(t);
        const john = rig.hub.usersRepo.create({
          username: "john.doe",
          displayName: "John Doe",
          passwordHash: "unused",
          role: "member",
        });
        const id = await rig.printing();
        const sent = t.mock.method(MockPrinterAdapter.prototype, "cancel");
        const baseMs = Date.now();

        rig.refuse(JOB_END);
        if (order === "early") rig.report.onJobCompleted(K1, id);
        pass(t, 60_000);
        await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);
        pass(t, 60_000);
        if (order === "late") rig.report.onJobCompleted(K1, id);
        pass(t, 60_000);

        rig.accept();
        const repeat = until === "same" || until === "other" || until === "other-then-confirm";
        const confirm = until === "confirm" || until === "other-then-confirm";
        if (repeat) {
          await rig.hub.printService.cancelPrint(until === "same" ? rig.user : john, K1);
        }
        if (confirm) await rig.confirm();
        pass(t, TEN_MINUTES);

        const expectedState = order === "early" ? "completed" : "canceled";
        const expectedFinishedAt = new Date(baseMs + (order === "early" ? 0 : 60_000)).toISOString();
        const expectedAudits = [
          ...(order === "early"
            ? [{ action: "print.completed", userId: null, details: { jobId: id } }]
            : []),
          { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
          ...(repeat && until !== "same"
            ? [{ action: "print.canceled", userId: john.id, details: { jobId: id } }]
            : []),
        ];
        assert.deepEqual(rig.jobs(), [[expectedState, expectedFinishedAt, null]]);
        assert.deepEqual(terminalAudits(rig), expectedAudits);
        assert.equal(rig.bed(), confirm ? "clear_confirmed" : "occupied");
        assert.equal(sent.mock.callCount(), repeat ? 2 : 1);
      });
    }
  }

  for (const secondActor of ["same", "other"] as const) {
    it(`preserves refused start order ahead of pending cancel when ${secondActor} person cancels after SQLite recovers`, async (t) => {
      const rig = await openRig(t);
      const john = rig.hub.usersRepo.create({
        username: "john.doe",
        displayName: "John Doe",
        passwordHash: "unused",
        role: "member",
      });
      const [item] = await rig.hub.queueService.enqueueUploaded(rig.user, "q.gcode", upload(), {
        targetScope: "printer",
        targetPrinterId: K1,
        copies: 1,
        confirmWarnings: false,
      });
      rig.starts.mock.mockImplementationOnce(async () => {
        rig.refuseEverything();
        throw new AppError("PRINTER_OFFLINE", 503, { preStartConfirmedNotStarted: true });
      });
      await assert.rejects(
        rig.hub.queueService.startQueuedItem(rig.user, item!.id, {
          printerId: K1,
          confirmWarnings: false,
        }),
      );

      pass(t, 60_000);
      await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /readonly/);
      pass(t, 60_000);
      rig.accept();
      await rig.hub.printService.cancelPrint(secondActor === "same" ? rig.user : john, K1);
      pass(t, TEN_MINUTES);

      const queueRow = rig.db.prepare("SELECT status FROM print_queue WHERE id = ?").get(item!.id)!;
      assert.equal(queueRow.status, "dispatched");
      assert.deepEqual(jobStates(rig), ["failed"]);
      assert.equal(rig.bed(), "occupied");
      const failedAudits = rig
        .audits()
        .filter(({ action }) => action === "print.start_failed")
        .map(({ details }) => details.requeuedPreStart);
      assert.deepEqual(failedAudits, [false]);
      const expectedActors = secondActor === "same" ? [rig.user.id] : [rig.user.id, john.id];
      assert.deepEqual(
        terminalAudits(rig).map(({ userId }) => userId),
        expectedActors,
      );

      await rig.confirm();
      pass(t, TEN_MINUTES);
      assert.equal(rig.bed(), "clear_confirmed");
    });
  }

  for (const path of ["request", "event"] as const) {
    for (const action of ["pause", "resume"] as const) {
      for (const timing of ["still-refused", "recovered"] as const) {
        it(`blocks stale ${path} ${action} while a manual cancel is pending (${timing})`, async (t) => {
          const rig = await openRig(t);
          const id = await rig.printing();
          const adapter = rig.adapter();
          if (action === "resume") await rig.hub.printService.pausePrint(rig.user, K1);
          const sent = t.mock.method(adapter, action);

          rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.canceled'");
          const canceledAt = new Date().toISOString();
          await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);
          if (path === "request") {
            adapter.simulateExternalPrint("external-after-cancel.gcode");
            if (action === "resume") await adapter.pause();
          }
          rig.takeEvents();
          const auditsBefore = rig.audits().length;

          if (timing === "recovered") rig.accept();
          if (path === "request") {
            const call = rig.hub.printService[`${action}Print`](rig.user, K1);
            await assert.rejects(call, timing === "recovered" ? INACTIVE_JOB : /no:/);
          } else {
            rig.report[action === "pause" ? "onJobPaused" : "onJobResumed"](K1, id);
          }

          const staleEvents = rig
            .takeEvents()
            .filter((entry) => entry === "job printing" || entry === "job paused");
          const staleAudits = rig
            .audits()
            .slice(auditsBefore)
            .filter(({ action: a }) => a === "print.paused" || a === "print.resumed");
          assert.deepEqual([sent.mock.callCount(), staleEvents.length, staleAudits.length], [0, 0, 0]);

          if (timing !== "recovered") rig.accept();
          pass(t, TEN_MINUTES);
          assert.deepEqual(rig.jobs(), [["canceled", canceledAt, null]]);
          assert.deepEqual(terminalAudits(rig), [
            { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
          ]);
        });
      }
    }
  }

  for (const timing of ["still-refused", "recovered"] as const) {
    it(`blocks stale pausePrint while a refused start is pending (${timing})`, async (t) => {
      const rig = await openRig(t);
      const [item] = await rig.hub.queueService.enqueueUploaded(rig.user, "q.gcode", upload(), {
        targetScope: "printer",
        targetPrinterId: K1,
        copies: 1,
        confirmWarnings: false,
      });
      rig.starts.mock.mockImplementationOnce(async () => {
        rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.start_failed'");
        throw new AppError("PRINTER_OFFLINE", 503, { preStartConfirmedNotStarted: true });
      });
      await assert.rejects(
        rig.hub.queueService.startQueuedItem(rig.user, item!.id, {
          printerId: K1,
          confirmWarnings: false,
        }),
      );
      const adapter = rig.adapter();
      const sent = t.mock.method(adapter, "pause");
      adapter.simulateExternalPrint("external-after-refusal.gcode");
      rig.takeEvents();

      if (timing === "recovered") rig.accept();
      const call = rig.hub.printService.pausePrint(rig.user, K1);
      await assert.rejects(call, timing === "recovered" ? INACTIVE_JOB : /no:/);
      assert.equal(sent.mock.callCount(), 0);
      assert.ok(!actions(rig).includes("print.paused"));

      if (timing !== "recovered") rig.accept();
      pass(t, TEN_MINUTES);
      assert.deepEqual(jobStates(rig), ["failed"]);
      assert.equal(rig.db.prepare("SELECT status FROM print_queue WHERE id = ?").get(item!.id)!.status, "queued");
    });
  }

  it("preserves external pause/resume without a Hub job and controls on other printers", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    const enderAdapter = rig.adapter(ENDER);
    const k1Adapter = rig.adapter(K1);
    const enderPause = t.mock.method(enderAdapter, "pause");
    const enderResume = t.mock.method(enderAdapter, "resume");
    const k1Pause = t.mock.method(k1Adapter, "pause");

    rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.canceled'");
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);

    // Independent printer with a legitimate external print (no Hub job) still accepts pause & resume.
    enderAdapter.simulateExternalPrint("ender-local.gcode");
    await rig.hub.printService.pausePrint(rig.user, ENDER);
    await rig.hub.printService.resumePrint(rig.user, ENDER);
    assert.deepEqual([enderPause.mock.callCount(), enderResume.mock.callCount()], [1, 1]);

    // K1 still rejects stale pause while its cancel is pending.
    await assert.rejects(rig.hub.printService.pausePrint(rig.user, K1), /no:/);
    assert.equal(k1Pause.mock.callCount(), 0);

    // Once K1's cancel settles and no Hub job is active, legitimate external pause on K1 works again.
    rig.accept();
    pass(t, TEN_MINUTES);
    k1Adapter.simulateExternalPrint("k1-local.gcode");
    await rig.hub.printService.pausePrint(rig.user, K1);
    assert.equal(k1Pause.mock.callCount(), 1);
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
    ]);
  });

  it("still allows pausePrint when only the queue item settlement is pending for an active print", async (t) => {
    const rig = await openRig(t);
    const [item] = await rig.hub.queueService.enqueueUploaded(rig.user, "q.gcode", upload(), {
      targetScope: "printer",
      targetPrinterId: K1,
      copies: 1,
      confirmWarnings: false,
    });
    const originalStart = MockPrinterAdapter.prototype.startPrint;
    rig.starts.mock.mockImplementationOnce(async function (this: MockPrinterAdapter, req) {
      await originalStart.call(this, req);
      rig.refuse("UPDATE ON main.print_queue WHEN NEW.status = 'dispatched'");
    });
    await assert.rejects(
      rig.hub.queueService.startQueuedItem(rig.user, item!.id, {
        printerId: K1,
        confirmWarnings: false,
      }),
    );
    const sent = t.mock.method(rig.adapter(), "pause");
    await rig.hub.printService.pausePrint(rig.user, K1);
    assert.equal(sent.mock.callCount(), 1);
    assert.deepEqual(jobStates(rig), ["paused"]);

    rig.accept();
    pass(t, TEN_MINUTES);
    assert.equal(rig.db.prepare("SELECT status FROM print_queue WHERE id = ?").get(item!.id)!.status, "dispatched");
  });

  it("skips pause persistence when a preempting cancel fails in SQLite while pause is in flight", async (t) => {
    const rig = await openRig(t);
    const id = await rig.printing();
    let releasePause!: () => void;
    const pauseGate = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    t.mock.method(rig.adapter(), "pause", async () => {
      await pauseGate;
    });

    const pausePromise = rig.hub.printService.pausePrint(rig.user, K1);
    rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.canceled'");
    const canceledAt = new Date().toISOString();
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);
    rig.takeEvents();

    releasePause();
    await assert.rejects(pausePromise, /no:/);
    assert.deepEqual(rig.takeEvents(), []);
    assert.ok(!actions(rig).includes("print.paused"));

    rig.accept();
    pass(t, TEN_MINUTES);
    assert.deepEqual(rig.jobs(), [["canceled", canceledAt, null]]);
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: id } },
    ]);
  });

  it("does not touch a later job started on the same printer", async (t) => {
    const rig = await openRig(t);
    const firstId = await rig.printing();
    rig.refuse(JOB_END);
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, K1), /no:/);

    rig.accept();
    await rig.confirm();
    const { job: second } = await rig.start();
    rig.takeEvents();
    pass(t, TEN_MINUTES);

    assert.deepEqual(jobStates(rig), ["canceled", "printing"]);
    assert.equal(rig.bed(), "printing");
    assert.deepEqual(rig.takeEvents(), []);
    assert.deepEqual(terminalAudits(rig), [
      { action: "print.canceled", userId: rig.user.id, details: { jobId: firstId } },
    ]);
    assert.notEqual(second.id, firstId);
  });
});

describe("An Ender manual cancel preserves both machine and person audit entries", () => {
  async function openEnderCancelRig(t: TestContext) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-ender-cancel-"));
    const daemon = new SimulatedMarlinDaemon();
    const daemonUrl = await daemon.start();

    const db = openDatabase(":memory:");
    const config = loadHubConfig({
      LAPIN_DB_PATH: ":memory:",
      LAPIN_GCODE_DIR: dir,
      LAPIN_SEED_MOCK_PRINTERS: "false",
      LAPIN_SERIAL_DAEMON_URL: daemonUrl,
      LAPIN_SERIAL_IPC_TOKEN: SIMULATED_MARLIN_IPC_TOKEN,
    });
    const hub = await createHubServices(config, db, { onSessionsRevoked: () => {} });
    t.after(async () => {
      await hub.dispose();
      db.close();
      await daemon.stop();
      await rm(dir, { recursive: true, force: true });
    });

    const user: SessionUser = hub.usersRepo.create({
      username: "jane.doe",
      displayName: "Jane Doe",
      passwordHash: "unused",
      role: "master_admin",
    });
    const printer = await hub.printerService.createPrinter(user, {
      name: "Ender-3 V2 Cancel Test",
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
      maxNozzleTemp: 250,
      maxBedTemp: 100,
      connectionConfig: { type: "marlin-serial", devicePath: "/dev/lapin-ender-1", baudRate: 115200 },
      cameraUrl: null,
      maintenanceMode: false,
    });
    await hub.printerService.confirmBedClear(user, printer.id, { mode: "local", confirmedTwice: true });
    const { job } = await hub.printService.startUploadedPrint(
      user,
      printer.id,
      "part.gcode",
      Readable.from([Buffer.from(ENDER_GCODE)]),
      { confirmWarnings: false, allowDuplicate: true },
    );

    const cancelAudits = () =>
      db
        .prepare(
          `SELECT action, user_id, details_json FROM audit_log
           WHERE printer_id = ? AND action = 'print.canceled' ORDER BY rowid`,
        )
        .all(printer.id)
        .map((row) => ({
          action: String(row.action),
          userId: row.user_id === null ? null : String(row.user_id),
          details: JSON.parse(String(row.details_json)) as Record<string, unknown>,
        }));

    return {
      db,
      hub,
      user,
      printerId: printer.id,
      jobId: job.id,
      cancelCalls: () => daemon.cancelCalls(printer.id),
      cancelAudits,
      refuse: () =>
        db.exec(`CREATE TEMP TRIGGER refusal BEFORE ${JOB_END}
          BEGIN SELECT RAISE(ABORT, 'refused by test'); END`),
      accept: () => db.exec("DROP TRIGGER IF EXISTS temp.refusal"),
    };
  }

  it("writes the daemon entry without actor and the person's entry when SQLite accepts", async (t) => {
    const rig = await openEnderCancelRig(t);
    await rig.hub.printService.cancelPrint(rig.user, rig.printerId);
    assert.equal(rig.cancelCalls(), 1);
    assert.equal(rig.hub.printerService.requirePrinter(rig.printerId).bedState, "occupied");
    assert.deepEqual(rig.cancelAudits(), [
      { action: "print.canceled", userId: null, details: { jobId: rig.jobId, source: "printer_or_daemon" } },
      { action: "print.canceled", userId: rig.user.id, details: { jobId: rig.jobId } },
    ]);
  });

  it("keeps both the daemon entry and the person's entry when SQLite refuses and recovers", async (t) => {
    const logs = t.mock.method(console, "error", () => {});
    const rig = await openEnderCancelRig(t);
    rig.refuse();
    await assert.rejects(rig.hub.printService.cancelPrint(rig.user, rig.printerId), /refused by test/);
    assert.equal(rig.cancelCalls(), 1);
    assert.deepEqual(rig.cancelAudits(), []);

    rig.accept();
    await rig.hub.printerService.confirmBedClear(rig.user, rig.printerId, {
      mode: "local",
      confirmedTwice: true,
    });
    assert.equal(rig.cancelCalls(), 1);
    assert.equal(rig.hub.printerService.requirePrinter(rig.printerId).bedState, "clear_confirmed");
    assert.deepEqual(rig.cancelAudits(), [
      { action: "print.canceled", userId: null, details: { jobId: rig.jobId, source: "printer_or_daemon" } },
      { action: "print.canceled", userId: rig.user.id, details: { jobId: rig.jobId } },
    ]);
    assert.ok(logs.mock.callCount() >= 1);
  });

  for (const secondActor of ["same", "other"] as const) {
    it(`preserves the daemon entry and actor order when ${secondActor} person retries after SQLite recovers`, async (t) => {
      t.mock.method(console, "error", () => {});
      const rig = await openEnderCancelRig(t);
      const john = rig.hub.usersRepo.create({
        username: "john.doe",
        displayName: "John Doe",
        passwordHash: "unused",
        role: "member",
      });
      rig.refuse();
      await assert.rejects(rig.hub.printService.cancelPrint(rig.user, rig.printerId), /refused by test/);
      const afterFirstCancelMs = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 25));

      rig.accept();
      await rig.hub.printService.cancelPrint(secondActor === "same" ? rig.user : john, rig.printerId);

      const job = rig.db.prepare("SELECT state, finished_at FROM jobs WHERE id = ?").get(rig.jobId) as {
        state: string;
        finished_at: string;
      };
      assert.equal(job.state, "canceled");
      assert.ok(Date.parse(job.finished_at) <= afterFirstCancelMs, "Must keep the first machine end time");
      assert.equal(rig.cancelCalls(), 2);
      assert.equal(rig.hub.printerService.requirePrinter(rig.printerId).bedState, "occupied");
      assert.deepEqual(rig.cancelAudits(), [
        { action: "print.canceled", userId: null, details: { jobId: rig.jobId, source: "printer_or_daemon" } },
        { action: "print.canceled", userId: rig.user.id, details: { jobId: rig.jobId } },
        ...(secondActor === "other"
          ? [{ action: "print.canceled", userId: john.id, details: { jobId: rig.jobId } }]
          : []),
      ]);
    });
  }
});
