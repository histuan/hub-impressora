import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import type { HubEvent, SessionUser } from "@lapin/shared";
import { createHubServices, type HubServices } from "../../dist/composition.js";
import { loadHubConfig } from "../../dist/config.js";
import { openDatabase } from "../../dist/db/database.js";
import {
  ENDER_GCODE,
  SIMULATED_MARLIN_IPC_TOKEN,
  SimulatedMarlinDaemon,
} from "./simulated-marlin-daemon.js";

const upload = () => Readable.from([Buffer.from(ENDER_GCODE)]);

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `Condition not met within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function openEnderRestartRig(
  t: TestContext,
  options?: { secondPrinter?: "printing" | "idle" },
) {
  t.mock.method(console, "error", () => {});
  const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-ender-boot-"));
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

  const openHubs: HubServices[] = [];
  const startHub = async () => {
    const hub = await createHubServices(config, db, { onSessionsRevoked: () => {} });
    openHubs.push(hub);
    return hub;
  };
  const disposeHub = async (hub: HubServices) => {
    await hub.dispose();
    const idx = openHubs.indexOf(hub);
    if (idx !== -1) openHubs.splice(idx, 1);
  };

  t.after(async () => {
    for (const hub of openHubs.splice(0).reverse()) {
      await hub.dispose();
    }
    db.close();
    await daemon.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const hub1 = await startHub();
  const user: SessionUser = hub1.usersRepo.create({
    username: "jane.doe",
    displayName: "Jane Doe",
    passwordHash: "unused",
    role: "master_admin",
  });

  const createEnder = (name: string, devicePath: string) =>
    hub1.printerService.createPrinter(user, {
      name,
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
      maxNozzleTemp: 250,
      maxBedTemp: 100,
      connectionConfig: { type: "marlin-serial", devicePath, baudRate: 115200 },
      cameraUrl: null,
      maintenanceMode: false,
    });
  const confirmBed = (hub: HubServices, printerId: string) =>
    hub.printerService.confirmBedClear(user, printerId, {
      mode: "local",
      confirmedTwice: true,
    });
  const startPrint = (hub: HubServices, printerId: string, filename = "next.gcode") =>
    hub.printService.startUploadedPrint(user, printerId, filename, upload(), {
      confirmWarnings: false,
      allowDuplicate: true,
    });

  const printer = await createEnder("Ender-3 V2 Boot Test", "/dev/lapin-ender-1");
  await confirmBed(hub1, printer.id);
  const { job } = await startPrint(hub1, printer.id, "part.gcode");

  let secondPrinterId: string | null = null;
  let secondJobId: string | null = null;
  if (options?.secondPrinter) {
    const printer2 = await createEnder("Ender-3 V2 Bench 2", "/dev/lapin-ender-2");
    secondPrinterId = printer2.id;
    if (options.secondPrinter === "printing") {
      await confirmBed(hub1, printer2.id);
      secondJobId = (await startPrint(hub1, printer2.id, "part-2.gcode")).job.id;
    }
  }

  // Shut down Hub #1 cleanly while the daemon keeps active prints running.
  await disposeHub(hub1);

  const refuse = (writes: string) =>
    db.exec(`CREATE TEMP TRIGGER refusal BEFORE ${writes}
      BEGIN SELECT RAISE(ABORT, 'refused by test'); END`);
  const refuseEverything = () => db.exec("PRAGMA query_only = ON");
  const accept = () => db.exec("PRAGMA query_only = OFF; DROP TRIGGER IF EXISTS temp.refusal");

  const watchOccupied = () => {
    let attempts = 0;
    db.function("count_occupied_attempt", () => {
      attempts += 1;
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER watch_occupied
      BEFORE UPDATE ON main.printers WHEN NEW.bed_state = 'occupied'
      BEGIN SELECT count_occupied_attempt(); END`);
    return () => attempts;
  };

  const jobRow = (id = job.id) => {
    const row = db
      .prepare("SELECT state, finished_at, error_code FROM jobs WHERE id = ?")
      .get(id) as { state: string; finished_at: string | null; error_code: string | null };
    return { ...row };
  };
  const bedState = (printerId = printer.id) => {
    const row = db
      .prepare("SELECT bed_state, bed_confirmed_by, bed_confirmed_at FROM printers WHERE id = ?")
      .get(printerId) as {
      bed_state: string;
      bed_confirmed_by: string | null;
      bed_confirmed_at: string | null;
    };
    return { ...row };
  };
  const terminalAudits = (printerId = printer.id) =>
    db
      .prepare(
        `SELECT action, user_id, details_json FROM audit_log
         WHERE printer_id = ? AND action IN ('print.completed', 'print.canceled', 'print.failed')
         ORDER BY rowid`,
      )
      .all(printerId)
      .map((row) => ({
        action: String(row.action),
        userId: row.user_id === null ? null : String(row.user_id),
        details: JSON.parse(String(row.details_json)) as Record<string, unknown>,
      }));

  const assertPendingProtected = async (hub: HubServices, printerId = printer.id) => {
    const startsBefore = daemon.printStarts(printerId);
    await assert.rejects(startPrint(hub, printerId, "blocked.gcode"), /refused by test/);
    await assert.rejects(confirmBed(hub, printerId), /refused by test/);
    assert.equal(daemon.printStarts(printerId), startsBefore);
  };

  return {
    db,
    daemon,
    user,
    printerId: printer.id,
    jobId: job.id,
    secondPrinterId,
    secondJobId,
    startHub,
    disposeHub,
    confirmBed,
    startPrint,
    refuse,
    refuseEverything,
    accept,
    watchOccupied,
    jobRow,
    bedState,
    terminalAudits,
    assertPendingProtected,
  };
}

describe("Ender restart reconciliation transactions", () => {
  const BED_OCCUPIED = "UPDATE ON main.printers WHEN NEW.bed_state = 'occupied'";
  const TERMINAL_AUDIT =
    "INSERT ON main.audit_log WHEN NEW.action IN ('print.completed', 'print.canceled', 'print.failed')";

  for (const outcome of ["completed", "canceled", "failed"] as const) {
    for (const [refusalLabel, refusalSql] of [
      ["bed occupied", BED_OCCUPIED],
      ["audit entry", TERMINAL_AUDIT],
    ] as const) {
      it(`starts with pending protection when SQLite refuses ${outcome} ${refusalLabel}, then recovers whole`, async (t) => {
        const rig = await openEnderRestartRig(t);
        rig.daemon.finishOffline(rig.printerId, outcome);

        // 1st boot: selective refusal keeps the Hub running while blocking this printer and rolling back partial writes.
        rig.refuse(refusalSql);
        const hub1 = await rig.startHub();
        await rig.assertPendingProtected(hub1);
        await rig.disposeHub(hub1);
        assert.deepEqual(rig.jobRow(), {
          state: "printing",
          finished_at: null,
          error_code: null,
        });
        assert.equal(rig.bedState().bed_state, "printing");
        assert.deepEqual(rig.terminalAudits(), []);

        // 2nd boot: database accepts -> job, occupied bed, and single actorless audit commit together.
        rig.accept();
        const hub2 = await rig.startHub();
        const savedJob = rig.jobRow();
        assert.equal(savedJob.state, outcome);
        assert.notEqual(savedJob.finished_at, null);
        assert.equal(savedJob.error_code, outcome === "failed" ? "ADAPTER_ERROR" : null);
        assert.deepEqual(rig.bedState(), {
          bed_state: "occupied",
          bed_confirmed_by: null,
          bed_confirmed_at: null,
        });
        assert.deepEqual(rig.terminalAudits(), [
          {
            action: `print.${outcome}`,
            userId: null,
            details: { jobId: rig.jobId, reason: "hub_restarted_reconciled" },
          },
        ]);

        // After recovery: starting a new print is refused until bed confirmation.
        const startsBefore = rig.daemon.printStarts(rig.printerId);
        await assert.rejects(rig.startPrint(hub2, rig.printerId), { code: "BED_NOT_CONFIRMED" });
        assert.equal(rig.daemon.printStarts(rig.printerId), startsBefore);

        // Confirm bed, then run a 3rd boot: audit is not repeated and bed confirmation is revoked.
        await rig.confirmBed(hub2, rig.printerId);
        assert.equal(rig.bedState().bed_state, "clear_confirmed");
        await rig.disposeHub(hub2);

        const hub3 = await rig.startHub();
        assert.equal(rig.terminalAudits().length, 1);
        assert.deepEqual(rig.bedState(), {
          bed_state: "unknown",
          bed_confirmed_by: null,
          bed_confirmed_at: null,
        });
        await assert.rejects(rig.startPrint(hub3, rig.printerId, "after-3rd-boot.gcode"), {
          code: "BED_NOT_CONFIRMED",
        });
      });
    }
  }

  it("keeps the job open when restart without proof fails on audit, then reconciles failed + unknown + one audit", async (t) => {
    const rig = await openEnderRestartRig(t);
    rig.daemon.forgetAll();
    const occupiedAttempts = rig.watchOccupied();

    // 1st boot: selective audit refusal starts Hub with job open and protected, bed never occupied.
    rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.failed'");
    const hub1 = await rig.startHub();
    await rig.assertPendingProtected(hub1);
    await rig.disposeHub(hub1);
    assert.deepEqual(rig.jobRow(), {
      state: "printing",
      finished_at: null,
      error_code: null,
    });
    assert.equal(rig.bedState().bed_state, "printing");
    assert.deepEqual(rig.terminalAudits(), []);
    assert.equal(occupiedAttempts(), 0);

    // 2nd boot: recovers with failed job, unknown bed (never occupied), and one audit entry.
    rig.accept();
    const hub2 = await rig.startHub();
    const savedJob = rig.jobRow();
    assert.equal(savedJob.state, "failed");
    assert.notEqual(savedJob.finished_at, null);
    assert.equal(savedJob.error_code, "ADAPTER_ERROR");
    assert.deepEqual(rig.bedState(), {
      bed_state: "unknown",
      bed_confirmed_by: null,
      bed_confirmed_at: null,
    });
    assert.deepEqual(rig.terminalAudits(), [
      {
        action: "print.failed",
        userId: null,
        details: { jobId: rig.jobId, reason: "hub_restarted_reconciled" },
      },
    ]);
    assert.equal(occupiedAttempts(), 0);

    // Starting a new print stays refused until bed confirmation.
    const startsBefore = rig.daemon.printStarts(rig.printerId);
    await assert.rejects(rig.startPrint(hub2, rig.printerId), { code: "BED_NOT_CONFIRMED" });
    assert.equal(rig.daemon.printStarts(rig.printerId), startsBefore);

    // Confirm bed, then 3rd boot: does not repeat audit and revokes bed confirmation to unknown.
    await rig.confirmBed(hub2, rig.printerId);
    assert.equal(rig.bedState().bed_state, "clear_confirmed");
    await rig.disposeHub(hub2);

    await rig.startHub();
    assert.equal(rig.terminalAudits().length, 1);
    assert.deepEqual(rig.bedState(), {
      bed_state: "unknown",
      bed_confirmed_by: null,
      bed_confirmed_at: null,
    });
    assert.equal(occupiedAttempts(), 0);
  });

  for (const [label, outcome, bed] of [
    ["with proof", "completed", "occupied"],
    ["without proof", "failed", "unknown"],
  ] as const) {
    it(`recovers in-process after selective boot refusal ${label}, preserving boot time, event order, and next job`, async (t) => {
      const rig = await openEnderRestartRig(t);
      const occupiedAttempts = rig.watchOccupied();
      if (outcome === "completed") rig.daemon.finishOffline(rig.printerId, outcome);
      else rig.daemon.forgetAll();

      rig.refuse(TERMINAL_AUDIT);
      const bootStartedAt = Date.now();
      const hub = await rig.startHub();
      const bootFinishedAt = Date.now();

      const announced: string[] = [];
      hub.eventBus.subscribe((event: HubEvent) => {
        if (event.type === "job.updated" && event.job.id === rig.jobId) {
          announced.push(`job ${event.job.state}`);
        } else if (event.type === "printer.bed_state" && event.printerId === rig.printerId) {
          announced.push(`bed ${event.bedState}`);
        }
      });

      await rig.assertPendingProtected(hub);
      assert.deepEqual(announced, [], "Must not announce an end before SQLite commits it");

      await new Promise((r) => setTimeout(r, 30));
      rig.accept();
      await waitUntil(() => rig.jobRow().state !== "printing");

      const saved = rig.jobRow();
      assert.equal(saved.state, outcome);
      assert.notEqual(saved.finished_at, null);
      const savedMs = Date.parse(saved.finished_at!);
      assert.ok(
        savedMs >= bootStartedAt && savedMs <= bootFinishedAt,
        "Must keep the reconciliation timestamp captured at boot, not retry time",
      );
      assert.equal(rig.bedState().bed_state, bed);
      assert.deepEqual(rig.terminalAudits(), [
        {
          action: `print.${outcome}`,
          userId: null,
          details: { jobId: rig.jobId, reason: "hub_restarted_reconciled" },
        },
      ]);
      assert.deepEqual(announced, [`job ${outcome}`, `bed ${bed}`]);
      if (outcome === "failed") assert.equal(occupiedAttempts(), 0);

      const startsBefore = rig.daemon.printStarts(rig.printerId);
      await assert.rejects(rig.startPrint(hub, rig.printerId), { code: "BED_NOT_CONFIRMED" });
      assert.equal(rig.daemon.printStarts(rig.printerId), startsBefore);

      // Confirm bed and start a second job on the same printer: the settled boot end must not touch it.
      await rig.confirmBed(hub, rig.printerId);
      const { job: nextJob } = await rig.startPrint(hub, rig.printerId, "second.gcode");
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(rig.jobRow(rig.jobId).state, outcome);
      assert.equal(rig.jobRow(nextJob.id).state, "printing");
      assert.equal(rig.bedState().bed_state, "printing");
      assert.equal(rig.terminalAudits().length, 1);
    });

    it(`does not overwrite a bed confirmation made right after SQLite accepts (${label})`, async (t) => {
      const rig = await openEnderRestartRig(t);
      if (outcome === "completed") rig.daemon.finishOffline(rig.printerId, outcome);
      else rig.daemon.forgetAll();

      rig.refuse(TERMINAL_AUDIT);
      const hub = await rig.startHub();
      rig.accept();
      await rig.confirmBed(hub, rig.printerId);
      await new Promise((r) => setTimeout(r, 350));

      assert.equal(rig.jobRow().state, outcome);
      assert.equal(rig.bedState().bed_state, "clear_confirmed");
      assert.equal(rig.terminalAudits().length, 1);
      const { job: nextJob } = await rig.startPrint(hub, rig.printerId, "after-confirm.gcode");
      assert.equal(rig.jobRow(nextJob.id).state, "printing");
      assert.equal(rig.jobRow(rig.jobId).state, outcome);
    });
  }

  it("keeps a second Ender controllable while the first Ender has a selective boot refusal", async (t) => {
    const rig = await openEnderRestartRig(t, { secondPrinter: "printing" });
    const ender2 = rig.secondPrinterId!;
    const job2 = rig.secondJobId!;
    rig.daemon.finishOffline(rig.printerId, "completed");

    rig.refuse(TERMINAL_AUDIT);
    const hub = await rig.startHub();

    // Ender 1 is protected until SQLite accepts, while Ender 2 remains live and controllable.
    await rig.assertPendingProtected(hub, rig.printerId);
    assert.equal(rig.jobRow(job2).state, "printing");
    await hub.printService.pausePrint(rig.user, ender2);
    assert.equal(rig.jobRow(job2).state, "paused");
    await hub.printService.resumePrint(rig.user, ender2);
    assert.equal(rig.jobRow(job2).state, "printing");

    // Once SQLite accepts, Ender 1 recovers whole and Ender 2 is unaffected.
    rig.accept();
    await waitUntil(() => rig.jobRow(rig.jobId).state === "completed");
    assert.equal(rig.bedState(rig.printerId).bed_state, "occupied");
    assert.equal(rig.terminalAudits(rig.printerId).length, 1);
    assert.equal(rig.jobRow(job2).state, "printing");
    assert.equal(rig.bedState(ender2).bed_state, "printing");
  });

  it("allows starting on an independent idle Ender while the first Ender has a pending without-proof refusal", async (t) => {
    const rig = await openEnderRestartRig(t, { secondPrinter: "idle" });
    const ender2 = rig.secondPrinterId!;
    rig.daemon.forgetPrinter(rig.printerId);

    rig.refuse(TERMINAL_AUDIT);
    const hub = await rig.startHub();
    await rig.assertPendingProtected(hub, rig.printerId);

    await rig.confirmBed(hub, ender2);
    const { job: job2 } = await rig.startPrint(hub, ender2, "ender2-part.gcode");
    assert.equal(rig.jobRow(job2.id).state, "printing");
    assert.equal(rig.daemon.printStarts(ender2), 1);

    rig.accept();
    await waitUntil(() => rig.jobRow(rig.jobId).state === "failed");
    assert.equal(rig.bedState(rig.printerId).bed_state, "unknown");
    assert.equal(rig.terminalAudits(rig.printerId).length, 1);
    assert.equal(rig.jobRow(job2.id).state, "printing");
    assert.equal(rig.bedState(ender2).bed_state, "printing");
  });

  for (const [label, refusalSql] of [
    ["all job updates", "UPDATE ON main.jobs"],
    ["active-state sync only", "UPDATE ON main.jobs WHEN NEW.state = 'printing'"],
  ] as const) {
    it(`does not mistake a SQLite error while syncing an active print for a missing proof (${label})`, async (t) => {
      const rig = await openEnderRestartRig(t);
      rig.db.exec("UPDATE jobs SET state = 'paused'");
      rig.refuse(refusalSql);
      await assert.rejects(rig.startHub(), /refused by test/);
      assert.equal(rig.jobRow().state, "paused");
      assert.deepEqual(rig.terminalAudits(), []);

      rig.accept();
      await rig.startHub();
      assert.equal(rig.jobRow().state, "printing");
      assert.equal(rig.bedState().bed_state, "printing");
      assert.deepEqual(rig.terminalAudits(), []);
    });
  }

  const withoutProofRefusals = [
    ["job update", false, (rig: Awaited<ReturnType<typeof openEnderRestartRig>>) =>
      rig.refuse("UPDATE ON main.jobs WHEN NEW.state = 'failed'")],
    ["audit insert", false, (rig: Awaited<ReturnType<typeof openEnderRestartRig>>) =>
      rig.refuse("INSERT ON main.audit_log WHEN NEW.action = 'print.failed'")],
    ["bed unknown update", false, (rig: Awaited<ReturnType<typeof openEnderRestartRig>>) =>
      rig.refuse("UPDATE ON main.printers WHEN NEW.bed_state = 'unknown'")],
    ["all writes", true, (rig: Awaited<ReturnType<typeof openEnderRestartRig>>) =>
      rig.refuseEverything()],
  ] as const;

  for (const [label, failsBoot, applyRefusal] of withoutProofRefusals) {
    it(`never marks the bed occupied during restart without proof when SQLite refuses ${label}`, async (t) => {
      const rig = await openEnderRestartRig(t);
      rig.daemon.forgetAll();
      const occupiedAttempts = rig.watchOccupied();

      applyRefusal(rig);
      if (failsBoot) {
        await assert.rejects(rig.startHub());
      } else {
        const hub1 = await rig.startHub();
        await rig.assertPendingProtected(hub1);
        await rig.disposeHub(hub1);
      }
      assert.notEqual(rig.bedState().bed_state, "occupied");
      assert.equal(occupiedAttempts(), 0);

      rig.accept();
      await rig.startHub();
      assert.equal(rig.jobRow().state, "failed");
      assert.equal(rig.bedState().bed_state, "unknown");
      assert.equal(rig.terminalAudits().length, 1);
      assert.equal(occupiedAttempts(), 0);
    });
  }
});
