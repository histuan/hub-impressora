import assert from "node:assert/strict";
import diagnostics from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import type { PrinterConnectionConfig } from "@lapin/shared";
import { MockPrinterAdapter } from "../../dist/adapters/mock.adapter.js";
import { AdapterRegistry } from "../../dist/adapters/registry.js";
import { createHubApp, type CreateHubAppOptions } from "../../dist/app.js";
import { loadHubConfig, type HubConfig } from "../../dist/config.js";
import { openDatabase } from "../../dist/db/database.js";
import { JobsRepository } from "../../dist/db/jobs.repo.js";
import { PrintersRepository } from "../../dist/db/printers.repo.js";
import { QueueRepository } from "../../dist/db/queue.repo.js";
import { UsersRepository } from "../../dist/db/users.repo.js";

describe("Hub shutdown", () => {
  it("closes HTTP, then the printer adapters, then the database", async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-lifecycle-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const hub = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: path.join(dir, "gcodes"),
        LAPIN_SEED_MOCK_PRINTERS: "true",
      }),
    );
    t.after(() => hub.close());

    const steps: Array<{ closed: string; databaseOpen: boolean }> = [];
    hub.app.addHook("onClose", async () => {
      steps.push({ closed: "http", databaseOpen: hub.db.isOpen });
    });
    const adapter = hub.registry.getOrCreate(
      hub.services.printers.requirePrinter("mock-k1-max"),
    );
    const dispose = adapter.dispose.bind(adapter);
    adapter.dispose = async () => {
      await dispose();
      steps.push({ closed: "adapter", databaseOpen: hub.db.isOpen });
    };

    await hub.close();
    assert.deepEqual(steps, [
      { closed: "http", databaseOpen: true },
      { closed: "adapter", databaseOpen: true },
    ]);
    assert.equal(hub.db.isOpen, false);
  });

  it("waits for every adapter before the database, even when one fails to close", async (t) => {
    const { config } = await prepareHub(t, [MOCK, MOCK]);
    const runningTimers = countRunningTimers(t);
    const hub = await createHubApp(config);
    const closing = failFirstAdapterToClose(t, config);

    await assert.rejects(hub.close(), /adapter failed to close/);
    assert.deepEqual(closing, [{ closed: "printer-2", databaseOpen: true }]);
    assert.equal(hub.db.isOpen, false);
    assert.equal(runningTimers(), 0);
  });
});

describe("Hub start-up failure", () => {
  const failures: Array<{
    when: string;
    error: RegExp;
    closesHttp: boolean;
    options?: CreateHubAppOptions;
    arrange?: (t: TestContext, webDir: string) => unknown;
  }> = [
    {
      when: "recovery fails",
      error: /recovery failed/,
      closesHttp: false,
      arrange: (t) =>
        t.mock.method(QueueRepository.prototype, "resetOrphanDispatchingOnStartup", () => {
          throw new Error("recovery failed");
        }),
    },
    {
      when: "Fastify refuses its options",
      error: /level/,
      closesHttp: false,
      options: { logger: { level: "unknown" } as unknown as boolean },
    },
    {
      when: "a route is refused",
      error: /already declared/,
      closesHttp: true,
      // A web build with a file on an API path declares that route a second time.
      arrange: async (_t, webDir) => {
        await mkdir(path.join(webDir, "api"), { recursive: true });
        await writeFile(path.join(webDir, "index.html"), "");
        await writeFile(path.join(webDir, "api", "health"), "");
      },
    },
  ];

  it("closes the database when the services refuse to start", async (t) => {
    const { config } = await prepareHub(t, [], {
      LAPIN_ADMIN_USERNAME: "admin",
      LAPIN_ADMIN_PASSWORD: "change-me-strong-password",
    });

    await assert.rejects(createHubApp(config), /insecure placeholder password/);
    assert.equal(isDatabaseOpen(config), false);
  });

  for (const { when, error, closesHttp, options, arrange } of failures) {
    it(`leaves the printer alone and its print untouched when ${when}`, async (t) => {
      const printer = await startPrintingMoonraker(t);
      const { config, webDir } = await prepareHub(t, [
        { type: "moonraker", baseUrl: printer.url, minFreeStorageMb: 1024 },
      ]);
      const before = readDatabase(config);
      const adapters = t.mock.method(AdapterRegistry.prototype, "getOrCreate");
      // Stops the reconnect loop of a Hub that kept its adapter, so a failing run still ends.
      t.after(() => Promise.all(adapters.mock.calls.map(({ result }) => result?.dispose())));
      const runningTimers = countRunningTimers(t);
      await arrange?.(t, webDir);

      await assert.rejects(createHubApp(config, options), error);
      const released = { databaseOpen: isDatabaseOpen(config), timers: runningTimers() };
      // A Hub still listening would record the end of this print.
      printer.finishPrint();
      await Promise.race([printer.disconnected, delay(1_000)]);

      assert.deepEqual(
        {
          ...released,
          connections: printer.connections(),
          requests: printer.requests(),
          stored: readDatabase(config),
        },
        {
          databaseOpen: false,
          timers: 0,
          connections: 0,
          requests: ["GET /printer/objects/query", "GET /websocket", "printer.objects.subscribe"],
          stored: before,
        },
      );
    });

    it(`closes the rest and reports the first error when ${when} and closing fails too`, async (t) => {
      const { config, webDir } = await prepareHub(t, [MOCK, MOCK]);
      const closing = failFirstAdapterToClose(t, config);
      const failHttpToClose = (message: unknown) => {
        const { fastify } = message as { fastify: FastifyInstance };
        fastify.addHook("onClose", async () => {
          closing.push({ closed: "http", databaseOpen: isDatabaseOpen(config) });
          throw new Error("http failed to close");
        });
      };
      diagnostics.subscribe("fastify.initialization", failHttpToClose);
      t.after(() => diagnostics.unsubscribe("fastify.initialization", failHttpToClose));
      await arrange?.(t, webDir);

      await assert.rejects(createHubApp(config, options), error);
      assert.deepEqual(closing, [
        ...(closesHttp ? [{ closed: "http", databaseOpen: true }] : []),
        { closed: "printer-2", databaseOpen: true },
      ]);
      assert.equal(isDatabaseOpen(config), false);
    });
  }
});

const MOCK: PrinterConnectionConfig = { type: "mock", preset: "k1-max", speedMultiplier: 60 };

/** Leaves on disk what a stopped Hub would: each printer with a print still marked active. */
async function prepareHub(
  t: TestContext,
  connections: PrinterConnectionConfig[],
  env: NodeJS.ProcessEnv = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const webDir = path.join(dir, "web");
  const config = loadHubConfig({
    LAPIN_DB_PATH: path.join(dir, "hub.db"),
    LAPIN_GCODE_DIR: path.join(dir, "gcodes"),
    LAPIN_WEB_DIST_DIR: webDir,
    LAPIN_SEED_MOCK_PRINTERS: "false",
    ...env,
  });
  if (connections.length === 0) return { config, webDir };

  const db = openDatabase(config.dbPath);
  try {
    const user = new UsersRepository(db).create({
      username: "john.doe",
      displayName: "John Doe",
      passwordHash: "unused",
      role: "member",
    });
    const printers = new PrintersRepository(db);
    for (const [index, connectionConfig] of connections.entries()) {
      const printer = printers.create(
        {
          name: `Printer ${index + 1}`,
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig,
          cameraUrl: null,
          maintenanceMode: false,
        },
        `printer-${index + 1}`,
      );
      printers.updateBedState(printer.id, "printing", null, null);
      new JobsRepository(db).create({
        printerId: printer.id,
        printerName: printer.name,
        userId: user.id,
        userDisplayName: user.displayName,
        filename: "part.gcode",
        sha256: "a".repeat(64),
        filePath: path.join(config.gcodeStorageDir, "part.gcode"),
        state: "printing",
        metadata: null,
      });
    }
  } finally {
    db.close();
  }
  return { config, webDir };
}

/** SQLite removes the write-ahead log when the last connection to the file closes. */
const isDatabaseOpen = (config: HubConfig) => existsSync(`${config.dbPath}-wal`);

function readDatabase(config: HubConfig) {
  const db = new DatabaseSync(config.dbPath);
  try {
    return ["printers", "jobs", "print_queue", "audit_log"].map((table) =>
      db.prepare(`SELECT * FROM ${table}`).all(),
    );
  } finally {
    db.close();
  }
}

/** Counts the intervals created from now on that nothing has cleared. */
function countRunningTimers(t: TestContext) {
  const started = t.mock.method(globalThis, "setInterval");
  const cleared = t.mock.method(globalThis, "clearInterval");
  return () => {
    const stopped = new Set<unknown>(cleared.mock.calls.map((call) => call.arguments[0]));
    return started.mock.calls.filter(({ result }) => !stopped.has(result)).length;
  };
}

/** The first adapter fails at once, while the second still needs a moment to close. */
function failFirstAdapterToClose(t: TestContext, config: HubConfig) {
  const closing: Array<{ closed: string; databaseOpen: boolean }> = [];
  t.mock.method(
    MockPrinterAdapter.prototype,
    "dispose",
    async function (this: MockPrinterAdapter) {
      if (this.printerId === "printer-1") throw new Error("adapter failed to close");
      await delay(20);
      closing.push({ closed: this.printerId, databaseOpen: isDatabaseOpen(config) });
    },
  );
  return closing;
}

/** A Moonraker on loopback in the middle of the print that `prepareHub` stored. */
async function startPrintingMoonraker(t: TestContext) {
  const printStats = { state: "printing", filename: "lapin/part.gcode", print_duration: 60 };
  const result = { eventtime: 1, status: { print_stats: printStats } };
  const requests = new Set<string>();
  const sockets = new Set<{ send: (data: string) => void }>();
  const live = new EventEmitter();
  const subscribed = once(live, "subscribed");
  const disconnected = once(live, "disconnected");

  const server = Fastify();
  await server.register(fastifyWebsocket);
  server.addHook("onRequest", async ({ method, url }) => {
    requests.add(`${method} ${url.split("?")[0]}`);
  });
  server.get("/printer/objects/query", async () => {
    // Held back until the live connection is up, so every start-up failure finds it open.
    await subscribed;
    return { result };
  });
  server.get("/websocket", { websocket: true }, (socket) => {
    sockets.add(socket);
    socket.on("message", (data: Buffer) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      requests.add(method);
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "printer.objects.subscribe") live.emit("subscribed");
    });
    socket.on("close", () => {
      sockets.delete(socket);
      live.emit("disconnected");
    });
  });
  const url = await server.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());

  return {
    url,
    disconnected,
    connections: () => sockets.size,
    requests: () => [...requests].sort(),
    finishPrint() {
      const params = [{ print_stats: { ...printStats, state: "complete" } }, 2];
      for (const socket of sockets) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", method: "notify_status_update", params }));
      }
    },
  };
}
