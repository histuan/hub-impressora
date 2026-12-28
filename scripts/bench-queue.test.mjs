import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";

const HTTP_MODULES =
  /\/node_modules\/(?:fastify|@fastify)\/|\/apps\/hub\/dist\/(?:app\.js|index\.js|routes\/)/;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (HTTP_MODULES.test(resolved.url)) throw new Error(`HTTP module loaded: ${resolved.url}`);
    return resolved;
  },
});

const refuseSocket = () => { throw new Error("Network socket opened"); };
const listenSpy = mock.method(net.Server.prototype, "listen", refuseSocket);
const connectSpy = mock.method(net.Socket.prototype, "connect", refuseSocket);

const {
  CLI_LIMITS,
  EXIT_CODES,
  buildSyntheticHubEnv,
  canonicalJson,
  computeMedian,
  computeNearestRankPercentile,
  computeSnapshotSignature,
  formatTextReport,
  main,
  parseCliArgs,
  removeOwnedTempDir,
  runBenchmark,
  sanitizeErrorMessage,
  verifyEssentialInvariants,
} = await import("./bench-queue.mjs");

const SCRIPT_PATH = fileURLToPath(new URL("./bench-queue.mjs", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

function reverseKeys(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(reverseKeys);
  const out = {};
  for (const k of Object.keys(v).reverse()) out[k] = reverseKeys(v[k]);
  return out;
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: { stdout: { write(s) { stdout += s; } }, stderr: { write(s) { stderr += s; } } },
    get stdout() { return stdout; },
    get stderr() { return stderr; },
  };
}

describe("bench-queue CLI, stats, and path/privacy guards", () => {
  it("parses bounded options and rejects external targets, unknown flags, and out-of-range values", () => {
    assert.equal(parseCliArgs([]).concurrency, CLI_LIMITS.concurrency.default);
    assert.deepEqual(
      parseCliArgs(["--preset=small", "--mode", "burst", "--warmup=2", "--iterations", "10", "--bursts=4", "--concurrency", "12", "--repeats=3", "--json"]),
      { help: false, preset: "small", mode: "burst", warmup: 2, iterations: 10, bursts: 4, concurrency: 12, repeats: 3, json: true },
    );
    for (const argv of [
      ["./data/lapin-hub.db"], ["http://127.0.0.1:3000"], ["--db", "real.db"], ["--out", "x.json"],
      ["--preset", "small", "--preset", "large"], ["--json=true"], ["--preset"], ["--preset", "huge"],
      ["--mode", "users"], ["--concurrency", "1"], ["--concurrency", "21"], ["--iterations", "4"],
      ["--iterations", String(CLI_LIMITS.iterations.max + 1)], ["--repeats", "0"], ["--bursts", "-3"], ["--warmup", "1.5"],
    ]) {
      assert.throws(() => parseCliArgs(argv), { code: "CLI_USAGE" });
    }
  });

  it("refuses foreign dirs, isolates synthetic env, and redacts sensitive host info", () => {
    assert.throws(() => removeOwnedTempDir(REPO_ROOT), /Refusing to remove/);
    assert.throws(() => removeOwnedTempDir(os.tmpdir()), /Refusing to remove/);
    assert.throws(() => removeOwnedTempDir(path.join(os.tmpdir(), "foreign-dir")), /Refusing to remove/);

    const env = buildSyntheticHubEnv({ dbPath: "/tmp/x/q.db", gcodeDir: "/tmp/x/g", adminPassword: "secret-bench-password" });
    assert.equal(env.LAPIN_SEED_MOCK_PRINTERS, "false");
    assert.equal(env.LAPIN_SERIAL_DAEMON_URL, undefined);
    assert.equal(env.LAPIN_SERIAL_IPC_PATH, undefined);

    const redacted = sanitizeErrorMessage(new Error(`EPERM ${os.hostname()} ${os.homedir()} ${REPO_ROOT} secret-bench-password`), ["secret-bench-password"]);
    for (const token of [os.hostname(), os.homedir(), REPO_ROOT, "secret-bench-password"]) {
      if (token && token.length >= 3) assert.equal(redacted.includes(token), false);
    }
    assert.equal(computeMedian([10, 2, 6]), 6);
    assert.equal(computeNearestRankPercentile([1, 2, 3, 4, 5], 95), 5);
  });
});

describe("bench-queue real snapshot signature stability, sensitivity, and isolation", () => {
  afterEach(() => {
    assert.equal(listenSpy.mock.callCount(), 0, "Opened a listening socket");
    assert.equal(connectSpy.mock.callCount(), 0, "Opened an outgoing socket");
  });

  it("proves stability across fresh DBs and sensitivity to real regressions on actual Hub snapshots", async () => {
    const siblingDir = fs.mkdtempSync(path.join(os.tmpdir(), "seal-bench-queue-sibling-"));
    const ownedDirs = [];
    const captured = [];
    try {
      const fastSmall = parseCliArgs(["--preset", "small", "--mode", "all", "--warmup", "1", "--iterations", "5", "--bursts", "3", "--concurrency", "2", "--repeats", "1"]);
      const run1 = await runBenchmark(fastSmall, { onTempDir: (d) => ownedDirs.push(d), onSnapshot: (s) => captured.push(s) });
      const run2 = await runBenchmark(fastSmall, { onTempDir: (d) => ownedDirs.push(d) });
      assert.equal(run1.presets[0].signature, run2.presets[0].signature, "Signature must match across two fresh SQLite DBs");
      assert.equal("readWallMsIncludingWait" in run1.presets[0].modes.burst.repeats[0], false);
      assert.equal("cpuCount" in run1.environment, false);

      const fastLarge = parseCliArgs(["--preset", "large", "--mode", "all", "--warmup", "1", "--iterations", "5", "--bursts", "3", "--concurrency", "2", "--repeats", "1"]);
      const largeRun = await runBenchmark(fastLarge, { onTempDir: (d) => ownedDirs.push(d), onSnapshot: (s) => captured.push(s) });
      const largeRun2 = await runBenchmark(
        parseCliArgs(["--preset", "large", "--mode", "single", "--warmup", "1", "--iterations", "5", "--repeats", "1"]),
        { onTempDir: (d) => ownedDirs.push(d) },
      );
      assert.equal(largeRun.presets[0].signature, largeRun2.presets[0].signature, "Large preset signature must match across fresh DBs");
      const largeDs = largeRun.presets[0].dataset;
      assert.equal(largeDs.printers, 10);
      assert.equal(largeDs.items, 500);
      assert.ok(largeDs.pinnedByFamily.k1Max >= 10 && largeDs.pinnedByFamily.ender3V2 >= 10);

      // Verify cleanup removed only owned temp dirs and left sibling dir intact.
      for (const dir of ownedDirs) assert.equal(fs.existsSync(dir), false);
      assert.equal(fs.existsSync(siblingDir), true);

      // Zero personal/machine identifiers in JSON or text output.
      const rendered = `${JSON.stringify(largeRun)}\n${formatTextReport(largeRun)}`;
      for (const sensitive of [os.hostname(), os.homedir(), REPO_ROOT, ...ownedDirs]) {
        if (sensitive && sensitive.length >= 4) assert.equal(rendered.includes(sensitive), false);
      }

      // Exercise invariance & regression sensitivity directly on the real large snapshot!
      const { snapshot, keyMaps, expected } = captured.find((c) => c.preset === "large");
      const baseSig = computeSnapshotSignature(snapshot, keyMaps).signature;

      // Invariant to JSON key order, internal filePath, and uniform clock shift.
      assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
      assert.equal(computeSnapshotSignature(reverseKeys(snapshot), keyMaps).signature, baseSig);
      const noisy = structuredClone(snapshot);
      noisy.serverTime = new Date(Date.parse(noisy.serverTime) + 3_600_000).toISOString();
      for (const item of noisy.items) {
        item.filePath = "/tmp/other-run/gcodes/other.gcode";
        item.createdAt = new Date(Date.parse(item.createdAt) + 3_600_000).toISOString();
        item.updatedAt = new Date(Date.parse(item.updatedAt) + 3_600_000).toISOString();
        item.expiresAt = new Date(Date.parse(item.expiresAt) + 3_600_000).toISOString();
      }
      assert.equal(computeSnapshotSignature(noisy, keyMaps).signature, baseSig);

      const assertMutated = (label, mutate, expectInvariantFail = false) => {
        const copy = structuredClone(snapshot);
        mutate(copy);
        assert.notEqual(computeSnapshotSignature(copy, keyMaps).signature, baseSig, `Signature missed: ${label}`);
        if (expectInvariantFail) {
          assert.throws(() => verifyEssentialInvariants(copy, expected, label), { code: "INVARIANT" });
        }
      };

      const pinnedIdx = snapshot.items.findIndex((i) => i.targetScope === "printer" && i.targetModel === "k1 max" && !i.skipped);
      const otherK1 = [...keyMaps.printerIdToKey.entries()].find(([id, k]) => k.startsWith("k1-") && id !== snapshot.items[pinnedIdx].targetPrinterId)[0];
      const poolK1Idx = snapshot.items.findIndex((i) => i.targetScope === "model" && i.targetModel === "k1 max" && !i.skipped && i.assignedPrinterId);
      const otherPoolK1 = [...keyMaps.printerIdToKey.entries()].find(([id, k]) => k.startsWith("k1-") && id !== snapshot.items[poolK1Idx].assignedPrinterId)[0];

      assertMutated("missing metadata (Duet 44% false PASS)", (s) => { s.items[0].metadata = null; }, true);
      assertMutated("target swap on pinned K1 item", (s) => { s.items[pinnedIdx].targetPrinterId = otherK1; s.items[pinnedIdx].assignedPrinterId = otherK1; }, true);
      assertMutated("assigned printer swap on model-pool item", (s) => { s.items[poolK1Idx].assignedPrinterId = otherPoolK1; });
      assertMutated("missing pinned items in Ender family", (s) => {
        for (const item of s.items) if (item.targetModel === "ender 3 v2") { item.targetScope = "model"; item.targetPrinterId = null; }
      }, true);
      assertMutated("duplicate model summary hiding second model", (s) => { s.modelSummaries = [structuredClone(s.modelSummaries[0]), structuredClone(s.modelSummaries[0])]; }, true);
      assertMutated("expired expiresAt relative to serverTime", (s) => { s.items[0].expiresAt = new Date(Date.parse(s.serverTime) - 60_000).toISOString(); }, true);
      assertMutated("wrong expiry horizon (1 day instead of 14)", (s) => { s.items[0].expiresAt = new Date(Date.parse(s.items[0].createdAt) + 86_400_000).toISOString(); }, true);
      assertMutated("updatedAt before createdAt", (s) => { s.items[0].updatedAt = new Date(Date.parse(s.items[0].createdAt) - 10_000).toISOString(); }, true);
      assertMutated("G-code metadata nozzle temp mutation", (s) => { s.items[0].metadata.maxNozzleTemp = 299; });
      assertMutated("item order swap", (s) => { [s.items[0], s.items[1]] = [s.items[1], s.items[0]]; }, true);
      assertMutated("ETA finish mutation", (s) => { s.items[0].estimatedFinishInSec = (s.items[0].estimatedFinishInSec ?? 0) + 123; });
      assertMutated("summary totalRemainingSec mutation", (s) => { s.modelSummaries[0].totalRemainingSec = 1; });
      assertMutated("nextByPrinterId readiness mutation", (s) => {
        const firstKey = Object.keys(s.nextByPrinterId)[0];
        s.nextByPrinterId[firstKey].canStartNow = !s.nextByPrinterId[firstKey].canStartNow;
      }, true);
    } finally {
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it("signals cleanup failure without losing the report and preserves the first error without leaking paths", async () => {
    let dirA = "";
    const outA = captureIo();
    try {
      const code = await main(
        ["--preset", "small", "--mode", "single", "--warmup", "1", "--iterations", "5", "--repeats", "1", "--json"],
        outA.io,
        {
          onTempDir: (d) => { dirA = d; },
          removeTempDir: (d) => { throw new Error(`EPERM unlink ${d} on ${os.hostname()}`); },
        },
      );
      assert.equal(code, EXIT_CODES.ERROR);
      const parsed = JSON.parse(outA.stdout);
      assert.equal(parsed.presets[0].preset, "small");
      assert.equal(parsed.cleanup.ok, false);
      assert.match(outA.stderr, /Cleanup warning:/);
      assert.equal(`${outA.stdout}\n${outA.stderr}`.includes(os.hostname()), false);
      assert.equal(`${outA.stdout}\n${outA.stderr}`.includes(dirA), false);
    } finally {
      if (dirA) removeOwnedTempDir(dirA);
    }

    let dirB = "";
    const outB = captureIo();
    try {
      const code = await main(
        ["--preset", "small", "--mode", "single", "--warmup", "1", "--iterations", "5", "--repeats", "1"],
        outB.io,
        {
          onTempDir: (d) => { dirB = d; },
          load: async () => ({
            loadHubConfig: () => { throw new Error(`Primary failure at ${REPO_ROOT} (${os.hostname()})`); },
            openDatabase: () => { throw new Error("unreachable"); },
            createHubServices: () => { throw new Error("unreachable"); },
            withImmediateTransaction: () => {},
            QueueRepository: class {},
          }),
          removeTempDir: (d) => { throw new Error(`Secondary cleanup EPERM on ${d}`); },
        },
      );
      assert.equal(code, EXIT_CODES.ERROR);
      assert.match(outB.stderr, /Benchmark failed: Primary failure/);
      assert.match(outB.stderr, /Cleanup warning: Secondary cleanup EPERM/);
      for (const secret of [REPO_ROOT, os.hostname(), dirB]) {
        if (secret && secret.length >= 3) assert.equal(outB.stderr.includes(secret), false);
      }
    } finally {
      if (dirB) removeOwnedTempDir(dirB);
    }
  });

  it("handles CLI flags and ignores hostile Hub env variables in a subprocess", () => {
    assert.equal(spawnSync(process.execPath, [SCRIPT_PATH, "--help"], { cwd: REPO_ROOT, encoding: "utf8" }).status, EXIT_CODES.OK);
    assert.equal(spawnSync(process.execPath, [SCRIPT_PATH, "--concurrency", "21"], { cwd: REPO_ROOT, encoding: "utf8" }).status, EXIT_CODES.USAGE);

    const run = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--preset", "small", "--mode", "single", "--warmup", "1", "--iterations", "5", "--repeats", "1", "--json"],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PRINT_HUB_BRAND: "invalid_brand",
          LAPIN_DB_PATH: path.join(REPO_ROOT, "missing", "real.db"),
          LAPIN_SERIAL_DAEMON_URL: "http://127.0.0.1:9",
          LAPIN_ADMIN_PASSWORD: "short",
        },
      },
    );
    assert.equal(run.status, EXIT_CODES.OK, run.stderr);
    assert.equal(JSON.parse(run.stdout).presets[0].preset, "small");
  });
});
