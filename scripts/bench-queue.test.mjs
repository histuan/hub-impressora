import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";

// Guard against HTTP/Fastify module loads and network sockets before any Hub
// module is loaded dynamically by bench-queue.mjs (same isolation pattern as
// apps/hub/test/services/composition.test.ts).
const HTTP_MODULES =
  /\/node_modules\/(?:fastify|@fastify)\/|\/apps\/hub\/dist\/(?:app\.js|index\.js|routes\/)/;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (HTTP_MODULES.test(resolved.url)) {
      throw new Error(`HTTP module loaded: ${resolved.url}`);
    }
    return resolved;
  },
});

const refuseSocket = () => {
  throw new Error("Network socket opened");
};
const listenSpy = mock.method(net.Server.prototype, "listen", refuseSocket);
const connectSpy = mock.method(net.Socket.prototype, "connect", refuseSocket);

const {
  CLI_LIMITS,
  CliUsageError,
  EXIT_CODES,
  OracleMismatchError,
  buildIndependentOracle,
  buildSyntheticHubEnv,
  computeMedian,
  computeNearestRankPercentile,
  formatTextReport,
  parseCliArgs,
  removeOwnedTempDir,
  runBenchmark,
  verifySnapshotAgainstOracle,
} = await import("./bench-queue.mjs");

const SCRIPT_PATH = fileURLToPath(new URL("./bench-queue.mjs", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

describe("bench-queue CLI parsing and safety boundaries", () => {
  it("applies bounded defaults when invoked with no arguments", () => {
    const parsed = parseCliArgs([]);
    assert.deepEqual(parsed, {
      help: false,
      preset: "all",
      mode: "all",
      warmup: CLI_LIMITS.warmup.default,
      iterations: CLI_LIMITS.iterations.default,
      bursts: CLI_LIMITS.bursts.default,
      concurrency: CLI_LIMITS.concurrency.default,
      repeats: CLI_LIMITS.repeats.default,
      json: false,
    });
  });

  it("accepts bounded options in both space-separated and equals forms", () => {
    const parsed = parseCliArgs([
      "--preset=small",
      "--mode",
      "burst",
      "--warmup=1",
      "--iterations",
      "10",
      "--bursts=5",
      "--concurrency",
      "20",
      "--repeats=3",
      "--json",
    ]);
    assert.deepEqual(parsed, {
      help: false,
      preset: "small",
      mode: "burst",
      warmup: 1,
      iterations: 10,
      bursts: 5,
      concurrency: 20,
      repeats: 3,
      json: true,
    });
  });

  it("rejects positional arguments, external targets, unknown flags, and duplicates", () => {
    const rejectedCases = [
      ["./data/lapin-hub.db"],
      ["http://127.0.0.1:3000"],
      ["/tmp/out.json"],
      ["--db", "./real.db"],
      ["--url=http://127.0.0.1:7125"],
      ["--out", "report.json"],
      ["--env-file", ".env"],
      ["--preset", "small", "--preset", "large"],
      ["--json=true"],
      ["--preset"],
      ["--preset", "--json"],
      [""],
    ];
    for (const argv of rejectedCases) {
      assert.throws(
        () => parseCliArgs(argv),
        CliUsageError,
        `Expected CLI rejection for: ${JSON.stringify(argv)}`,
      );
    }
  });

  it("rejects out-of-range, non-integer, and unbounded numeric parameters", () => {
    const rejectedCases = [
      ["--preset", "huge"],
      ["--mode", "users"],
      ["--warmup", "0"],
      ["--warmup", String(CLI_LIMITS.warmup.max + 1)],
      ["--iterations", "4"],
      ["--iterations", String(CLI_LIMITS.iterations.max + 1)],
      ["--bursts", "2"],
      ["--bursts", String(CLI_LIMITS.bursts.max + 1)],
      ["--concurrency", "1"],
      ["--concurrency", "21"],
      ["--concurrency", "1000"],
      ["--repeats", "0"],
      ["--repeats", String(CLI_LIMITS.repeats.max + 1)],
      ["--iterations", "-10"],
      ["--iterations", "10.5"],
      ["--iterations", "10ms"],
      ["--iterations", "Infinity"],
    ];
    for (const argv of rejectedCases) {
      assert.throws(
        () => parseCliArgs(argv),
        CliUsageError,
        `Expected numeric/enum rejection for: ${JSON.stringify(argv)}`,
      );
    }
  });

  it("refuses to delete directories outside os.tmpdir() or without the tool prefix", () => {
    assert.throws(() => removeOwnedTempDir(REPO_ROOT), /Refusing to remove/);
    assert.throws(() => removeOwnedTempDir(os.tmpdir()), /Refusing to remove/);
    assert.throws(
      () => removeOwnedTempDir(path.join(os.tmpdir(), "other-app-dir")),
      /Refusing to remove/,
    );
  });

  it("builds an explicitly synthetic Hub env without reading process.env", () => {
    const env = buildSyntheticHubEnv({
      dbPath: "/tmp/synthetic/queue.db",
      gcodeDir: "/tmp/synthetic/gcodes",
      adminPassword: "synthetic-password-123",
    });
    assert.equal(env.PRINT_HUB_BRAND, "seal");
    assert.equal(env.LAPIN_SEED_MOCK_PRINTERS, "false");
    assert.equal(env.LAPIN_SERIAL_IPC_PATH, undefined);
    assert.equal(env.LAPIN_SERIAL_DAEMON_URL, undefined);
    assert.equal(env.LAPIN_SERIAL_IPC_TOKEN, undefined);
    assert.equal(env.LAPIN_WEB_DIST_DIR, undefined);
  });
});

describe("bench-queue statistics and independent functional oracle", () => {
  it("computes median and nearest-rank p95 deterministically", () => {
    assert.equal(computeMedian([10, 2, 6]), 6);
    assert.equal(computeMedian([10, 2, 8, 4]), 6);
    assert.equal(computeNearestRankPercentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 95), 19);
    assert.equal(computeNearestRankPercentile([5, 1, 9, 3, 7], 95), 9);
  });

  it("catches count, order, skipped, and next-eligible regressions independently", () => {
    const variantK1 = { maxNozzleTemp: 220, maxBedTemp: 60, maxX: 200, maxY: 200, maxZ: 50 };
    const printers = [
      {
        id: "p-k1-1",
        family: "k1",
        modelKey: "k1 max",
        bedX: 300,
        bedY: 300,
        bedZ: 300,
        maxNozzleTemp: 300,
        maxBedTemp: 100,
        confirmBed: true,
        queuePaused: false,
        maintenanceMode: false,
        offline: false,
      },
      {
        id: "p-k1-2",
        family: "k1",
        modelKey: "k1 max",
        bedX: 300,
        bedY: 300,
        bedZ: 300,
        maxNozzleTemp: 300,
        maxBedTemp: 100,
        confirmBed: true,
        queuePaused: false,
        maintenanceMode: false,
        offline: false,
      },
    ];
    const items = [
      {
        id: "i-skip",
        sortOrder: 10,
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "queued",
        skipped: true,
        targetScope: "model",
        targetPrinterId: null,
        modelKey: "k1 max",
        variant: variantK1,
      },
      {
        id: "i-pin-2",
        sortOrder: 20,
        createdAt: "2026-01-01T00:00:01.000Z",
        status: "queued",
        skipped: false,
        targetScope: "printer",
        targetPrinterId: "p-k1-2",
        modelKey: "k1 max",
        variant: variantK1,
      },
      {
        id: "i-pool",
        sortOrder: 30,
        createdAt: "2026-01-01T00:00:02.000Z",
        status: "queued",
        skipped: false,
        targetScope: "model",
        targetPrinterId: null,
        modelKey: "k1 max",
        variant: variantK1,
      },
    ];

    const oracle = buildIndependentOracle(printers, items);
    assert.deepEqual(oracle.orderedIds, ["i-pin-2", "i-pool", "i-skip"]);
    assert.equal(oracle.nextByPrinterId["p-k1-1"].itemId, "i-pool");
    assert.equal(oracle.nextByPrinterId["p-k1-2"].itemId, "i-pin-2");

    const validSnapshot = {
      items: [
        { id: "i-pin-2", skipped: false, positionInModel: 1, printerMissing: false, assignedPrinterId: "p-k1-2", noActiveCompatiblePrinters: false },
        { id: "i-pool", skipped: false, positionInModel: 2, printerMissing: false, assignedPrinterId: "p-k1-1", noActiveCompatiblePrinters: false },
        { id: "i-skip", skipped: true, positionInModel: null, printerMissing: false, assignedPrinterId: null, noActiveCompatiblePrinters: false },
      ],
      modelSummaries: [
        {
          targetModel: "k1 max",
          activeCount: 3,
          eligibleCount: 2,
          skippedCount: 1,
          activePrinterCount: 2,
          pausedPrinterCount: 0,
          readyPrinterIds: ["p-k1-1", "p-k1-2"],
        },
      ],
      nextByPrinterId: {
        "p-k1-1": { itemId: "i-pool", eligibleCount: 1, canStartNow: true, blockedReason: null },
        "p-k1-2": { itemId: "i-pin-2", eligibleCount: 2, canStartNow: true, blockedReason: null },
      },
    };

    assert.deepEqual(verifySnapshotAgainstOracle(validSnapshot, oracle, "valid"), {
      ok: true,
      checkedItems: 3,
      checkedPrinters: 2,
    });

    // Wrong size
    assert.throws(
      () => verifySnapshotAgainstOracle({ ...validSnapshot, items: validSnapshot.items.slice(0, 2) }, oracle, "size"),
      OracleMismatchError,
    );

    // Wrong order
    assert.throws(
      () =>
        verifySnapshotAgainstOracle(
          { ...validSnapshot, items: [validSnapshot.items[1], validSnapshot.items[0], validSnapshot.items[2]] },
          oracle,
          "order",
        ),
      OracleMismatchError,
    );

    // Wrong next eligible for identical printer pair
    assert.throws(
      () =>
        verifySnapshotAgainstOracle(
          {
            ...validSnapshot,
            nextByPrinterId: {
              ...validSnapshot.nextByPrinterId,
              "p-k1-1": { itemId: "i-pin-2", eligibleCount: 1, canStartNow: true, blockedReason: null },
            },
          },
          oracle,
          "next",
        ),
      OracleMismatchError,
    );
  });
});

describe("bench-queue end-to-end execution with real Hub services and zero sockets", () => {
  afterEach(() => {
    assert.equal(listenSpy.mock.callCount(), 0, "Benchmark opened a listening socket");
    assert.equal(connectSpy.mock.callCount(), 0, "Benchmark opened an outgoing socket");
  });

  it("runs both presets without HTTP/sockets, cleans up its temp dir, and omits personal host data", async () => {
    const beforeTempDirs = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("seal-bench-queue-")),
    );

    const options = parseCliArgs([
      "--preset",
      "all",
      "--mode",
      "all",
      "--warmup",
      "1",
      "--iterations",
      "5",
      "--bursts",
      "3",
      "--concurrency",
      "4",
      "--repeats",
      "2",
    ]);
    const report = await runBenchmark(options);

    // Owned temporary directory was cleaned up.
    const afterTempDirs = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith("seal-bench-queue-"));
    for (const dirName of afterTempDirs) {
      assert.ok(
        beforeTempDirs.has(dirName),
        `Benchmark left behind temporary directory: ${dirName}`,
      );
    }

    assert.equal(report.tool, "seal-bench-queue");
    assert.equal(report.environment.node, process.version);
    assert.equal(report.environment.platform, process.platform);
    assert.equal(report.environment.arch, process.arch);
    assert.equal(report.presets.length, 2);

    const [small, large] = report.presets;
    assert.equal(small.preset, "small");
    assert.equal(small.dataset.printers, 2);
    assert.deepEqual(small.dataset.families, { k1Max: 1, ender3V2: 1 });
    assert.equal(small.dataset.items, 12);
    assert.equal(small.oracle.before.ok, true);
    assert.equal(small.oracle.after.ok, true);

    assert.equal(large.preset, "large");
    assert.equal(large.dataset.printers, 10);
    assert.deepEqual(large.dataset.families, { k1Max: 5, ender3V2: 5 });
    assert.equal(large.dataset.identicalReadyFamilies, 2);
    assert.equal(large.dataset.items, 500);
    assert.equal(large.oracle.before.ok, true);
    assert.equal(large.oracle.after.ok, true);

    // Check clear separation of wall time, CPU time, memory snapshot, and event loop delay.
    for (const preset of report.presets) {
      assert.equal(preset.modes.single.repeats.length, 2);
      assert.equal(preset.modes.burst.repeats.length, 2);
      assert.equal(preset.modes.burst.workload, "concurrent_snapshot_reads");
      for (const r of preset.modes.single.repeats) {
        assert.ok(r.wallLatencyMs.median >= 0);
        assert.ok(r.wallLatencyMs.p95 >= r.wallLatencyMs.median);
        assert.ok(r.throughputReadsPerSec > 0);
        assert.ok(r.processCpuMs.total >= 0);
        assert.ok(r.memoryAfterMb.rss > 0);
        assert.equal(typeof r.eventLoopDelayMs.sufficient, "boolean");
      }
      for (const r of preset.modes.burst.repeats) {
        assert.ok(r.readWallMsIncludingWait.median >= 0);
        assert.ok(r.burstWallMs.median >= 0);
        assert.ok(r.throughputReadsPerSec > 0);
        assert.ok(r.processCpuMs.total >= 0);
        assert.ok(r.memoryAfterMb.rss > 0);
      }
    }

    // Rendered JSON and text must not leak hostname, username, home dir, or repo path.
    const serialized = `${JSON.stringify(report)}\n${formatTextReport(report)}`;
    for (const sensitive of [os.hostname(), os.homedir(), REPO_ROOT]) {
      if (sensitive && sensitive.length >= 4) {
        assert.equal(
          serialized.includes(sensitive),
          false,
          `Output leaked host identifier: ${sensitive}`,
        );
      }
    }
    assert.match(serialized, /NOT authenticated users|not authenticated HTTP\/WebSocket users/i);
  });

  it("ignores hostile Hub env variables in child CLI execution and emits clean JSON", () => {
    const res = spawnSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--preset",
        "small",
        "--mode",
        "single",
        "--warmup",
        "1",
        "--iterations",
        "5",
        "--repeats",
        "1",
        "--json",
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PRINT_HUB_BRAND: "invalid_brand_should_be_ignored",
          LAPIN_DB_PATH: path.join(REPO_ROOT, "nonexistent-dir", "real.db"),
          LAPIN_GCODE_DIR: path.join(REPO_ROOT, "nonexistent-dir", "gcodes"),
          LAPIN_SERIAL_DAEMON_URL: "http://127.0.0.1:9",
          LAPIN_SERIAL_IPC_PATH: "/nonexistent/serial.sock",
          LAPIN_ADMIN_PASSWORD: "short",
        },
      },
    );

    assert.equal(res.status, EXIT_CODES.OK, `stderr: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.tool, "seal-bench-queue");
    assert.equal(parsed.presets.length, 1);
    assert.equal(parsed.presets[0].preset, "small");
    assert.equal(parsed.presets[0].oracle.before.ok, true);
    assert.equal(parsed.presets[0].oracle.after.ok, true);
  });

  it("returns exit code 2 on invalid CLI flags without running the benchmark", () => {
    const res = spawnSync(process.execPath, [SCRIPT_PATH, "--concurrency", "99"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, EXIT_CODES.USAGE);
    assert.match(res.stderr, /Out-of-range value for --concurrency/);
  });

  it("returns exit code 0 on --help", () => {
    const res = spawnSync(process.execPath, [SCRIPT_PATH, "--help"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, EXIT_CODES.OK);
    assert.match(res.stdout, /Usage: node scripts\/bench-queue\.mjs/);
  });
});
