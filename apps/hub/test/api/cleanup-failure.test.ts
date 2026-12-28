import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { MockPrinterAdapter } from "../../dist/adapters/mock.adapter.js";
import { createHubApp } from "../../dist/app.js";
import { SESSION_COOKIE_NAME } from "../../dist/auth/session.js";
import { loadHubConfig } from "../../dist/config.js";
import { JobsRepository } from "../../dist/db/jobs.repo.js";

const K1 = "mock-k1-max";
const CREDENTIALS = { username: "admin", password: "admin-password-123" };
const REPORT = "[gcode-cleanup] Optional cleanup failed; leftover files wait for the next one";
const K1_GCODE = [
  "; printer_model = Creality K1 Max",
  "; filament_type = PLA",
  "M140 S60",
  "M104 S220",
  "G28",
  "G1 X20 Y20 Z0.2 F3000",
  "G1 X140 Y140 E10 F1800",
  "M104 S0",
  "M140 S0",
].join("\n");

async function createStorage(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    LAPIN_DB_PATH: path.join(dir, "hub.db"),
    LAPIN_GCODE_DIR: path.join(dir, "gcodes"),
    LAPIN_SEED_MOCK_PRINTERS: "true",
    LAPIN_ADMIN_USERNAME: CREDENTIALS.username,
    LAPIN_ADMIN_PASSWORD: CREDENTIALS.password,
  };
  return { env, gcodeDir: env.LAPIN_GCODE_DIR };
}

describe("DELETE /api/queue/:id when the cleanup after it fails", () => {
  it("leaves the Hub running and the deletion saved", async (t) => {
    const { env, gcodeDir } = await createStorage(t);
    const script = fileURLToPath(new URL("./cleanup-failure.child.js", import.meta.url));
    const input = JSON.stringify({ env, credentials: CREDENTIALS, gcode: K1_GCODE });
    // Some versions of Node 24 warn about node:sqlite on the stream checked below.
    const args = ["--disable-warning=ExperimentalWarning", script, input];
    const { error, signal, status, stdout, stderr } = spawnSync(process.execPath, args, {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    // A failure here prints no error text: it can carry the arguments above, paths and names.
    assert.deepEqual(
      {
        error: (error as NodeJS.ErrnoException | undefined)?.code,
        signal,
        status,
        answers: stdout?.trim().split("\n"),
        onlyTheReportOnStderr: stderr?.trim() === REPORT,
      },
      {
        error: undefined,
        signal: null,
        status: 0,
        answers: ["DELETE 200", "GET 200 with 0 items"],
        onlyTheReportOnStderr: true,
      },
    );

    const db = new DatabaseSync(env.LAPIN_DB_PATH, { readOnly: true });
    try {
      const items = db.prepare("SELECT filename, status FROM print_queue ORDER BY filename").all();
      assert.deepEqual(
        items.map((item) => `${item.filename} ${item.status}`),
        ["deleted.gcode canceled", "stale.gcode expired"],
      );
    } finally {
      db.close();
    }

    // The next start-up is the next cleanup.
    assert.equal((await readdir(gcodeDir)).length, 1);
    await (await createHubApp(loadHubConfig(env))).close();
    assert.deepEqual(await readdir(gcodeDir), []);
  });
});

describe("a preview whose cleanup fails", () => {
  const TTL_SECONDS = 30;
  const RELEASED = { activeEntries: 0, uniqueBytes: 0, reserved: false };

  async function openPreview(t: TestContext) {
    const { env, gcodeDir } = await createStorage(t);
    const hub = await createHubApp(
      loadHubConfig({
        ...env,
        LAPIN_DB_PATH: ":memory:",
        LAPIN_STAGED_UPLOAD_TTL_SEC: String(TTL_SECONDS),
      }),
    );
    t.after(() => hub.close());
    const { user, token } = await hub.services.auth.login(CREDENTIALS);
    await hub.services.printers.confirmBedClear(user, K1, { mode: "local", confirmedTwice: true });
    const { stagedUploadId } = await hub.services.queue.analyzeMultiPrinterUpload(
      user,
      "part.gcode",
      Readable.from([Buffer.from(K1_GCODE)]),
    );
    const [name] = await readdir(gcodeDir);
    assert.ok(stagedUploadId && name);
    const file = path.join(gcodeDir, name);
    const sha256 = path.basename(name, ".gcode");

    // While a preview is being used, only its cleanup makes this query.
    const cleanup = t.mock.method(JobsRepository.prototype, "countBySha256", () => {
      throw new Error(`disk I/O error: ${file}`);
    });
    const startPrint = t.mock.method(MockPrinterAdapter.prototype, "startPrint");
    const reports = t.mock.method(console, "error", () => {});

    const requests = {
      print: { url: `/api/printers/${K1}/print`, payload: { stagedUploadId } },
      queue: { url: "/api/queue", payload: { stagedUploadId, targetScope: "model" } },
    };
    return {
      hub,
      user,
      file,
      stagedUploadId,
      cleanup,
      /** Read as of time 0, when no preview has expired yet, so one left behind would show. */
      held: () => ({
        ...hub.stagedUploads.getStats(0),
        reserved: hub.stagedUploads.hasActiveSha256(sha256, 0),
      }),
      storedFiles: () => readdir(gcodeDir),
      discard: async (sessionToken = token) => {
        const res = await hub.app.inject({
          method: "DELETE",
          url: `/api/gcode/staged/${stagedUploadId}`,
          headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` },
        });
        return res.statusCode;
      },
      send: async (action: keyof typeof requests) => {
        const res = await hub.app.inject({
          method: "POST",
          headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` },
          ...requests[action],
        });
        const body = res.json();
        return {
          answer: [res.statusCode, body.error?.code].filter(Boolean).join(" "),
          id: body.job?.id ?? body.items?.[0]?.id,
        };
      },
      effects: () => ({
        jobs: hub.db.prepare("SELECT id, state FROM jobs").all().map((row) => ({ ...row })),
        queue: hub.db.prepare("SELECT id, status FROM print_queue").all().map((row) => ({ ...row })),
        sentToPrinter: startPrint.mock.calls.map(({ arguments: [request] }) => request.jobId),
        reports: reports.mock.calls.map((call) => call.arguments),
      }),
      nextCleanup: async () => {
        cleanup.mock.restore();
        await hub.services.prints.pruneStoredGcodeFiles(0);
      },
    };
  }

  it("answers 201 for the one print it started", async (t) => {
    const { send, effects } = await openPreview(t);
    const { answer, id } = await send("print");
    const again = await send("print");
    assert.deepEqual([answer, again.answer], ["201", "409 STAGED_UPLOAD_EXPIRED"]);
    assert.deepEqual(effects(), {
      jobs: [{ id, state: "printing" }],
      queue: [],
      sentToPrinter: [id],
      reports: [[REPORT]],
    });
  });

  it("answers 201 for the one queue item it saved", async (t) => {
    const { send, effects } = await openPreview(t);
    const { answer, id } = await send("queue");
    const again = await send("queue");
    assert.deepEqual([answer, again.answer], ["201", "409 STAGED_UPLOAD_EXPIRED"]);
    assert.deepEqual(effects(), {
      jobs: [],
      queue: [{ id, status: "queued" }],
      sentToPrinter: [],
      reports: [[REPORT]],
    });
  });

  const refusals = [
    {
      preview: "expired",
      error: "409 STAGED_UPLOAD_EXPIRED",
      leavesFile: true,
      spoil: async (t: TestContext) =>
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() + TTL_SECONDS * 1_000 }),
    },
    {
      preview: "lost its file",
      error: "409 STAGED_UPLOAD_EXPIRED",
      leavesFile: false,
      spoil: (_t: TestContext, file: string) => rm(file),
    },
    {
      preview: "changed on disk",
      error: "409 GCODE_CHECKSUM_MISMATCH",
      leavesFile: true,
      spoil: (_t: TestContext, file: string) => appendFile(file, "\nG28"),
    },
  ];
  for (const { preview, error, leavesFile, spoil } of refusals) {
    for (const action of ["print", "queue"] as const) {
      it(`keeps the refusal to ${action} a preview that ${preview}`, async (t) => {
        const { file, held, storedFiles, send, effects, nextCleanup } = await openPreview(t);
        await spoil(t, file);
        assert.equal((await send(action)).answer, error);
        assert.deepEqual(effects(), {
          jobs: [],
          queue: [],
          sentToPrinter: [],
          reports: [[REPORT]],
        });
        assert.deepEqual(held(), RELEASED);

        // Without its file, a preview leaves nothing on disk to check.
        if (!leavesFile) return;
        assert.deepEqual(await storedFiles(), [path.basename(file)]);
        await nextCleanup();
        assert.deepEqual(await storedFiles(), []);
      });
    }
  }

  it("answers 204 when its owner discards it, and keeps a file the queue still needs", async (t) => {
    const { hub, user, file, held, storedFiles, discard, send, effects, nextCleanup } =
      await openPreview(t);
    const [item] = await hub.services.queue.enqueueUploaded(
      user,
      "queued.gcode",
      Readable.from([Buffer.from(K1_GCODE)]),
      { targetScope: "model", copies: 1, confirmWarnings: false },
    );

    const discarded = await discard();
    assert.deepEqual(held(), RELEASED);
    const reused = await send("print");
    assert.deepEqual(
      [discarded, await discard(), reused.answer],
      [204, 204, "409 STAGED_UPLOAD_EXPIRED"],
    );
    assert.deepEqual(effects(), {
      jobs: [],
      queue: [{ id: item!.id, status: "queued" }],
      sentToPrinter: [],
      reports: [[REPORT]],
    });

    await nextCleanup();
    assert.deepEqual(await storedFiles(), [path.basename(file)]);
    hub.services.queue.deleteItem(user, item!.id);
    await nextCleanup();
    assert.deepEqual(await storedFiles(), []);
  });

  it("answers 403 to another user and waits for a request that is using it", async (t) => {
    const { hub, user, stagedUploadId, cleanup, held, discard, effects } = await openPreview(t);
    const before = held();
    const other = { username: "john.doe", password: "john-password-123" };
    await hub.services.auth.createUser(user, { ...other, displayName: "John Doe", role: "member" });
    assert.equal(await discard((await hub.services.auth.login(other)).token), 403);
    assert.deepEqual(held(), before);

    const { release } = hub.stagedUploads.acquireForConsume(stagedUploadId, user.id);
    assert.equal(await discard(), 204);
    assert.deepEqual(held(), before);
    assert.equal(cleanup.mock.callCount(), 0);

    await release({ consume: false });
    assert.deepEqual(held(), RELEASED);
    assert.deepEqual(effects().reports, [[REPORT]]);
  });
});
