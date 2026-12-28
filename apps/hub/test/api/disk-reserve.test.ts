import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fsPromises, { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { AppError } from "@lapin/shared";
import { MockPrinterAdapter } from "../../dist/adapters/mock.adapter.js";
import { createHubApp } from "../../dist/app.js";
import { SESSION_COOKIE_NAME } from "../../dist/auth/session.js";
import { loadHubConfig } from "../../dist/config.js";
import { GcodeStore } from "../../dist/storage/gcode-store.js";

const K1 = "mock-k1-max";
const CREDENTIALS = { username: "admin", password: "admin-password-123" };
const REPORT = "[gcode-cleanup] Optional cleanup failed; leftover files wait for the next one";
const MIB = 1024 * 1024;
const MAX_UPLOAD = MIB;
const HEADROOM = 256 * MIB;
/** What the Hub must keep free to accept this many uploads at once. */
const reserveFor = (uploads: number) => uploads * MAX_UPLOAD + HEADROOM;
const LOW = 100 * MIB;
const HIGH = reserveFor(10);

const gcode = (note: string) =>
  [
    "; printer_model = Creality K1 Max",
    `; ${note}`,
    "; filament_type = PLA",
    "M140 S60",
    "M104 S220",
    "G28",
    "G1 X20 Y20 Z0.2 F3000",
    "G1 X140 Y140 E10 F1800",
    "M104 S0",
    "M140 S0",
  ].join("\n");

/** Free bytes, NaN for a reading that makes no sense, or the error that statfs rejects with. */
type Reading = number | Error;

/** Answers statfs for the whole process, which this file has to itself under node:test. */
function fakeDisk(t: TestContext, read: () => Reading) {
  const statfs = t.mock.method(fsPromises, "statfs", async () => {
    const reading = read();
    if (reading instanceof Error) throw reading;
    return { bavail: reading, bsize: 1 };
  });
  syncBuiltinESMExports();
  t.after(() => {
    statfs.mock.restore();
    syncBuiltinESMExports();
  });
  return { readings: () => statfs.mock.callCount() };
}

async function createStorage(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-disk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: new GcodeStore(dir, MAX_UPLOAD) };
}

const upload = (store: GcodeStore, note: string, onBeforeDiskFull?: () => Promise<number>) =>
  store.ingestStream(Readable.from([Buffer.from(gcode(note))]), {
    persist: true,
    ...(onBeforeDiskFull ? { onBeforeDiskFull } : {}),
  });

const storageLow = (freeBytes: number, uploads = 1) =>
  new AppError("PRINTER_STORAGE_LOW", 409, {
    target: "hub",
    freeBytes,
    requiredBytes: reserveFor(uploads),
  });

const refusal = (err: unknown) => {
  assert.ok(err instanceof AppError, `Expected an AppError, got ${err}`);
  return { status: err.statusCode, ...err.toApiBody().error };
};

describe("disk reserve of an upload", () => {
  const ioError = () => Object.assign(new Error("disk I/O error"), { code: "EIO" });
  const unsupported = () => Object.assign(new Error("not supported"), { code: "ENOSYS" });
  const ownAnswer = new AppError("RATE_LIMITED", 429, { reason: "synthetic" });
  const internalError = new AppError("INTERNAL_ERROR", 500);

  const cases: Array<{
    name: string;
    readings: Reading[];
    /** What the cleanup returns, or the error it fails with. Left out: no cleanup is offered. */
    cleanup?: number | Error;
    throwsAtOnce?: boolean;
    refusedWith?: AppError;
    cleanups?: number;
    reports?: number;
  }> = [
    { name: "accepts exactly the reserve", readings: [reserveFor(1)], cleanup: 0, cleanups: 0 },
    {
      name: "refuses one byte below the reserve",
      readings: [reserveFor(1) - 1, reserveFor(1) - 1],
      cleanup: 0,
      refusedWith: storageLow(reserveFor(1) - 1),
    },
    { name: "refuses with no cleanup to try", readings: [LOW], refusedWith: storageLow(LOW) },
    {
      name: "refuses when the cleanup removes nothing",
      readings: [LOW, LOW],
      cleanup: 0,
      refusedWith: storageLow(LOW),
    },
    {
      name: "refuses when the cleanup removes too little, and reports the new reading",
      readings: [LOW, LOW + 1],
      cleanup: 3,
      refusedWith: storageLow(LOW + 1),
    },
    { name: "accepts the room the cleanup made", readings: [LOW, reserveFor(1)], cleanup: 3 },
    { name: "accepts room that the cleanup did not count", readings: [LOW, HIGH], cleanup: 0 },
    {
      name: "refuses when the cleanup fails",
      readings: [LOW, LOW],
      cleanup: ioError(),
      reports: 1,
      refusedWith: storageLow(LOW),
    },
    {
      name: "refuses when the cleanup throws before it returns a promise",
      readings: [LOW, LOW],
      cleanup: ioError(),
      throwsAtOnce: true,
      reports: 1,
      refusedWith: storageLow(LOW),
    },
    {
      name: "accepts the room a cleanup made before it failed",
      readings: [LOW, HIGH],
      cleanup: ioError(),
      reports: 1,
    },
    {
      name: "refuses when the cleanup fails and the second reading fails too",
      readings: [LOW, ioError()],
      cleanup: ioError(),
      reports: 1,
      refusedWith: storageLow(LOW),
    },
    {
      name: "refuses when the second reading fails",
      readings: [LOW, ioError()],
      cleanup: 1,
      refusedWith: storageLow(LOW),
    },
    {
      name: "refuses when the second reading is invalid",
      readings: [LOW, NaN],
      cleanup: 1,
      refusedWith: storageLow(LOW),
    },
    {
      name: "passes on an AppError of the cleanup as it is",
      readings: [LOW],
      cleanup: ownAnswer,
      refusedWith: ownAnswer,
    },
    {
      name: "passes on an internal AppError of the cleanup as it is",
      readings: [LOW],
      cleanup: internalError,
      refusedWith: internalError,
    },
    {
      name: "accepts a volume that cannot be measured, with no cleanup",
      readings: [unsupported()],
      cleanup: 0,
      cleanups: 0,
    },
    {
      name: "accepts a volume whose first reading is invalid, with no cleanup",
      readings: [NaN],
      cleanup: 0,
      cleanups: 0,
    },
  ];

  for (const { name, readings, cleanup, throwsAtOnce, refusedWith, ...expected } of cases) {
    it(name, async (t) => {
      const { dir, store } = await createStorage(t);
      const pending = [...readings];
      const disk = fakeDisk(t, () => pending.shift() ?? assert.fail("One reading too many"));
      const reports = t.mock.method(console, "error", () => {});
      let cleanups = 0;
      const clean = (): Promise<number> => {
        cleanups += 1;
        if (throwsAtOnce) throw cleanup;
        return typeof cleanup === "number" ? Promise.resolve(cleanup) : Promise.reject(cleanup);
      };
      const attempt = upload(store, "part", cleanup === undefined ? undefined : clean);

      if (refusedWith) {
        const refused = await attempt.then(() => assert.fail("The upload was accepted"), refusal);
        assert.deepEqual(refused, refusal(refusedWith));
      } else {
        const stored = await attempt;
        assert.equal((await readdir(dir)).length, 1);
        await stored.releaseRef({ cleanupIfOrphan: true });
      }
      assert.equal(disk.readings(), readings.length);
      assert.equal(cleanups, expected.cleanups ?? (cleanup === undefined ? 0 : 1));
      assert.deepEqual(
        reports.mock.calls.map((call) => call.arguments),
        Array.from({ length: expected.reports ?? 0 }, () => [REPORT]),
      );

      // Either way the slot is free again: the next upload reserves room for itself alone.
      pending.push(LOW);
      const next = await upload(store, "next").then(() => assert.fail(), refusal);
      assert.deepEqual(next, refusal(storageLow(LOW)));
      assert.deepEqual(await readdir(dir), []);
    });
  }

  /**
   * Two uploads find the disk full because of one old file. The first removes it only after the
   * second has measured too, and the second cleans up after that, so it finds nothing to remove.
   */
  async function raceForOneOldFile(t: TestContext, freeAfterwards: number) {
    const { dir, store } = await createStorage(t);
    const oldFile = path.join(dir, `${"a".repeat(64)}.gcode`);
    await writeFile(oldFile, "old");
    const disk = fakeDisk(t, () => (existsSync(oldFile) ? LOW : freeAfterwards));

    let secondIsWaiting!: () => void;
    const secondMeasured = new Promise<void>((resolve) => (secondIsWaiting = resolve));
    let firstIsDone!: () => void;
    const firstCleaned = new Promise<void>((resolve) => (firstIsDone = resolve));
    const removed: number[] = [];
    const prune = async () => {
      const count = await store.pruneOldGcodeFiles(new Set(), 0);
      removed.push(count);
      return count;
    };

    const results = await Promise.allSettled([
      upload(store, "first", async () => {
        await secondMeasured;
        return prune().finally(firstIsDone);
      }),
      upload(store, "second", async () => {
        secondIsWaiting();
        await firstCleaned;
        return prune();
      }),
    ]);
    assert.deepEqual(removed, [1, 0]);
    assert.equal(disk.readings(), 4);
    return results.map((result) =>
      result.status === "fulfilled" ? "accepted" : refusal(result.reason),
    );
  }

  it("accepts both uploads when the cleanup of one makes room for the two", async (t) => {
    assert.deepEqual(await raceForOneOldFile(t, reserveFor(2)), ["accepted", "accepted"]);
  });

  it("still refuses the second upload when the room made fits only one", async (t) => {
    const free = reserveFor(2) - 1;
    assert.deepEqual(await raceForOneOldFile(t, free), ["accepted", refusal(storageLow(free, 2))]);
  });

  it("reserves for every upload in progress and returns each slot after a refusal", async (t) => {
    const { dir, store } = await createStorage(t);
    let free = LOW;
    fakeDisk(t, () => free);
    const refuse = (note: string) =>
      upload(store, note, async () => 0).then(() => assert.fail(), refusal);

    assert.deepEqual(
      await Promise.all(["a", "b", "c", "d"].map(refuse)),
      [1, 2, 3, 4].map((uploads) => refusal(storageLow(LOW, uploads))),
    );
    for (const note of ["e", "f", "g", "h", "i"]) {
      assert.deepEqual(await refuse(note), refusal(storageLow(LOW)));
    }
    assert.deepEqual(await readdir(dir), []);

    free = reserveFor(1);
    assert.ok((await upload(store, "j")).filePath);
  });
});

describe("POST of a G-code file when the Hub disk is low", () => {
  const routes = {
    analyze: { url: "/api/gcode/analyze", accepted: 200 },
    queue: { url: "/api/queue?targetScope=model", accepted: 201 },
    print: { url: `/api/printers/${K1}/print`, accepted: 201 },
  };
  type Route = keyof typeof routes;
  const TTL_SECONDS = 30;

  async function openHub(t: TestContext) {
    const { dir } = await createStorage(t);
    const hub = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: dir,
        LAPIN_MAX_UPLOAD_BYTES: String(MAX_UPLOAD),
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_STAGED_UPLOAD_TTL_SEC: String(TTL_SECONDS),
        LAPIN_ADMIN_USERNAME: CREDENTIALS.username,
        LAPIN_ADMIN_PASSWORD: CREDENTIALS.password,
      }),
    );
    t.after(() => hub.close());
    const { user, token } = await hub.services.auth.login(CREDENTIALS);
    await hub.services.printers.confirmBedClear(user, K1, { mode: "local", confirmedTwice: true });
    const startPrint = t.mock.method(MockPrinterAdapter.prototype, "startPrint");
    const reports = t.mock.method(console, "error", () => {});
    const count = (table: string) => hub.db.prepare(`SELECT 1 FROM ${table}`).all().length;
    return {
      hub,
      dir,
      send: async (route: Route, note: string) => {
        const boundary = "disk-reserve-boundary";
        const res = await hub.app.inject({
          method: "POST",
          url: routes[route].url,
          headers: {
            cookie: `${SESSION_COOKIE_NAME}=${token}`,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          payload: [
            `--${boundary}`,
            'Content-Disposition: form-data; name="file"; filename="part.gcode"',
            "Content-Type: application/octet-stream",
            "",
            gcode(note),
            `--${boundary}--`,
            "",
          ].join("\r\n"),
        });
        return { status: res.statusCode, body: res.json() };
      },
      effects: async () => ({
        jobs: count("jobs"),
        queue: count("print_queue"),
        previews: hub.stagedUploads.getStats(0).activeEntries,
        starts: startPrint.mock.callCount(),
        files: (await readdir(dir)).length,
        reports: reports.mock.calls.map((call) => call.arguments),
      }),
    };
  }

  for (const route of Object.keys(routes) as Route[]) {
    it(`${route}: answers 409 when the cleanup fails, and accepts once a reading proves room`, async (t) => {
      const { hub, send, effects } = await openHub(t);
      let afterCleanup = LOW;
      let cleaned = false;
      fakeDisk(t, () => (cleaned ? afterCleanup : LOW));
      t.mock.method(hub.stagedUploads, "sweepExpired", async () => {
        cleaned = true;
        throw new Error("disk I/O error: /secret/path");
      });

      assert.deepEqual(await send(route, "refused"), {
        status: 409,
        body: storageLow(LOW).toApiBody(),
      });
      assert.deepEqual(await effects(), {
        jobs: 0,
        queue: 0,
        previews: 0,
        starts: 0,
        files: 0,
        reports: [[REPORT]],
      });

      cleaned = false;
      afterCleanup = reserveFor(1);
      assert.equal((await send(route, "accepted")).status, routes[route].accepted);
      assert.deepEqual(await effects(), {
        jobs: route === "print" ? 1 : 0,
        queue: route === "queue" ? 1 : 0,
        previews: route === "analyze" ? 1 : 0,
        starts: route === "print" ? 1 : 0,
        files: 1,
        reports: [[REPORT], [REPORT]],
      });
    });
  }

  it("accepts an upload once the cleanup removes an expired preview, which it does not count", async (t) => {
    const { dir, send, effects } = await openHub(t);
    let preview = "";
    fakeDisk(t, () => (preview && existsSync(preview) ? LOW : reserveFor(1)));
    const prune = t.mock.method(GcodeStore.prototype, "pruneOldGcodeFiles");

    assert.equal((await send("analyze", "forgotten preview")).status, 200);
    preview = path.join(dir, (await readdir(dir))[0]!);
    assert.equal((await send("queue", "before it expires")).status, 409);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + TTL_SECONDS * 1_000 });
    assert.equal((await send("queue", "after it expired")).status, 201);
    assert.equal(existsSync(preview), false);
    assert.deepEqual(await Promise.all(prune.mock.calls.map((call) => call.result)), [0, 0]);
    assert.deepEqual(await effects(), {
      jobs: 0,
      queue: 1,
      previews: 0,
      starts: 0,
      files: 1,
      reports: [],
    });
  });
});
