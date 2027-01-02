import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import fastifyMultipart from "@fastify/multipart";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { AppError, type PrinterStatus } from "@lapin/shared";
import {
  requestMoonrakerJson,
  uploadGcodeStreamToMoonraker,
} from "../../dist/adapters/moonraker-http.js";
import { matchesMoonrakerLapinFilename } from "../../dist/adapters/moonraker-protocol.js";
import {
  createPinnedMoonrakerWebSocket,
  MoonrakerAdapter,
  type MoonrakerAdapterCallbacks,
  type MoonrakerWebSocketLike,
} from "../../dist/adapters/moonraker.adapter.js";
import { createHubApp } from "../../dist/app.js";
import { createHubServices } from "../../dist/composition.js";
import { loadHubConfig } from "../../dist/config.js";
import { openDatabase } from "../../dist/db/database.js";
import { JobsRepository } from "../../dist/db/jobs.repo.js";
import { PrintersRepository } from "../../dist/db/printers.repo.js";
import { createPinnedLookup } from "../../dist/net/upstream.js";

interface ReceivedUpload {
  apiKey: string | undefined;
  fields: Record<string, string>;
  filename: string;
  sha256Computed: string;
  byteLength: number;
}

interface MockMoonrakerControls {
  baseUrl: string;
  close: () => Promise<void>;
  setDiskUsage: (freeBytes: number, totalBytes: number) => void;
  setDirectoryHandler: (
    fn: ((req: unknown, reply: unknown) => Promise<unknown> | unknown) | null,
  ) => void;
  setUploadBehavior: (
    mode:
      | "ok"
      | "checksum-check"
      | "force-422"
      | "print-not-started"
      | "hang"
      | "redirect"
      | "emit-printing-mid-upload",
  ) => void;
  setUploadHook: (
    fn: ((filename: string) => Promise<void> | void) | null,
  ) => void;
  setWebcams: (webcams: unknown[]) => void;
  setWebcamsStatus: (statusCode: number) => void;
  setControlHandler: (
    action: "pause" | "resume" | "cancel",
    statusCode: number,
    body?: unknown,
  ) => void;
  setQueryStatus: (statusObj: Record<string, unknown>) => void;
  broadcastStatusUpdate: (patch: Record<string, unknown>) => void;
  broadcastRawWs: (text: string) => void;
  broadcastBinaryWs: (buf: Buffer) => void;
  dropAllWsClients: () => void;
  getState: () => {
    uploads: ReceivedUpload[];
    controls: Array<{ action: string; apiKey: string | undefined }>;
    oneshotTokensIssued: string[];
    wsConnectionCount: number;
    wsTokensReceived: Array<string | null>;
    subscribeMessages: unknown[];
    activeWsCount: number;
  };
}

interface WsClientLike {
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  readyState: number;
}

async function startMockMoonrakerServer(options?: {
  requiredApiKey?: string;
}): Promise<MockMoonrakerControls> {
  const requiredApiKey = options?.requiredApiKey;
  const app: FastifyInstance = Fastify({ logger: false });

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 20 * 1024 * 1024,
      files: 1,
      fields: 10,
    },
  });
  await app.register(fastifyWebsocket);

  let diskFreeBytes = 4 * 1024 * 1024 * 1024;
  let diskTotalBytes = 8 * 1024 * 1024 * 1024;
  let customDirectoryHandler:
    | ((req: unknown, reply: unknown) => Promise<unknown> | unknown)
    | null = null;
  let uploadBehavior:
    | "ok"
    | "checksum-check"
    | "force-422"
    | "print-not-started"
    | "hang"
    | "redirect"
    | "emit-printing-mid-upload" = "checksum-check";
  let uploadHook: ((filename: string) => Promise<void> | void) | null = null;
  let webcams: unknown[] = [
    {
      name: "K1 Front",
      enabled: true,
      stream_url: "/webcam/?action=stream",
      snapshot_url: "/webcam/?action=snapshot",
    },
  ];
  let webcamsStatus = 200;
  const controlOverrides = new Map<
    string,
    { statusCode: number; body: unknown }
  >();
  let currentQueryStatus: Record<string, unknown> = {
    print_stats: {
      state: "standby",
      filename: "",
      total_duration: 0,
      print_duration: 0,
      filament_used: 0,
      message: "",
    },
    display_status: { progress: 0 },
    extruder: { temperature: 27.5, target: 0 },
    heater_bed: { temperature: 25.0, target: 0 },
  };

  const uploads: ReceivedUpload[] = [];
  const controls: Array<{ action: string; apiKey: string | undefined }> = [];
  const oneshotTokensIssued: string[] = [];
  const validTokens = new Set<string>();
  const wsTokensReceived: Array<string | null> = [];
  const subscribeMessages: unknown[] = [];
  const wsClients = new Set<WsClientLike>();
  let wsConnectionCount = 0;

  const checkApiKey = (
    reqHeader: string | string[] | undefined,
  ): boolean => {
    if (!requiredApiKey) return true;
    return reqHeader === requiredApiKey;
  };

  app.get("/access/oneshot_token", async (req, reply) => {
    if (!checkApiKey(req.headers["x-api-key"])) {
      return reply
        .code(401)
        .send({ error: `Unauthorized key ${String(req.headers["x-api-key"] ?? "")}` });
    }
    const token = `oneshot-${oneshotTokensIssued.length + 1}-${crypto.randomBytes(6).toString("hex")}`;
    oneshotTokensIssued.push(token);
    validTokens.add(token);
    return { result: token };
  });

  app.get("/server/files/directory", async (req, reply) => {
    if (!checkApiKey(req.headers["x-api-key"])) {
      return reply
        .code(401)
        .send({ error: `Invalid api key ${requiredApiKey ?? ""}` });
    }
    if (customDirectoryHandler) {
      return customDirectoryHandler(req, reply);
    }
    return {
      result: {
        dirs: [],
        files: [],
        disk_usage: {
          total: diskTotalBytes,
          used: Math.max(0, diskTotalBytes - diskFreeBytes),
          free: diskFreeBytes,
        },
      },
    };
  });

  app.get("/printer/objects/query", async (req, reply) => {
    if (!checkApiKey(req.headers["x-api-key"])) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    return {
      result: {
        eventtime: 100.5,
        status: currentQueryStatus,
      },
    };
  });

  app.get("/server/webcams/list", async (req, reply) => {
    if (!checkApiKey(req.headers["x-api-key"])) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    if (webcamsStatus !== 200) {
      return reply.code(webcamsStatus).send({ error: "Webcams error" });
    }
    return { result: { webcams } };
  });

  app.post("/server/files/upload", async (req, reply) => {
    if (!checkApiKey(req.headers["x-api-key"])) {
      return reply
        .code(401)
        .send({ error: `Denied for ${String(req.headers["x-api-key"] ?? "")}` });
    }
    if (uploadBehavior === "redirect") {
      return reply.code(302).header("location", "http://127.0.0.1:9999/steal").send();
    }
    if (uploadBehavior === "hang") {
      await new Promise(() => {
        // Intentionally hang until client timeout/abort.
      });
      return;
    }

    const fields: Record<string, string> = {};
    let filename = "";
    let byteLength = 0;
    const hash = crypto.createHash("sha256");

    for await (const part of req.parts()) {
      if (part.type === "file") {
        filename = part.filename;
        for await (const chunk of part.file) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          byteLength += buf.byteLength;
          hash.update(buf);
        }
      } else {
        fields[part.fieldname] = String(part.value);
      }
    }

    const sha256Computed = hash.digest("hex");
    uploads.push({
      apiKey:
        typeof req.headers["x-api-key"] === "string"
          ? req.headers["x-api-key"]
          : undefined,
      fields,
      filename,
      sha256Computed,
      byteLength,
    });

    if (uploadBehavior === "force-422") {
      return reply.code(422).send({ error: "File checksum mismatch" });
    }
    if (
      uploadBehavior === "checksum-check" &&
      fields["checksum"] &&
      fields["checksum"].toLowerCase() !== sha256Computed
    ) {
      return reply.code(422).send({ error: "Checksum mismatch" });
    }
    if (uploadBehavior === "print-not-started") {
      if (uploadHook) {
      await uploadHook(filename);
    }

    return reply.code(201).send({
        result: {
          item: { path: `lapin/${filename}` },
          print_started: false,
        },
      });
    }

    if (uploadBehavior === "emit-printing-mid-upload") {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        method: "notify_status_update",
        params: [
          {
            print_stats: {
              state: "printing",
              filename: `lapin/${filename}`,
              print_duration: 0,
            },
            extruder: { temperature: 190, target: 220 },
          },
          101.0,
        ],
      });
      for (const client of wsClients) {
        if (client.readyState === 1) {
          client.send(payload);
        }
      }
    }

    if (uploadHook) {
      await uploadHook(filename);
    }

    return reply.code(201).send({
      result: {
        item: { path: `lapin/${filename}` },
        print_started: fields["print"] === "true",
      },
    });
  });

  for (const action of ["pause", "resume", "cancel"] as const) {
    app.post(`/printer/print/${action}`, async (req, reply) => {
      controls.push({
        action,
        apiKey:
          typeof req.headers["x-api-key"] === "string"
            ? req.headers["x-api-key"]
            : undefined,
      });
      if (!checkApiKey(req.headers["x-api-key"])) {
        return reply
          .code(401)
          .send({ error: `Secret leaked: ${requiredApiKey ?? ""}` });
      }
      const override = controlOverrides.get(action);
      if (override) {
        return reply.code(override.statusCode).send(override.body);
      }
      return { result: "ok" };
    });
  }

  app.get("/websocket", { websocket: true }, (socket, req) => {
    const ws = socket as unknown as WsClientLike;
    const url = new URL(req.url, "http://127.0.0.1");
    const token = url.searchParams.get("token");
    wsTokensReceived.push(token);

    if (requiredApiKey) {
      if (!token || !validTokens.has(token)) {
        ws.close(1008, "Unauthorized");
        return;
      }
      validTokens.delete(token);
    }

    wsConnectionCount += 1;
    wsClients.add(ws);

    ws.on("message", (raw: unknown) => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : String(raw ?? "");
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed["method"] === "printer.objects.subscribe") {
        subscribeMessages.push(parsed);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed["id"],
            result: {
              eventtime: 200.1,
              status: currentQueryStatus,
            },
          }),
        );
      }
    });

    ws.on("close", () => {
      wsClients.delete(ws);
    });
  });

  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const baseUrl = address.replace(/\/$/, "");

  return {
    baseUrl,
    close: async () => {
      for (const client of wsClients) {
        try {
          client.close();
        } catch {
          // ignore
        }
      }
      wsClients.clear();
      await app.close();
    },
    setDiskUsage: (freeBytes, totalBytes) => {
      diskFreeBytes = freeBytes;
      diskTotalBytes = totalBytes;
    },
    setDirectoryHandler: (fn) => {
      customDirectoryHandler = fn;
    },
    setUploadBehavior: (mode) => {
      uploadBehavior = mode;
    },
    setUploadHook: (fn) => {
      uploadHook = fn;
    },
    setWebcams: (list) => {
      webcams = list;
    },
    setWebcamsStatus: (code) => {
      webcamsStatus = code;
    },
    setControlHandler: (action, statusCode, body = { error: "failed" }) => {
      controlOverrides.set(action, { statusCode, body });
    },
    setQueryStatus: (statusObj) => {
      currentQueryStatus = statusObj;
    },
    broadcastStatusUpdate: (patch) => {
      for (const [key, value] of Object.entries(patch)) {
        if (
          value &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          currentQueryStatus[key] &&
          typeof currentQueryStatus[key] === "object"
        ) {
          currentQueryStatus[key] = {
            ...(currentQueryStatus[key] as Record<string, unknown>),
            ...(value as Record<string, unknown>),
          };
        } else {
          currentQueryStatus[key] = value;
        }
      }
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        method: "notify_status_update",
        params: [patch, Date.now() / 1000],
      });
      for (const client of wsClients) {
        if (client.readyState === 1) {
          client.send(payload);
        }
      }
    },
    broadcastRawWs: (text) => {
      for (const client of wsClients) {
        if (client.readyState === 1) {
          client.send(text);
        }
      }
    },
    broadcastBinaryWs: (buf) => {
      for (const client of wsClients) {
        if (client.readyState === 1) {
          client.send(buf);
        }
      }
    },
    dropAllWsClients: () => {
      for (const client of Array.from(wsClients)) {
        client.close(1011, "Simulated disconnect");
      }
    },
    getState: () => ({
      uploads,
      controls,
      oneshotTokensIssued,
      wsConnectionCount,
      wsTokensReceived,
      subscribeMessages,
      activeWsCount: wsClients.size,
    }),
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createTempGcodeFile(sizeApproxBytes = 320 * 1024): {
  dir: string;
  filePath: string;
  sha256: string;
  byteLength: number;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-moonraker-test-"));
  const filePath = path.join(dir, "sample.gcode");
  const lines: string[] = [
    "; generated by OrcaSlicer for Creality K1 Max",
    "M104 S220",
    "M140 S60",
    "G28",
  ];
  const chunkLine = "G1 X120.500 Y140.250 Z0.200 E1.23456 F3000\n";
  const repetitions = Math.ceil(sizeApproxBytes / chunkLine.length);
  const content = `${lines.join("\n")}\n${chunkLine.repeat(repetitions)}M84\n`;
  fs.writeFileSync(filePath, content, "utf8");
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  return { dir, filePath, sha256, byteLength: buf.byteLength };
}

describe("MoonrakerAdapter: protocol, streaming, telemetry, and security", () => {
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      const fn = disposables.pop()!;
      await fn();
    }
  });

  it("streams multipart G-code upload with sha256, root=gcodes, path=lapin, print=true, and sanitized filename", async () => {
    const server = await startMockMoonrakerServer({
      requiredApiKey: "k1-secret-api-key",
    });
    disposables.push(() => server.close());

    const gcode = createTempGcodeFile(350 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));

    const adapter = new MoonrakerAdapter(
      "k1-max",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        apiKey: "k1-secret-api-key",
        minFreeStorageMb: 500,
      },
      {},
      { autoConnect: false },
    );
    disposables.push(() => adapter.dispose());

    await adapter.startPrint({
      jobId: "job-1",
      filename: "../../evil \"part\"\r\nname.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });

    const { uploads } = server.getState();
    assert.equal(uploads.length, 1);
    const upload = uploads[0]!;
    assert.equal(upload.apiKey, "k1-secret-api-key");
    assert.equal(upload.fields["root"], "gcodes");
    assert.equal(upload.fields["path"], "lapin");
    assert.equal(upload.fields["checksum"], gcode.sha256);
    assert.equal(upload.fields["print"], "true");
    assert.equal(upload.sha256Computed, gcode.sha256);
    assert.equal(upload.byteLength, gcode.byteLength);
    assert.ok(!upload.filename.includes(".."));
    assert.ok(!upload.filename.includes("\r"));
    assert.ok(!upload.filename.includes("\n"));
    assert.ok(!upload.filename.includes('"'));
    assert.ok(upload.filename.endsWith(".gcode"));
  });

  it("maps HTTP 422 from Moonraker upload to AppError GCODE_CHECKSUM_MISMATCH (422)", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    server.setUploadBehavior("force-422");

    const gcode = createTempGcodeFile(16 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));

    const adapter = new MoonrakerAdapter(
      "k1-max",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      { autoConnect: false },
    );
    disposables.push(() => adapter.dispose());

    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-422",
          filename: "cube.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "GCODE_CHECKSUM_MISMATCH" &&
        err.statusCode === 422,
    );

    // HTTP 201 with print_started: false must fail instead of leaving Hub stuck in heating/printing.
    server.setUploadBehavior("print-not-started");
    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-not-started",
          filename: "cube.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.statusCode === 502,
    );
  });

  it("blocks startPrint when free storage is below minFreeStorageMb and fails closed on malformed storage data", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    server.setDiskUsage(250 * 1024 * 1024, 8 * 1024 * 1024 * 1024);

    const gcode = createTempGcodeFile(8 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));

    const adapter = new MoonrakerAdapter(
      "k1-max",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      { autoConnect: false },
    );
    disposables.push(() => adapter.dispose());

    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-low-disk",
          filename: "cube.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "PRINTER_STORAGE_LOW" &&
        err.statusCode === 409,
    );
    assert.equal(server.getState().uploads.length, 0);

    // Malformed disk_usage payload must fail closed (never return null or allow upload).
    server.setDirectoryHandler(() => ({ result: { disk_usage: { free: -10 } } }));
    await assert.rejects(
      () => adapter.checkStorage(),
      (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR",
    );
  });

  it("says that nothing was sent only for a refusal raised before the upload", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    const gcode = createTempGcodeFile(8 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    const adapter = new MoonrakerAdapter(
      "k1-max",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {},
    );
    disposables.push(() => adapter.dispose());
    await adapter.getStatus();
    await waitFor(() => server.getState().wsConnectionCount >= 1);

    const print = (state: string) =>
      server.broadcastStatusUpdate({ print_stats: { state, filename: "local.gcode" } });
    const start = async () => {
      const before = server.getState().uploads.length;
      const err = await adapter
        .startPrint({
          jobId: "job-1",
          filename: "cube.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        })
        .then(() => assert.fail("must refuse"), (error: AppError) => error);
      return {
        code: err.code,
        sentToPrinter: err.details?.["sentToPrinter"],
        uploads: server.getState().uploads.length - before,
      };
    };

    server.setDiskUsage(250 * 1024 * 1024, 8 * 1024 * 1024 * 1024);
    assert.deepEqual(await start(), { code: "PRINTER_STORAGE_LOW", sentToPrinter: false, uploads: 0 });
    server.setDirectoryHandler(() => ({ result: { disk_usage: { free: -10 } } }));
    assert.deepEqual(await start(), { code: "ADAPTER_ERROR", sentToPrinter: false, uploads: 0 });
    server.setDirectoryHandler(null);
    server.setDiskUsage(4 * 1024 * 1024 * 1024, 8 * 1024 * 1024 * 1024);

    server.setUploadBehavior("force-422");
    assert.deepEqual(await start(), { code: "GCODE_CHECKSUM_MISMATCH", sentToPrinter: undefined, uploads: 1 });
    server.setUploadBehavior("print-not-started");
    assert.deepEqual(await start(), { code: "ADAPTER_ERROR", sentToPrinter: undefined, uploads: 1 });

    // Another print seen during the upload keeps its code, but the file was already on its way.
    server.setUploadBehavior("ok");
    server.setUploadHook(async () => {
      print("printing");
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    assert.deepEqual(await start(), { code: "BED_NOT_CONFIRMED", sentToPrinter: undefined, uploads: 1 });
    server.setUploadHook(null);
    assert.deepEqual(await start(), { code: "PRINTER_BUSY", sentToPrinter: false, uploads: 0 });
  });

  it("handles pause, resume, and cancel cleanly without duplicate failure callback on WS cancelled event", async () => {
    const server = await startMockMoonrakerServer({ requiredApiKey: "ctrl-key" });
    disposables.push(() => server.close());

    const failedEvents: Array<{ jobId: string; reason: string }> = [];
    const statuses: PrinterStatus[] = [];

    const adapter = new MoonrakerAdapter(
      "k1-max",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        apiKey: "ctrl-key",
        minFreeStorageMb: 500,
      },
      {
        onStatusChange: (status) => statuses.push(status),
        onJobFailed: (_id, jobId, reason) =>
          failedEvents.push({ jobId, reason }),
      },
      { reconnectDelaysMs: [20, 40] },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => server.getState().subscribeMessages.length === 1);

    const gcode = createTempGcodeFile(8 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    await adapter.startPrint({
      jobId: "job-ctrl",
      filename: "part.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });

    await adapter.pause();
    assert.equal((await adapter.getStatus()).state, "paused");

    await adapter.resume();
    assert.equal((await adapter.getStatus()).state, "printing");

    await adapter.cancel();
    assert.equal((await adapter.getStatus()).state, "idle");

    // Moonraker broadcasts `cancelled` right after HTTP cancel completes.
    server.broadcastStatusUpdate({
      print_stats: { state: "cancelled", filename: "lapin/part.gcode" },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(failedEvents.length, 0);
    assert.deepEqual(
      server.getState().controls.map((c) => c.action),
      ["pause", "resume", "cancel"],
    );
    assert.ok(server.getState().controls.every((c) => c.apiKey === "ctrl-key"));
    assert.ok(statuses.length >= 3);
  });

  it("authenticates WebSocket with oneshot token, merges partial notify_status_update deltas, and reconnects after drop", async () => {
    const server = await startMockMoonrakerServer({
      requiredApiKey: "ws-secret-key",
    });
    disposables.push(() => server.close());

    const completed: string[] = [];
    const failed: Array<{ jobId: string; reason: string }> = [];
    const adapter = new MoonrakerAdapter(
      "k1-max",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        apiKey: "ws-secret-key",
        minFreeStorageMb: 500,
      },
      {
        onJobCompleted: (_pid, jobId) => completed.push(jobId),
        onJobFailed: (_pid, jobId, reason) => failed.push({ jobId, reason }),
      },
      { reconnectDelaysMs: [25, 50, 100] },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => server.getState().subscribeMessages.length === 1);
    assert.equal(server.getState().oneshotTokensIssued.length, 1);
    assert.equal(
      server.getState().wsTokensReceived[0],
      server.getState().oneshotTokensIssued[0],
    );

    const gcode = createTempGcodeFile(8 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    await adapter.startPrint({
      jobId: "job-ws-1",
      filename: "benchy.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });

    // Partial delta 1: state + nozzle target
    server.broadcastStatusUpdate({
      print_stats: {
        state: "printing",
        filename: "lapin/benchy.gcode",
        print_duration: 120,
      },
      extruder: { temperature: 219.8, target: 220 },
      heater_bed: { temperature: 60.2, target: 60 },
      display_status: { progress: 0.25 },
    });

    await waitFor(() => {
      return false;
    }, 30).catch(() => {});

    let status = await adapter.getStatus();
    assert.equal(status.state, "printing");
    assert.equal(status.temperatures.nozzleCurrent, 219.8);
    assert.equal(status.temperatures.nozzleTarget, 220);
    assert.equal(status.temperatures.bedCurrent, 60.2);
    assert.equal(status.progress, 0.25);
    assert.equal(status.estimatedTotalSec, 480);

    // Partial delta 2: only progress updates; temperatures must remain intact.
    server.broadcastStatusUpdate({
      display_status: { progress: 0.5 },
    });
    await waitFor(() => true, 20);
    await new Promise((r) => setTimeout(r, 30));
    status = await adapter.getStatus();
    assert.equal(status.progress, 0.5);
    assert.equal(status.temperatures.nozzleCurrent, 219.8);
    assert.equal(status.temperatures.bedTarget, 60);

    // Simulate network drop and verify automatic reconnect with fresh oneshot token.
    server.dropAllWsClients();
    await waitFor(() => server.getState().subscribeMessages.length >= 2, 2000);
    assert.ok(server.getState().oneshotTokensIssued.length >= 2);
    assert.notEqual(
      server.getState().oneshotTokensIssued[0],
      server.getState().oneshotTokensIssued[1],
    );

    // Completion fires once even if Moonraker repeats `complete`.
    server.broadcastStatusUpdate({
      print_stats: { state: "complete" },
      display_status: { progress: 1 },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "complete" },
    });
    await waitFor(() => completed.length === 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(completed, ["job-ws-1"]);
    assert.equal(failed.length, 0);

    // Second job fails via printer screen cancel (without Hub calling adapter.cancel).
    await adapter.startPrint({
      jobId: "job-ws-2",
      filename: "benchy2.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    server.broadcastStatusUpdate({
      print_stats: {
        state: "cancelled",
        filename: "lapin/benchy2.gcode",
        message: "Cancelled on touchscreen",
      },
    });
    await waitFor(() => failed.length === 1);
    assert.equal(failed[0]?.jobId, "job-ws-2");

    // Third job: printer reboots during WS drop and comes back in `standby` -> fails active job.
    await adapter.startPrint({
      jobId: "job-ws-3",
      filename: "benchy3.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/benchy3.gcode" },
    });
    await new Promise((r) => setTimeout(r, 40));
    const printingCheck = await adapter.getStatus();
    assert.equal(printingCheck.state, "printing");

    server.setQueryStatus({
      print_stats: {
        state: "standby",
        filename: "",
        total_duration: 0,
        print_duration: 0,
        filament_used: 0,
        message: "",
      },
      display_status: { progress: 0 },
      extruder: { temperature: 30, target: 0 },
      heater_bed: { temperature: 28, target: 0 },
    });
    server.dropAllWsClients();
    await waitFor(() => failed.length === 2, 2000);
    assert.equal(failed[1]?.jobId, "job-ws-3");
  });

  it("detects external prints without false positives during Hub startPrint and marks bed occupied in Hub integration", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    // 1. Verify mid-upload WS printing event does NOT trigger false external-print detection.
    server.setUploadBehavior("emit-printing-mid-upload");
    const externalEvents: Array<{ printerId: string; filename: string }> = [];
    const directAdapter = new MoonrakerAdapter(
      "k1-race",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {
        onExternalPrintDetected: (printerId, filename) =>
          externalEvents.push({ printerId, filename }),
      },
      { reconnectDelaysMs: [20, 40] },
    );
    disposables.push(() => directAdapter.dispose());

    await waitFor(() => server.getState().subscribeMessages.length === 1);

    const gcode = createTempGcodeFile(12 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    await directAdapter.startPrint({
      jobId: "job-race",
      filename: "race.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(externalEvents.length, 0);

    await directAdapter.dispose();

    // 2. End-to-end Hub integration: AdapterRegistry instantiates MoonrakerAdapter and
    // an external print immediately locks bedState to `occupied`.
    const gcodeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "lapin-hub-moonraker-"),
    );
    disposables.push(() =>
      fs.rmSync(gcodeDir, { recursive: true, force: true }),
    );

    const hub = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: gcodeDir,
        LAPIN_SEED_MOCK_PRINTERS: "false",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "StrongPassword123!",
      }),
    );
    disposables.push(() => hub.close());

    const adminUser = hub.services.auth.listUsers()[0]!;

    const created = await hub.services.printers.createPrinter(adminUser, {
      name: "K1 Max Lab",
      model: "Creality K1 Max",
      bedX: 300,
      bedY: 300,
      bedZ: 300,
      maxNozzleTemp: 300,
      maxBedTemp: 100,
      connectionConfig: {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      cameraUrl: null,
      maintenanceMode: false,
    });

    await hub.services.printers.confirmBedClear(adminUser, created.id, {
      mode: "local",
      confirmedTwice: true,
    });

    // Instantiate adapter via registry (triggers WS connection)
    const beforeStatus = await hub.services.printers.getPrinterWithStatus(
      created.id,
      "admin",
    );
    assert.equal(beforeStatus.profile.bedState, "clear_confirmed");

    await waitFor(() => server.getState().activeWsCount >= 1);

    // Someone starts a print directly on the K1 Max screen
    server.broadcastStatusUpdate({
      print_stats: {
        state: "printing",
        filename: "usb_stick_part.gcode",
      },
    });

    await waitFor(() => {
      const current = hub.services.printers.requirePrinter(created.id);
      return current.bedState === "occupied";
    });

    const lockedProfile = hub.services.printers.requirePrinter(created.id);
    assert.equal(lockedProfile.bedState, "occupied");
  });

  it("resolves relative and absolute camera URLs, rejects unsafe schemes/credentials, and falls back safely", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const adapter = new MoonrakerAdapter(
      "k1-cam",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: false,
        fallbackCameraUrl: "http://127.0.0.1:8081/?action=snapshot",
      },
    );
    disposables.push(() => adapter.dispose());

    // Relative URLs resolved against baseUrl
    let cam = await adapter.getCameraSource();
    assert.deepEqual(cam, {
      streamUrl: `${server.baseUrl}/webcam/?action=stream`,
      snapshotUrl: `${server.baseUrl}/webcam/?action=snapshot`,
    });

    // Reject javascript:, file://, ftp://, protocol-relative //, backslash variants, CRLF, and embedded credentials
    server.setWebcams([
      {
        name: "Evil 1",
        enabled: true,
        stream_url: "javascript:alert(1)",
        snapshot_url: "file:///etc/passwd",
      },
      {
        name: "Evil 2",
        enabled: true,
        stream_url: "ftp://127.0.0.1/cam",
        snapshot_url: "//evil.example/snap.jpg",
      },
      {
        name: "Evil Backslash",
        enabled: true,
        stream_url: "/\\evil.example/stream",
        snapshot_url: "\\/evil.example/snap.jpg",
      },
      {
        name: "Evil Control Consecutive",
        enabled: true,
        stream_url: "http://127.0.0.1:8080/a\r\nX-Inject: 1",
        snapshot_url: "\n/evil",
      },
      {
        name: "Evil Control Middle",
        enabled: true,
        stream_url: "/\r\n/evil.example/stream",
        snapshot_url: "/\r\n/evil.example/snap",
      },
      {
        name: "Evil 3",
        enabled: true,
        stream_url: "http://user:pass@127.0.0.1:8080/stream",
        snapshot_url: "https://user:pass@127.0.0.1:8080/snap",
      },
      {
        name: "Valid Absolute",
        enabled: true,
        stream_url: "http://127.0.0.1:8082/stream",
        snapshot_url: "http://127.0.0.1:8082/snapshot",
      },
    ]);
    cam = await adapter.getCameraSource();
    assert.deepEqual(cam, {
      streamUrl: "http://127.0.0.1:8082/stream",
      snapshotUrl: "http://127.0.0.1:8082/snapshot",
    });

    // When all webcams are invalid or endpoint fails, fall back to profile.cameraUrl
    server.setWebcams([
      {
        name: "Only Bad",
        enabled: true,
        stream_url: "javascript:void(0)",
        snapshot_url: "data:image/svg+xml,<svg/>",
      },
    ]);
    cam = await adapter.getCameraSource();
    assert.deepEqual(cam, {
      streamUrl: "http://127.0.0.1:8081/?action=snapshot",
      snapshotUrl: "http://127.0.0.1:8081/?action=snapshot",
    });

    server.setWebcamsStatus(500);
    cam = await adapter.getCameraSource();
    assert.deepEqual(cam, {
      streamUrl: "http://127.0.0.1:8081/?action=snapshot",
      snapshotUrl: "http://127.0.0.1:8081/?action=snapshot",
    });

    // Without fallbackCameraUrl, returns null
    const adapterNoFallback = new MoonrakerAdapter(
      "k1-no-cam",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      { autoConnect: false, fallbackCameraUrl: null },
    );
    disposables.push(() => adapterNoFallback.dispose());
    assert.equal(await adapterNoFallback.getCameraSource(), null);
  });

  it("enforces timeouts, rejects oversized/malformed/redirect upstream responses, and never leaks apiKey or oneshot token", async () => {
    const secretApiKey = "SUPER-SECRET-MOONRAKER-KEY-999";
    const server = await startMockMoonrakerServer({
      requiredApiKey: secretApiKey,
    });
    disposables.push(() => server.close());

    // 1. Timeout on stalled upstream
    server.setDirectoryHandler(async () => {
      await new Promise(() => {
        // stall forever
      });
    });

    const adapter = new MoonrakerAdapter(
      "k1-sec",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        apiKey: secretApiKey,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: false,
        requestTimeoutMs: 120,
        maxResponseBytes: 1024,
      },
    );
    disposables.push(() => adapter.dispose());

    const startMs = Date.now();
    await assert.rejects(
      () => adapter.checkStorage(),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.statusCode === 504,
    );
    assert.ok(Date.now() - startMs < 1500);

    // 2. Oversized JSON response capped immediately
    server.setDirectoryHandler(() => ({
      result: {
        disk_usage: { free: 1000, total: 2000 },
        padding: "A".repeat(4096),
      },
    }));
    await assert.rejects(
      () => adapter.checkStorage(),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.statusCode === 502 &&
        String(err.details?.["reason"] ?? "").includes("too large"),
    );

    // 3. Raw upstream error body and wrong API key must NEVER leak secrets
    const badKeyAdapter = new MoonrakerAdapter(
      "k1-leak-check",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        apiKey: "WRONG-SECRET-TOKEN-XYZ",
        minFreeStorageMb: 500,
      },
      {},
      { autoConnect: false, requestTimeoutMs: 500 },
    );
    disposables.push(() => badKeyAdapter.dispose());

    let caughtError: unknown = null;
    try {
      await badKeyAdapter.pause();
    } catch (err) {
      caughtError = err;
    }
    assert.ok(caughtError instanceof AppError);
    const serialized = JSON.stringify({
      message: caughtError.message,
      body: caughtError.toApiBody(),
    });
    assert.ok(!serialized.includes("WRONG-SECRET-TOKEN-XYZ"));
    assert.ok(!serialized.includes(secretApiKey));

    // 4. Redirect rejected on upload
    server.setDirectoryHandler(null);
    server.setUploadBehavior("redirect");
    const gcode = createTempGcodeFile(4 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-redirect",
          filename: "cube.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.statusCode === 502,
    );

    // 5. Malformed / binary / oversized WS messages never crash and secrets in status.message are redacted
    const failedReasons: string[] = [];
    const wsAdapter = new MoonrakerAdapter(
      "k1-ws-sec",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        apiKey: secretApiKey,
        minFreeStorageMb: 500,
      },
      {
        onJobFailed: (_id, _jobId, reason) => failedReasons.push(reason),
      },
      {
        maxWsMessageBytes: 1024,
        reconnectDelaysMs: [30, 60],
      },
    );
    disposables.push(() => wsAdapter.dispose());

    await waitFor(() => server.getState().subscribeMessages.length >= 1);
    const issuedToken = server.getState().oneshotTokensIssued.at(-1)!;

    // Invalid JSON and binary frames ignored safely
    server.broadcastRawWs("{not-valid-json");
    server.broadcastRawWs("null");
    server.broadcastBinaryWs(Buffer.from([0x00, 0x01, 0x02, 0xff]));

    // Message containing secret apiKey and oneshot token must be redacted
    server.setUploadBehavior("checksum-check");
    await wsAdapter.startPrint({
      jobId: "job-redact",
      filename: "cube.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    server.broadcastStatusUpdate({
      print_stats: {
        state: "error",
        message: `Upstream failed key=${secretApiKey} tok=${issuedToken}`,
      },
    });
    await waitFor(() => failedReasons.length === 1);
    assert.ok(!failedReasons[0]!.includes(secretApiKey));
    assert.ok(!failedReasons[0]!.includes(issuedToken));
    assert.ok(failedReasons[0]!.includes("[REDACTED]"));

    const latestStatus = await wsAdapter.getStatus();
    assert.ok(!(latestStatus.message ?? "").includes(secretApiKey));
    assert.ok(!(latestStatus.message ?? "").includes(issuedToken));

    // Oversized WS payload disconnects cleanly and reconnects without crashing
    const wsBefore = server.getState().subscribeMessages.length;
    server.broadcastRawWs(JSON.stringify({ padding: "X".repeat(2048) }));
    await waitFor(
      () => server.getState().subscribeMessages.length > wsBefore,
      2000,
    );
  });

  it("disposes cleanly while reconnect timers and stalled HTTP calls are pending", async () => {
    // Unreachable/hanging raw TCP server to test abort on dispose()
    const rawServer = http.createServer((_req, _res) => {
      // Never respond
    });
    await new Promise<void>((resolve) =>
      rawServer.listen(0, "127.0.0.1", () => resolve()),
    );
    disposables.push(
      () => new Promise<void>((resolve) => rawServer.close(() => resolve())),
    );
    const addr = rawServer.address();
    assert.ok(addr && typeof addr !== "string");
    const hangBaseUrl = `http://127.0.0.1:${addr.port}`;

    const adapter = new MoonrakerAdapter(
      "k1-dispose",
      {
        type: "moonraker",
        baseUrl: hangBaseUrl,
        minFreeStorageMb: 500,
      },
      {},
      {
        requestTimeoutMs: 10_000,
        wsConnectTimeoutMs: 100,
        reconnectDelaysMs: [50, 100],
      },
    );

    const pendingStorage = adapter.checkStorage();
    await new Promise((r) => setTimeout(r, 30));
    await adapter.dispose();
    // Idempotent second dispose()
    await adapter.dispose();

    await assert.rejects(
      () => pendingStorage,
      (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR",
    );

    assert.equal((await adapter.getStatus()).state, "offline");
  });

  it("deduplicates concurrent getStatus polls and applies offline cooldown so a powered-off printer never hangs the Hub", async () => {
    let queryCount = 0;
    const stallServer = http.createServer((_req, _res) => {
      queryCount += 1;
      // Intentionally stall
    });
    await new Promise<void>((resolve) =>
      stallServer.listen(0, "127.0.0.1", () => resolve()),
    );
    disposables.push(
      () => new Promise<void>((resolve) => stallServer.close(() => resolve())),
    );
    const addr = stallServer.address();
    assert.ok(addr && typeof addr !== "string");

    const adapter = new MoonrakerAdapter(
      "k1-cooldown",
      {
        type: "moonraker",
        baseUrl: `http://127.0.0.1:${addr.port}`,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: false,
        statusPollTimeoutMs: 120,
        offlinePollCooldownMs: 2_000,
      },
    );
    disposables.push(() => adapter.dispose());

    // 5 concurrent callers share a single poll request
    const results = await Promise.all([
      adapter.getStatus(),
      adapter.getStatus(),
      adapter.getStatus(),
      adapter.getStatus(),
      adapter.getStatus(),
    ]);
    assert.equal(queryCount, 1);
    assert.ok(results.every((s) => s.state === "offline"));

    // Immediate subsequent call returns offline in <50ms without another stalled request
    const t0 = Date.now();
    const cached = await adapter.getStatus();
    assert.equal(cached.state, "offline");
    assert.equal(queryCount, 1);
    assert.ok(Date.now() - t0 < 50);

    // Boot reconciliation retry (`bypassCooldown: true`) MUST issue a fresh probe
    const retried = await adapter.getStatus({ bypassCooldown: true });
    assert.equal(retried.state, "offline");
    assert.equal(queryCount, 2);
  });

  it("re-subscribes on notify_klippy_ready, supports attachActiveJob after restart, and rejects CR/LF apiKey safely", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const completed: string[] = [];
    const external: string[] = [];
    const adapter = new MoonrakerAdapter(
      "k1-klippy-ready",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {
        onJobCompleted: (_pid, jobId) => completed.push(jobId),
        onExternalPrintDetected: (_pid, fn) => external.push(fn),
      },
      { reconnectDelaysMs: [20, 40] },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => server.getState().subscribeMessages.length === 1);

    // Re-attach an already active job (e.g. after Hub restart while K1 Max is printing)
    adapter.attachActiveJob("reattached-job-1", "lapin/part.gcode");
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/part.gcode" },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(external.length, 0);

    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/part.gcode" },
    });
    await waitFor(() => completed.length === 1);
    assert.deepEqual(completed, ["reattached-job-1"]);

    // Klippy disconnect -> ready triggers automatic re-subscribe without restarting Hub
    server.broadcastRawWs(
      JSON.stringify({ jsonrpc: "2.0", method: "notify_klippy_disconnected" }),
    );
    await waitFor(() => true, 20);
    await new Promise((r) => setTimeout(r, 30));
    server.setQueryStatus({
      print_stats: {
        state: "standby",
        filename: "",
        total_duration: 0,
        print_duration: 0,
        message: "",
      },
      display_status: { progress: 0 },
      extruder: { temperature: 28, target: 0 },
      heater_bed: { temperature: 26, target: 0 },
    });
    server.broadcastRawWs(
      JSON.stringify({ jsonrpc: "2.0", method: "notify_klippy_ready" }),
    );
    await waitFor(() => server.getState().subscribeMessages.length >= 2);
    const restored = await adapter.getStatus();
    assert.equal(restored.state, "idle");

    // Malformed API key with CRLF rejected cleanly without leaking timers
    const ctlAdapter = new MoonrakerAdapter(
      "k1-crlf-key",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        apiKey: "bad\r\nX-Evil: true",
        minFreeStorageMb: 500,
      },
      {},
      { autoConnect: false, requestTimeoutMs: 500 },
    );
    disposables.push(() => ctlAdapter.dispose());

    await assert.rejects(
      () => ctlAdapter.checkStorage(),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "VALIDATION_ERROR" &&
        err.statusCode === 400,
    );
  });

  it("respects offlinePollCooldownMs in getCameraSource and updates fallbackCameraUrl live without restarting adapter", async () => {
    let hitCount = 0;
    const stallServer = http.createServer((_req, _res) => {
      hitCount += 1;
      // Intentionally stall
    });
    await new Promise<void>((resolve) =>
      stallServer.listen(0, "127.0.0.1", () => resolve()),
    );
    disposables.push(
      () => new Promise<void>((resolve) => stallServer.close(() => resolve())),
    );
    const addr = stallServer.address();
    assert.ok(addr && typeof addr !== "string");

    const adapter = new MoonrakerAdapter(
      "k1-cam-cooldown",
      {
        type: "moonraker",
        baseUrl: `http://127.0.0.1:${addr.port}`,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: false,
        statusPollTimeoutMs: 120,
        offlinePollCooldownMs: 2_000,
        fallbackCameraUrl: "http://127.0.0.1:8081/snapshot",
      },
    );
    disposables.push(() => adapter.dispose());

    assert.equal((await adapter.getStatus()).state, "offline");
    assert.equal(hitCount, 1);

    // getCameraSource during offline cooldown must return fallback immediately without stalling
    const t0 = Date.now();
    const cam1 = await adapter.getCameraSource();
    assert.deepEqual(cam1, {
      streamUrl: "http://127.0.0.1:8081/snapshot",
      snapshotUrl: "http://127.0.0.1:8081/snapshot",
    });
    assert.equal(hitCount, 1);
    assert.ok(Date.now() - t0 < 50);

    // Clearing fallbackCameraUrl live immediately clears getCameraSource()
    adapter.setFallbackCameraUrl(null);
    assert.equal(await adapter.getCameraSource(), null);

    // Hub PATCH cameraUrl updates existing Moonraker adapter live (no stale hasCamera)
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    server.setWebcams([]);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-mr-cam-live-"));
    disposables.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const hub = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: path.join(tmpDir, "gcodes"),
        LAPIN_SEED_MOCK_PRINTERS: "false",
        LAPIN_COOKIE_SECURE: "false",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "AdminPassword123!",
      }),
    );
    disposables.push(() => hub.close());

    const loginRes = await hub.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "AdminPassword123!" },
    });
    const cookie = (loginRes.headers["set-cookie"] as string).split(";")[0]!;

    const created = await hub.app.inject({
      method: "POST",
      url: "/api/printers",
      headers: { cookie },
      payload: {
        name: "K1 Live Cam",
        model: "Creality K1 Max",
        bedX: 300,
        bedY: 300,
        bedZ: 300,
        maxNozzleTemp: 300,
        maxBedTemp: 100,
        connectionConfig: {
          type: "moonraker",
          baseUrl: server.baseUrl,
          minFreeStorageMb: 500,
        },
        cameraUrl: "http://127.0.0.1:8081/snapshot",
      },
    });
    assert.equal(created.statusCode, 201);
    const printerId = (created.json() as { printer: { id: string } }).printer.id;

    const beforePatch = await hub.app.inject({
      method: "GET",
      url: `/api/printers/${printerId}`,
      headers: { cookie },
    });
    assert.equal(
      (beforePatch.json() as { printer: { hasCamera: boolean } }).printer.hasCamera,
      true,
    );
    const adapterBefore = hub.registry.get(printerId);
    assert.ok(adapterBefore);

    const clearPatch = await hub.app.inject({
      method: "PATCH",
      url: `/api/printers/${printerId}`,
      headers: { cookie },
      payload: { cameraUrl: null },
    });
    assert.equal(clearPatch.statusCode, 200);
    // Must keep the exact same adapter instance (never tear down active prints)
    assert.equal(hub.registry.get(printerId), adapterBefore);

    const afterPatch = await hub.app.inject({
      method: "GET",
      url: `/api/printers/${printerId}`,
      headers: { cookie },
    });
    assert.equal(
      (afterPatch.json() as { printer: { hasCamera: boolean } }).printer.hasCamera,
      false,
    );
  });

  it("reconciles active, completed-during-downtime, stale-starting, and offline Moonraker jobs cleanly across Hub restarts", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    server.setUploadBehavior("checksum-check");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-mr-reconcile-"));
    disposables.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const dbPath = path.join(tmpDir, "hub.db");
    const gcodeDir = path.join(tmpDir, "gcodes");

    const startHub = () =>
      createHubApp(
        loadHubConfig({
          LAPIN_DB_PATH: dbPath,
          LAPIN_GCODE_DIR: gcodeDir,
          LAPIN_SEED_MOCK_PRINTERS: "false",
          LAPIN_COOKIE_SECURE: "false",
          LAPIN_ADMIN_USERNAME: "admin",
          LAPIN_ADMIN_PASSWORD: "AdminPassword123!",
        }),
      );

    const gcodeBody = [
      "; generated by OrcaSlicer",
      "; printer_model = Creality K1 Max",
      "G28",
      "G90",
      "M140 S60",
      "M104 S220",
      "G1 X50 Y50 Z0.2 F1500",
      "G1 X90 Y90 E2.0 F1200",
      "M104 S0",
      "M140 S0",
      "M84",
      "",
    ].join("\n");

    const makeMultipart = (filename: string, content: string) => {
      const boundary = "----LapinMrReconcileBoundary";
      const payload = [
        `--${boundary}`,
        `Content-Disposition: form-data; name="file"; filename="${filename}"`,
        "Content-Type: application/octet-stream",
        "",
        content,
        `--${boundary}--`,
        "",
      ].join("\r\n");
      return {
        body: Buffer.from(payload, "utf8"),
        contentType: `multipart/form-data; boundary=${boundary}`,
      };
    };

    // 1. Hub #1 starts a print on Moonraker, then restarts mid-print
    const hub1 = await startHub();
    const loginRes = await hub1.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "AdminPassword123!" },
    });
    const cookie = (loginRes.headers["set-cookie"] as string).split(";")[0]!;

    const created = await hub1.app.inject({
      method: "POST",
      url: "/api/printers",
      headers: { cookie },
      payload: {
        name: "K1 Restart Test",
        model: "Creality K1 Max",
        bedX: 300,
        bedY: 300,
        bedZ: 300,
        maxNozzleTemp: 300,
        maxBedTemp: 100,
        connectionConfig: {
          type: "moonraker",
          baseUrl: server.baseUrl,
          minFreeStorageMb: 500,
        },
        cameraUrl: null,
      },
    });
    assert.equal(created.statusCode, 201);
    const printerId = (created.json() as { printer: { id: string } }).printer.id;

    await hub1.app.inject({
      method: "POST",
      url: `/api/printers/${printerId}/bed/confirm`,
      headers: { cookie },
      payload: { mode: "local", confirmedTwice: true },
    });

    const mp1 = makeMultipart("part1.gcode", gcodeBody);
    const start1 = await hub1.app.inject({
      method: "POST",
      url: `/api/printers/${printerId}/print`,
      headers: { cookie, "content-type": mp1.contentType },
      payload: mp1.body,
    });
    assert.equal(start1.statusCode, 201);
    const job1Id = (start1.json() as { job: { id: string } }).job.id;

    // Moonraker reports active printing while Hub #1 shuts down
    server.setQueryStatus({
      print_stats: {
        state: "printing",
        filename: "lapin/part1.gcode",
        total_duration: 120,
        print_duration: 100,
        message: "",
      },
      display_status: { progress: 0.45 },
      extruder: { temperature: 220, target: 220 },
      heater_bed: { temperature: 60, target: 60 },
    });
    await hub1.close();

    // 2. Hub #2 starts up mid-print -> must re-attach without false external_print_detected
    const hub2 = await startHub();
    const auditMid = hub2.services.printers.getAuditLog(printerId, 50, "master_admin");
    assert.equal(
      auditMid.some((e) => e.action === "printer.external_print_detected"),
      false,
      "Re-attached Moonraker print must never trigger external_print_detected",
    );
    assert.equal(hub2.services.printers.requirePrinter(printerId).bedState, "printing");

    await waitFor(() => server.getState().activeWsCount >= 1);
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/part1.gcode" },
      display_status: { progress: 1 },
    });
    await waitFor(
      () => hub2.services.printers.requirePrinter(printerId).bedState === "occupied",
    );
    const job1After = hub2.services.prints.listJobs(10, printerId).find((j) => j.id === job1Id);
    assert.equal(job1After?.state, "completed");

    // 3. Job completes WHILE Hub is down -> Hub #3 reconciles as `completed` (never overwritten to `failed`)
    await hub2.app.inject({
      method: "POST",
      url: `/api/printers/${printerId}/bed/confirm`,
      headers: { cookie },
      payload: { mode: "local", confirmedTwice: true },
    });
    server.setQueryStatus({
      print_stats: {
        state: "standby",
        filename: "",
        total_duration: 0,
        print_duration: 0,
        message: "",
      },
      display_status: { progress: 0 },
      extruder: { temperature: 30, target: 0 },
      heater_bed: { temperature: 28, target: 0 },
    });
    const mp2 = makeMultipart("part2.gcode", `${gcodeBody}; v2\n`);
    const start2 = await hub2.app.inject({
      method: "POST",
      url: `/api/printers/${printerId}/print`,
      headers: { cookie, "content-type": mp2.contentType },
      payload: mp2.body,
    });
    assert.equal(start2.statusCode, 201);
    const job2Id = (start2.json() as { job: { id: string } }).job.id;
    await hub2.close();

    // Moonraker finished printing while Hub was stopped
    server.setQueryStatus({
      print_stats: {
        state: "complete",
        filename: "lapin/part2.gcode",
        total_duration: 300,
        print_duration: 280,
        message: "",
      },
      display_status: { progress: 1 },
      extruder: { temperature: 45, target: 0 },
      heater_bed: { temperature: 35, target: 0 },
    });

    const hub3 = await startHub();
    const job2After = hub3.services.prints.listJobs(10, printerId).find((j) => j.id === job2Id);
    assert.equal(job2After?.state, "completed");
    assert.equal(hub3.services.printers.requirePrinter(printerId).bedState, "occupied");

    // 4. Stale `starting` job when Moonraker still shows `complete` from an older file MUST fail (never false completed)
    hub3.db
      .prepare(
        `INSERT INTO jobs (id, printer_id, printer_name, user_id, user_display_name, filename, sha256, file_path, state, has_thumbnail, created_at)
         VALUES ('job-stale-starting', ?, 'K1 Restart Test', 'u1', 'Admin', 'part3.gcode', '0000000000000000000000000000000000000000000000000000000000000000', '/tmp/p3.gcode', 'starting', 0, ?)`,
      )
      .run(printerId, new Date().toISOString());
    await hub3.close();

    const hub4 = await startHub();
    disposables.push(() => hub4.close());
    const staleJob = hub4.services.prints
      .listJobs(10, printerId)
      .find((j) => j.id === "job-stale-starting");
    assert.equal(staleJob?.state, "failed");
    assert.equal(hub4.services.printers.requirePrinter(printerId).bedState, "unknown");
  });

  it("keeps the Hub running and saves what the K1 reported when SQLite refuses it", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    const gcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-mr-events-"));
    disposables.push(() => fs.rmSync(gcodeDir, { recursive: true, force: true }));

    const gcode = "; printer_model = Creality K1 Max\nG28\nG1 X50 Y50 Z0.2 F1500\nG1 X90 Y90 E2 F1200\nM84";
    const child = fork(
      fileURLToPath(new URL("./printer-events.child.js", import.meta.url)),
      [
        JSON.stringify({
          env: { LAPIN_GCODE_DIR: gcodeDir, LAPIN_SEED_MOCK_PRINTERS: "false" },
          baseUrl: server.baseUrl,
          gcode,
        }),
      ],
      { silent: true, timeout: 20_000, killSignal: "SIGKILL" },
    );
    let report: unknown = null;
    child.on("message", (message: Record<string, unknown>) => {
      if (!message["state"]) report = message;
      else void waitFor(() => server.getState().subscribeMessages.length > 0).then(() =>
        server.broadcastStatusUpdate({ print_stats: message }),
      );
    });
    const [code, signal] = await once(child, "exit");

    assert.deepEqual(
      { code, signal, report },
      {
        code: 0,
        signal: null,
        report: {
          notRefused: [],
          jobs: ["completed"],
          bed: "occupied",
          audits: [
            "bed.confirmed_clear",
            "bed.confirmed_clear",
            "print.completed",
            "print.started",
            "printer.created",
            "printer.external_print_detected",
          ],
        },
      },
    );
  });

  it("does not record as failed a print whose end SQLite refuses during start-up", async (t) => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    const gcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-mr-boot-"));
    disposables.push(() => fs.rmSync(gcodeDir, { recursive: true, force: true }));
    t.mock.method(console, "error", () => {});

    const db = openDatabase(":memory:");
    disposables.push(() => db.close());
    const { id: printerId } = new PrintersRepository(db).create({
      name: "K1 Boot Test",
      model: "Creality K1 Max",
      bedX: 300,
      bedY: 300,
      bedZ: 300,
      maxNozzleTemp: 300,
      maxBedTemp: 100,
      connectionConfig: { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      cameraUrl: null,
      maintenanceMode: false,
    });
    const { id: jobId } = new JobsRepository(db).create({
      printerId,
      userId: "u1",
      userDisplayName: "Jane Doe",
      filename: "part.gcode",
      sha256: "a".repeat(64),
      filePath: path.join(gcodeDir, "part.gcode"),
      state: "printing",
      metadata: null,
    });
    db.exec("UPDATE printers SET bed_state = 'printing'");
    server.setQueryStatus({ print_stats: { state: "complete", filename: "lapin/part.gcode" } });

    let refusals = 0;
    db.function("refuse_first", () => Number((refusals += 1) === 1));
    db.exec(`CREATE TEMP TRIGGER refusal BEFORE UPDATE ON main.jobs WHEN NEW.state = 'completed'
      AND refuse_first() BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const hub = await createHubServices(
      loadHubConfig({ LAPIN_GCODE_DIR: gcodeDir, LAPIN_SEED_MOCK_PRINTERS: "false" }),
      db,
      { onSessionsRevoked: () => {} },
    );
    disposables.push(() => hub.dispose());
    const saved = () => ({
      job: hub.printService.listJobs().find((job) => job.id === jobId)?.state,
      bed: hub.printerService.requirePrinter(printerId).bedState,
    });
    assert.equal(refusals, 1);
    assert.deepEqual(saved(), { job: "printing", bed: "printing" });
    await waitFor(() => saved().bed === "occupied");
    assert.equal(saved().job, "completed");
  });

  it("enforces same-host webcam discovery, caches getCameraSource, includes fileSize in storage guard, ignores residual complete, and disconnects silent half-open WS", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    // 1. Cross-host webcam discovery (e.g. K1 Max trying to pivot to LAN or localhost) MUST be rejected
    server.setWebcams([
      {
        name: "Cross Host Pivot",
        enabled: true,
        stream_url: "http://192.168.1.99:8080/stream",
        snapshot_url: "http://192.168.1.99:8080/snapshot",
      },
      {
        name: "Localhost Alias Pivot",
        enabled: true,
        stream_url: "http://localhost:8080/stream",
        snapshot_url: "http://localhost:8080/snapshot",
      },
    ]);

    const camAdapter = new MoonrakerAdapter(
      "k1-sec-p1",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: false,
        cameraCacheTtlMs: 60_000,
      },
    );
    disposables.push(() => camAdapter.dispose());

    assert.equal(await camAdapter.getCameraSource(), null);

    // 2. Same-host webcam is accepted and cached; live setFallbackCameraUrl invalidates cache
    server.setWebcams([
      {
        name: "Same Host Cam",
        enabled: true,
        stream_url: "http://127.0.0.1:8082/stream",
        snapshot_url: "http://127.0.0.1:8082/snapshot",
      },
    ]);
    // Still cached as null until invalidated
    assert.equal(await camAdapter.getCameraSource(), null);
    camAdapter.setFallbackCameraUrl(null);
    const camFresh = await camAdapter.getCameraSource();
    assert.equal(camFresh?.snapshotUrl, "http://127.0.0.1:8082/snapshot");

    // 3. Storage guard MUST include incoming file sizeBytes
    const gcode = createTempGcodeFile(2048);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    const minBytes = 500 * 1024 * 1024;
    server.setDiskUsage(minBytes + 1024, 8 * 1024 * 1024 * 1024);
    await assert.rejects(
      () =>
        camAdapter.startPrint({
          jobId: "job-size-guard",
          filename: "big.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
          sizeBytes: 10 * 1024 * 1024,
        }),
      (err: unknown) =>
        err instanceof AppError && err.code === "PRINTER_STORAGE_LOW",
    );

    // 4. Residual `complete` for an OLD filename right after startPrint MUST be ignored
    server.setDiskUsage(7 * 1024 * 1024 * 1024, 8 * 1024 * 1024 * 1024);
    const completed: string[] = [];
    const wsAdapter = new MoonrakerAdapter(
      "k1-residual",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {
        onJobCompleted: (_p, jobId) => completed.push(jobId),
      },
      {
        autoConnect: true,
        wsKeepaliveIntervalMs: 80,
        wsInactivityTimeoutMs: 220,
        reconnectDelaysMs: [5000],
      },
    );
    disposables.push(() => wsAdapter.dispose());

    await waitFor(() => server.getState().activeWsCount >= 1);
    await wsAdapter.startPrint({
      jobId: "job-new-1",
      filename: "new_part.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });

    // Broadcast residual `complete` for a DIFFERENT old file BEFORE new_part enters `printing`
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/older_finished.gcode" },
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(completed, [], "Residual complete from previous file must NOT complete new job");

    // Once new_part transitions printing -> complete, completion fires normally
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/new_part.gcode" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/new_part.gcode" },
    });
    await waitFor(() => completed.length === 1);
    assert.deepEqual(completed, ["job-new-1"]);

    // 5. Silent half-open WebSocket (no ping responses) MUST trigger inactivity disconnect -> offline
    let fakeSocketClosed = false;
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const silentAdapter = new MoonrakerAdapter(
      "k1-half-open",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: true,
        wsKeepaliveIntervalMs: 60,
        wsInactivityTimeoutMs: 160,
        reconnectDelaysMs: [5000],
        createWebSocket: () => {
          const fakeWs: MoonrakerWebSocketLike = {
            readyState: 1,
            send(data: string) {
              const parsed = JSON.parse(data) as { id?: number; method?: string };
              if (parsed.method === "printer.objects.subscribe") {
                queueMicrotask(() => {
                  for (const fn of listeners.get("message") ?? []) {
                    fn({
                      data: JSON.stringify({
                        jsonrpc: "2.0",
                        id: parsed.id,
                        result: {
                          status: {
                            print_stats: { state: "standby", filename: "" },
                          },
                        },
                      }),
                    });
                  }
                });
              }
              // Intentionally ignore `server.info` pings to simulate half-open Wi-Fi drop!
            },
            close() {
              fakeSocketClosed = true;
            },
            addEventListener(type, listener) {
              const list = listeners.get(type) ?? [];
              list.push(listener);
              listeners.set(type, list);
              if (type === "open") {
                queueMicrotask(() => listener({}));
              }
            },
            removeEventListener() {},
          };
          return fakeWs;
        },
      },
    );
    disposables.push(() => silentAdapter.dispose());

    await waitFor(() => fakeSocketClosed, 1500);
    assert.equal(fakeSocketClosed, true);

    // 6. Transient DNS/mDNS lookup failure MUST schedule reconnect (not permanently "Moonraker host blocked")
    const statusLog: PrinterStatus[] = [];
    const dnsRetryAdapter = new MoonrakerAdapter(
      "k1-dns-transient",
      {
        type: "moonraker",
        baseUrl: "http://nonexistent-printer-lapin.invalid:7125",
        minFreeStorageMb: 500,
      },
      {
        onStatusChange: (s) => statusLog.push(s),
      },
      {
        autoConnect: true,
        reconnectDelaysMs: [40, 80],
      },
    );
    disposables.push(() => dnsRetryAdapter.dispose());

    await waitFor(() => statusLog.length >= 1, 2000);
    assert.equal(statusLog[0]?.state, "offline");
    assert.equal(statusLog[0]?.message, "Moonraker disconnected");
    assert.notEqual(statusLog[0]?.message, "Moonraker host blocked");
    assert.notEqual(
      (dnsRetryAdapter as unknown as { reconnectTimer: unknown }).reconnectTimer,
      null,
      "Transient DNS failure must schedule WebSocket reconnect",
    );
  });

  it("T05-02: tracks lastObservedFilename separately from optimistic UI filename for filename-less deltas", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const gcode = createTempGcodeFile(4 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));

    // (a) LCD reprint of previous file sending { state: "printing" } WITHOUT filename during startPrint
    // MUST abort the upload with 409 BED_NOT_CONFIRMED and fire onExternalPrintDetected.
    server.setQueryStatus({
      print_stats: {
        state: "complete",
        filename: "touchscreen_local.gcode",
        total_duration: 120,
        print_duration: 110,
        filament_used: 500,
        message: "",
      },
      display_status: { progress: 1 },
      extruder: { temperature: 30, target: 0 },
      heater_bed: { temperature: 28, target: 0 },
    });

    const externalA: string[] = [];
    let latestFilenameA: string | null = null;
    const adapterA = new MoonrakerAdapter(
      "k1-t05-reprint",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {
        onStatusChange: (s) => {
          latestFilenameA = s.currentFilename;
        },
        onExternalPrintDetected: (_pid, fn) => externalA.push(fn),
      },
      { reconnectDelaysMs: [40, 80] },
    );
    disposables.push(() => adapterA.dispose());

    await waitFor(() => server.getState().subscribeMessages.length >= 1);
    await waitFor(() => latestFilenameA === "touchscreen_local.gcode");

    let releaseUploadA!: () => void;
    const uploadGateA = new Promise<void>((r) => {
      releaseUploadA = r;
    });
    server.setUploadHook(async () => {
      // Klipper reprints the already-loaded filename, so delta omits `filename`.
      server.broadcastStatusUpdate({
        print_stats: { state: "printing" },
      });
      await Promise.race([
        uploadGateA,
        new Promise<void>((r) => setTimeout(r, 250)),
      ]);
    });

    try {
      await assert.rejects(
        () =>
          adapterA.startPrint({
            jobId: "job-t05-a",
            filename: "hub-job.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 409 &&
          err.code === "BED_NOT_CONFIRMED",
      );
    } finally {
      releaseUploadA();
      server.setUploadHook(null);
    }
    assert.deepEqual(externalA, ["touchscreen_local.gcode"]);

    // (b) Residual { state: "complete" } WITHOUT filename from previous `lapin/antigo.gcode`
    // arriving right after HTTP 201 of startPrint("novo.gcode") MUST be ignored.
    server.setQueryStatus({
      print_stats: {
        state: "complete",
        filename: "lapin/antigo.gcode",
        total_duration: 200,
        print_duration: 190,
        filament_used: 800,
        message: "",
      },
      display_status: { progress: 1 },
      extruder: { temperature: 32, target: 0 },
      heater_bed: { temperature: 29, target: 0 },
    });

    const completedB: string[] = [];
    let latestFilenameB: string | null = null;
    const adapterB = new MoonrakerAdapter(
      "k1-t05-residual",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {
        onStatusChange: (s) => {
          latestFilenameB = s.currentFilename;
        },
        onJobCompleted: (_pid, jobId) => completedB.push(jobId),
      },
      { reconnectDelaysMs: [40, 80] },
    );
    disposables.push(() => adapterB.dispose());

    await waitFor(() => latestFilenameB === "lapin/antigo.gcode");

    await adapterB.startPrint({
      jobId: "job-novo",
      filename: "novo.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    const optimisticStatus = await adapterB.getStatus();
    assert.equal(optimisticStatus.currentFilename, "lapin/novo.gcode");

    // Residual complete without filename must NOT falsely complete job-novo!
    server.broadcastStatusUpdate({
      print_stats: { state: "complete" },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(completedB, []);

    // Real print + complete for novo.gcode finishes job-novo cleanly.
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/novo.gcode" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "complete" },
    });
    await waitFor(() => completedB.length === 1);
    assert.deepEqual(completedB, ["job-novo"]);

    // (c) attachActiveJob() on fresh adapter (lastObservedFilename === null) MUST NOT
    // blindly confirm printing or complete from filename-less deltas without evidence.
    server.setQueryStatus({
      print_stats: {
        state: "standby",
        filename: "",
        total_duration: 0,
        print_duration: 0,
        filament_used: 0,
        message: "",
      },
      display_status: { progress: 0 },
      extruder: { temperature: 28, target: 0 },
      heater_bed: { temperature: 26, target: 0 },
    });
    const completedC: string[] = [];
    const adapterC = new MoonrakerAdapter(
      "k1-t05-attach",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {
        onJobCompleted: (_pid, jobId) => completedC.push(jobId),
      },
      { autoConnect: true, reconnectDelaysMs: [40, 80] },
    );
    disposables.push(() => adapterC.dispose());

    await waitFor(() => server.getState().activeWsCount >= 1);
    adapterC.attachActiveJob("reattached-no-fn", "part.gcode");

    // Filename-less printing delta must NOT confirm hubJobConfirmedPrinting
    server.broadcastStatusUpdate({ print_stats: { state: "printing" } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      (
        adapterC as unknown as {
          printOwnership: { hubJobConfirmedPrinting: boolean };
        }
      ).printOwnership.hubJobConfirmedPrinting,
      false,
    );

    // Filename-less complete delta must NOT falsely complete reattached job
    server.broadcastStatusUpdate({ print_stats: { state: "complete" } });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(completedC, []);

    // Once matching filename arrives, printing confirmation and completion succeed.
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/part.gcode" },
    });
    await waitFor(
      () =>
        (
          adapterC as unknown as {
            printOwnership: { hubJobConfirmedPrinting: boolean };
          }
        ).printOwnership.hubJobConfirmedPrinting === true,
    );
    server.broadcastStatusUpdate({ print_stats: { state: "complete" } });
    await waitFor(() => completedC.length === 1);
    assert.deepEqual(completedC, ["reattached-no-fn"]);
  });

  it("R02: preserves lastObservedFilename across cancel() so filename-less LCD reprint during next startPrint aborts upload and fires onExternalPrintDetected", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const gcode = createTempGcodeFile(4 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));

    const externalEvents: string[] = [];
    const completedJobs: string[] = [];
    const adapter = new MoonrakerAdapter(
      "k1-r02-cancel-reprint",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {
        onExternalPrintDetected: (_pid, fn) => externalEvents.push(fn),
        onJobCompleted: (_pid, jobId) => completedJobs.push(jobId),
      },
      { reconnectDelaysMs: [40, 80] },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => server.getState().subscribeMessages.length >= 1);

    // 1. Hub starts jobA (lapin/a.gcode) and Klipper confirms printing
    await adapter.startPrint({
      jobId: "job-a",
      filename: "a.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/a.gcode" },
    });
    await waitFor(
      () =>
        (adapter as unknown as { lastObservedFilename: string | null })
          .lastObservedFilename === "lapin/a.gcode",
    );

    // 2. Hub cancels jobA — Klipper preserves print_stats.filename = "lapin/a.gcode"
    await adapter.cancel();
    assert.equal(
      (adapter as unknown as { lastObservedFilename: string | null })
        .lastObservedFilename,
      "lapin/a.gcode",
      "cancel() MUST NOT clear lastObservedFilename because Klipper retains print_stats.filename",
    );
    // What a K1 answers after the cancel, asked before the next upload.
    server.setQueryStatus({ print_stats: { state: "cancelled", filename: "lapin/a.gcode" } });

    // 3. Hub starts uploading jobB (lapin/b.gcode); during upload, user hits Reprint on LCD
    // so Klipper emits { print_stats: { state: "printing" } } WITHOUT `filename`.
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    server.setUploadHook(async () => {
      server.broadcastStatusUpdate({
        print_stats: { state: "printing" },
      });
      await Promise.race([
        uploadGate,
        new Promise<void>((r) => setTimeout(r, 250)),
      ]);
    });

    try {
      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: "job-b",
            filename: "b.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 409 &&
          err.code === "BED_NOT_CONFIRMED",
      );
    } finally {
      releaseUpload();
      server.setUploadHook(null);
    }

    assert.deepEqual(externalEvents, ["lapin/a.gcode"]);
    assert.deepEqual(completedJobs, []);

    // Even if the LCD reprint finishes without sending filename, jobB MUST NOT be marked completed
    server.broadcastStatusUpdate({ print_stats: { state: "complete" } });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(completedJobs, []);
  });

  it("R03: pins Moonraker WebSocket to the single validated DNS IP without re-resolving and preserves Host and TLS servername", async () => {
    const app: FastifyInstance = Fastify({ logger: false });
    await app.register(fastifyWebsocket);

    const receivedHostHeaders: string[] = [];
    const receivedOneshotHosts: string[] = [];
    const receivedTokens: string[] = [];
    let subscribed = false;

    app.get("/access/oneshot_token", async (req) => {
      receivedOneshotHosts.push(String(req.headers.host ?? ""));
      return { result: "pinned-oneshot-token-xyz" };
    });

    app.get("/websocket", { websocket: true }, (socket, req) => {
      receivedHostHeaders.push(String(req.headers.host ?? ""));
      const urlObj = new URL(req.url, "http://127.0.0.1");
      receivedTokens.push(urlObj.searchParams.get("token") ?? "");
      socket.on("message", (raw: unknown) => {
        const parsed = JSON.parse(
          Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? ""),
        ) as Record<string, unknown>;
        if (parsed["method"] === "printer.objects.subscribe") {
          subscribed = true;
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed["id"],
              result: {
                eventtime: 100,
                status: {
                  print_stats: { state: "standby", filename: "" },
                  display_status: { progress: 0 },
                  extruder: { temperature: 25, target: 0 },
                  heater_bed: { temperature: 24, target: 0 },
                },
              },
            }),
          );
        }
      });
    });

    const addr = await app.listen({ host: "127.0.0.1", port: 0 });
    disposables.push(() => app.close());
    const port = new URL(addr).port;

    // Stub DNS returning approved 127.0.0.1 on 1st call and blocked/rebound IP on 2nd call.
    // Hostname `.invalid` (RFC 2606) can NEVER resolve via real OS DNS, proving zero 2nd lookup.
    let dnsCalls = 0;
    const rebindingDns = async () => {
      dnsCalls += 1;
      if (dnsCalls === 1) {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      return [{ address: "169.254.169.254", family: 4 }];
    };

    const adapter = new MoonrakerAdapter(
      "k1-r03-dns-pin",
      {
        type: "moonraker",
        baseUrl: `http://k1max-rebind.invalid:${port}`,
        apiKey: "r03-api-secret",
        minFreeStorageMb: 500,
      },
      {},
      {
        dnsLookup: rebindingDns,
        reconnectDelaysMs: [10_000],
      },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => subscribed, 3000);
    assert.equal(
      dnsCalls,
      1,
      "connectWebSocket (including oneshot_token + WS Upgrade) MUST resolve DNS strictly once",
    );
    assert.deepEqual(receivedOneshotHosts, [`k1max-rebind.invalid:${port}`]);
    assert.deepEqual(receivedHostHeaders, [`k1max-rebind.invalid:${port}`]);
    assert.deepEqual(receivedTokens, ["pinned-oneshot-token-xyz"]);

    // Verify wss:// preserves original hostname as TLS SNI `servername` over pinned 127.0.0.1
    let observedSni: string | null = null;
    const tlsServer = tls.createServer(
      {
        SNICallback: (servername, cb) => {
          observedSni = servername;
          // Abort handshake immediately after capturing SNI — no cert needed
          cb(new Error("SNI captured"));
        },
      },
      () => {},
    );
    await new Promise<void>((resolve) =>
      tlsServer.listen(0, "127.0.0.1", () => resolve()),
    );
    disposables.push(
      () => new Promise<void>((resolve) => tlsServer.close(() => resolve())),
    );
    const tlsAddr = tlsServer.address();
    assert.ok(tlsAddr && typeof tlsAddr !== "string");

    const wssUrl = `wss://k1max-tls.invalid:${tlsAddr.port}/websocket`;
    const wsSocket = createPinnedMoonrakerWebSocket(
      wssUrl,
      {
        url: new URL(`https://k1max-tls.invalid:${tlsAddr.port}`),
        resolvedAddress: "127.0.0.1",
        family: 4,
        resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
      },
      { handshakeTimeoutMs: 2000, maxPayloadBytes: 64 * 1024 },
    );
    const closedPromise = new Promise<void>((resolve) => {
      wsSocket.addEventListener("error", () => {});
      wsSocket.addEventListener("close", () => resolve());
    });
    await waitFor(() => observedSni !== null, 2000);
    assert.equal(observedSni, "k1max-tls.invalid");
    await closedPromise;
  });

  it("R05: compares Moonraker lapin/ filenames case-sensitively and rejects sibling uppercase/lowercase files", async () => {
    assert.equal(
      matchesMoonrakerLapinFilename("lapin/PART.gcode", "part.gcode"),
      false,
    );
    assert.equal(
      matchesMoonrakerLapinFilename("lapin/part.gcode", "PART.gcode"),
      false,
    );
    assert.equal(
      matchesMoonrakerLapinFilename("lapin/PART.gcode", "PART.gcode"),
      true,
    );
    assert.equal(
      matchesMoonrakerLapinFilename("/lapin\\PART.gcode", "PART.gcode"),
      true,
    );

    // End-to-end adapter check: job attached for `part.gcode` MUST NOT complete on `lapin/PART.gcode`
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const completedJobs: string[] = [];
    const adapter = new MoonrakerAdapter(
      "k1-r05-case",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {
        onJobCompleted: (_pid, jobId) => completedJobs.push(jobId),
      },
      { reconnectDelaysMs: [40, 80] },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => server.getState().activeWsCount >= 1);
    adapter.attachActiveJob("job-lowercase", "part.gcode");

    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/PART.gcode" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/PART.gcode" },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(
      completedJobs,
      [],
      "Sibling file differing only in case MUST NOT complete the Hub job",
    );

    // Matching exact case completes cleanly
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/part.gcode" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/part.gcode" },
    });
    await waitFor(() => completedJobs.length === 1);
    assert.deepEqual(completedJobs, ["job-lowercase"]);
  });

  it("R05 (Lote A5): ignores foreign-case terminal events (complete/cancelled/error for lapin/PART.gcode) even AFTER lapin/part.gcode is confirmed printing", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const completedJobs: string[] = [];
    const canceledJobs: string[] = [];
    const failedJobs: string[] = [];
    let sawPrinting = false;
    const adapter = new MoonrakerAdapter(
      "k1-r05-post-confirm",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {
        onStatusChange: (s) => {
          if (s.state === "printing") sawPrinting = true;
        },
        onJobCompleted: (_pid, jobId) => completedJobs.push(jobId),
        onJobCanceled: (_pid, jobId) => canceledJobs.push(jobId),
        onJobFailed: (_pid, jobId) => failedJobs.push(jobId),
      },
      { reconnectDelaysMs: [40, 80] },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => server.getState().activeWsCount >= 1);
    adapter.attachActiveJob("job-lowercase-confirmed", "part.gcode");

    // 1. Confirm printing of exact case `lapin/part.gcode` (hubJobConfirmedPrinting = true)
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/part.gcode" },
    });
    await waitFor(() => sawPrinting);

    // 2. Foreign-case terminal events for `lapin/PART.gcode` (both single-frame and
    //    multi-frame delta where filename changes first and terminal state follows without filename)
    //    MUST NOT terminate `part.gcode`!
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/PART.gcode" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "cancelled", filename: "lapin/PART.gcode" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "error", filename: "lapin/PART.gcode", message: "Foreign error" },
    });
    // Multi-frame delta: foreign filename in frame 1, then filename-omitted terminal state in frame 2
    server.broadcastStatusUpdate({
      print_stats: { filename: "lapin/PART.gcode" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "complete" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "cancelled" },
    });
    server.broadcastStatusUpdate({
      print_stats: { state: "error", message: "Foreign delta error" },
    });
    await new Promise((r) => setTimeout(r, 50));

    assert.deepEqual(
      completedJobs,
      [],
      "Foreign complete for lapin/PART.gcode MUST NOT complete confirmed job lapin/part.gcode",
    );
    assert.deepEqual(
      canceledJobs,
      [],
      "Foreign cancelled for lapin/PART.gcode MUST NOT cancel confirmed job lapin/part.gcode",
    );
    assert.deepEqual(
      failedJobs,
      [],
      "Foreign error for lapin/PART.gcode MUST NOT fail confirmed job lapin/part.gcode",
    );

    // 3. Only matching exact case `lapin/part.gcode` completes the job
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: "lapin/part.gcode" },
    });
    await waitFor(() => completedJobs.length === 1);
    assert.deepEqual(completedJobs, ["job-lowercase-confirmed"]);

    // 4. After confirmation, an empty filename (`""` -> null) on cancelled MUST still finalize the job
    //    (e.g. firmware macros clearing filename during cancel) instead of leaving it stuck in printing.
    sawPrinting = false;
    adapter.attachActiveJob("job-empty-cancel", "part2.gcode");
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: "lapin/part2.gcode" },
    });
    await waitFor(() => sawPrinting);
    server.broadcastStatusUpdate({
      print_stats: { state: "cancelled", filename: "" },
    });
    await waitFor(() => canceledJobs.length === 1);
    assert.deepEqual(canceledJobs, ["job-empty-cancel"]);

    // 5. Long filenames up to MAX_FILENAME_LEN (180 chars) + `lapin/` prefix MUST NOT be truncated
    //    into a false foreign-filename mismatch during completion.
    const longBase = `${"a".repeat(174)}.gcode`;
    const longLapinPath = `lapin/${longBase}`;
    sawPrinting = false;
    adapter.attachActiveJob("job-long-name", longBase);
    server.broadcastStatusUpdate({
      print_stats: { state: "printing", filename: longLapinPath },
    });
    await waitFor(() => sawPrinting);
    server.broadcastStatusUpdate({
      print_stats: { state: "complete", filename: longLapinPath },
    });
    await waitFor(() => completedJobs.length === 2);
    assert.deepEqual(completedJobs, ["job-lowercase-confirmed", "job-long-name"]);
  });

  it("A03: distinguishes per-sensor thermal availability on partial updates and refreshes steady temps via WS objects query", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const wsSentMethods: string[] = [];
    let queryCount = 0;
    let queryIncludesBed = false;

    const adapter = new MoonrakerAdapter(
      "k1-a03-partial",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: true,
        wsKeepaliveIntervalMs: 80,
        wsInactivityTimeoutMs: 2_000,
        reconnectDelaysMs: [5_000],
        createWebSocket: () => {
          const fakeWs: MoonrakerWebSocketLike = {
            readyState: 1,
            send(data: string) {
              const parsed = JSON.parse(data) as {
                id?: number;
                method?: string;
              };
              if (parsed.method) {
                wsSentMethods.push(parsed.method);
              }
              if (parsed.method === "printer.objects.subscribe") {
                queueMicrotask(() => {
                  // Subscribe response with ONLY nozzle temperature (no heater_bed!)
                  for (const fn of listeners.get("message") ?? []) {
                    fn({
                      data: JSON.stringify({
                        jsonrpc: "2.0",
                        id: parsed.id,
                        result: {
                          status: {
                            print_stats: { state: "standby", filename: "" },
                            extruder: { temperature: 27, target: 0 },
                          },
                        },
                      }),
                    });
                  }
                });
              } else if (parsed.method === "printer.objects.query") {
                queryCount += 1;
                queueMicrotask(() => {
                  const statusPayload: Record<string, unknown> = {
                    extruder: { temperature: 27, target: 0 },
                  };
                  if (queryIncludesBed) {
                    statusPayload["heater_bed"] = { temperature: 25, target: 0 };
                  }
                  for (const fn of listeners.get("message") ?? []) {
                    fn({
                      data: JSON.stringify({
                        jsonrpc: "2.0",
                        id: parsed.id,
                        result: { status: statusPayload },
                      }),
                    });
                  }
                });
              } else if (parsed.method === "server.info") {
                queueMicrotask(() => {
                  for (const fn of listeners.get("message") ?? []) {
                    fn({
                      data: JSON.stringify({
                        jsonrpc: "2.0",
                        id: parsed.id,
                        result: { klippy_state: "ready" },
                      }),
                    });
                  }
                });
              }
            },
            close() {},
            addEventListener(type, listener) {
              const list = listeners.get(type) ?? [];
              list.push(listener);
              listeners.set(type, list);
              if (type === "open") {
                queueMicrotask(() => listener({}));
              }
            },
            removeEventListener() {},
          };
          return fakeWs;
        },
      },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => wsSentMethods.includes("printer.objects.subscribe"), 1500);
    await new Promise((r) => setTimeout(r, 30));

    const partial = (await adapter.getStatus()) as unknown as Record<string, unknown>;
    assert.equal(partial["state"], "idle");
    assert.equal(
      (partial["temperatures"] as { nozzleCurrent: number }).nozzleCurrent,
      27,
    );
    assert.equal(
      partial["temperaturesAvailable"],
      false,
      "Partial update with nozzle only MUST NOT mark temperaturesAvailable=true",
    );
    assert.equal(partial["nozzleTempAvailable"], true);
    assert.equal(partial["bedTempAvailable"], false);
    assert.equal(typeof partial["nozzleTempUpdatedAt"], "string");
    assert.equal(partial["bedTempUpdatedAt"], null);

    // Wait for WS keepalive/refresh to query steady sensors without deltas
    const firstNozzleTs = partial["nozzleTempUpdatedAt"] as string;
    queryIncludesBed = true;
    await waitFor(() => queryCount >= 1, 1500);
    await new Promise((r) => setTimeout(r, 30));

    const refreshed = (await adapter.getStatus()) as unknown as Record<string, unknown>;
    assert.equal(refreshed["nozzleTempAvailable"], true);
    assert.equal(refreshed["bedTempAvailable"], true);
    assert.equal(refreshed["temperaturesAvailable"], true);
    assert.equal(typeof refreshed["bedTempUpdatedAt"], "string");
    assert.notEqual(
      refreshed["nozzleTempUpdatedAt"],
      firstNozzleTs,
      "Steady-temperature WS query must refresh nozzle timestamp without waiting for thermal delta",
    );
  });

  it("M02: rejects ambiguous 503 and unconfirmed 2xx upload responses conservatively and requires positive start confirmation", async () => {
    type RawUploadSpec =
      | { kind: "json"; status: number; body: unknown }
      | { kind: "raw"; status: number; text: string; contentType?: string }
      | { kind: "empty"; status: number };

    let nextSpec: RawUploadSpec = {
      kind: "json",
      status: 503,
      body: { error: { message: "Service Unavailable" } },
    };
    let onUploadBeforeReply: ((filename: string) => Promise<void> | void) | null =
      null;

    const rawServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/server/files/directory") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              disk_usage: {
                total: 8 * 1024 * 1024 * 1024,
                used: 1 * 1024 * 1024 * 1024,
                free: 7 * 1024 * 1024 * 1024,
              },
            },
          }),
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/printer/objects/query") {
        // Asked before each upload. The WebSocket of this case already reported the same state.
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { status: { print_stats: { state: "standby" } } } }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/server/files/upload") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const bodyStr = Buffer.concat(chunks).toString("latin1");
          const fnMatch = /filename="([^"]+)"/.exec(bodyStr);
          const uploadedName = fnMatch?.[1] ?? "cube.gcode";
          void (async () => {
            if (onUploadBeforeReply) {
              await onUploadBeforeReply(uploadedName);
            }
            const spec = nextSpec;
            if (spec.kind === "empty") {
              res.writeHead(spec.status);
              res.end();
              return;
            }
            if (spec.kind === "raw") {
              res.writeHead(spec.status, {
                "content-type": spec.contentType ?? "text/plain",
              });
              res.end(spec.text);
              return;
            }
            res.writeHead(spec.status, { "content-type": "application/json" });
            res.end(JSON.stringify(spec.body));
          })();
        });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
    });

    await new Promise<void>((resolve) =>
      rawServer.listen(0, "127.0.0.1", () => resolve()),
    );
    disposables.push(
      () =>
        new Promise<void>((resolve) => {
          rawServer.closeAllConnections?.();
          rawServer.close(() => resolve());
        }),
    );
    const addr = rawServer.address();
    assert.ok(addr && typeof addr !== "string");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const gcode = createTempGcodeFile(8 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));

    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const emitWsMsg = (payload: unknown) => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ data: JSON.stringify(payload) });
      }
    };
    const failedJobs: Array<{ jobId: string; reason: string }> = [];

    const adapter = new MoonrakerAdapter(
      "k1-m02-ambiguous",
      { type: "moonraker", baseUrl, minFreeStorageMb: 500 },
      {
        onJobFailed: (_pid, jobId, reason) =>
          failedJobs.push({ jobId, reason }),
      },
      {
        autoConnect: true,
        wsKeepaliveIntervalMs: 5_000,
        wsInactivityTimeoutMs: 15_000,
        reconnectDelaysMs: [5_000],
        createWebSocket: () => ({
          readyState: 1,
          send(data: string) {
            const parsed = JSON.parse(data) as { id?: number; method?: string };
            if (parsed.method === "printer.objects.subscribe") {
              queueMicrotask(() => {
                emitWsMsg({
                  jsonrpc: "2.0",
                  id: parsed.id,
                  result: {
                    status: {
                      print_stats: { state: "standby", filename: "" },
                      display_status: { progress: 0 },
                      extruder: { temperature: 27, target: 0 },
                      heater_bed: { temperature: 25, target: 0 },
                    },
                  },
                });
              });
            }
          },
          close() {},
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? [];
            list.push(listener);
            listeners.set(type, list);
            if (type === "open") {
              queueMicrotask(() => listener({}));
            }
          },
          removeEventListener() {},
        }),
      },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(
      () =>
        (adapter as unknown as { wsSubscribed: boolean }).wsSubscribed === true,
    );

    // 1. Ambiguous / generic / inconclusive 503 responses MUST throw ADAPTER_ERROR
    //    with reason MOONRAKER_UPLOAD_503_AMBIGUOUS (never PRINTER_OFFLINE, never preStartConfirmedNotStarted)
    const ambiguous503Cases: Array<{ label: string; spec: RawUploadSpec }> = [
      {
        label: '503 JSON "Service Unavailable"',
        spec: {
          kind: "json",
          status: 503,
          body: { error: { message: "Service Unavailable" } },
        },
      },
      {
        label: '503 JSON "upstream disconnect before response"',
        spec: {
          kind: "json",
          status: 503,
          body: { error: { message: "upstream disconnect before response" } },
        },
      },
      {
        label: "503 empty body",
        spec: { kind: "empty", status: 503 },
      },
      {
        label: "503 non-JSON HTML body",
        spec: {
          kind: "raw",
          status: 503,
          text: "<html><body>503 Service Unavailable</body></html>",
          contentType: "text/html",
        },
      },
      {
        label: "503 null JSON body",
        spec: { kind: "json", status: 503, body: null },
      },
      {
        label: '503 JSON "Klippy disconnected"',
        spec: {
          kind: "json",
          status: 503,
          body: { error: { message: "Klippy disconnected" } },
        },
      },
    ];

    for (const tc of ambiguous503Cases) {
      nextSpec = tc.spec;
      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: `job-${tc.label}`,
            filename: "cube.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
          }),
        (err: unknown) => {
          assert.ok(err instanceof AppError, `${tc.label}: expected AppError`);
          assert.equal(err.code, "ADAPTER_ERROR", `${tc.label}: must be ADAPTER_ERROR`);
          assert.equal(err.statusCode, 502, `${tc.label}: must be 502`);
          assert.equal(
            err.details?.["reason"],
            "MOONRAKER_UPLOAD_503_AMBIGUOUS",
            `${tc.label}: wrong reason`,
          );
          assert.notEqual(
            err.details?.["preStartConfirmedNotStarted"],
            true,
            `${tc.label}: must NOT set preStartConfirmedNotStarted`,
          );
          return true;
        },
      );
      assert.equal((await adapter.getStatus()).state, "idle");
    }

    // 2. Timeout 503 -> ADAPTER_ERROR 504 "Moonraker upload timed out upstream"
    nextSpec = {
      kind: "json",
      status: 503,
      body: { error: { message: "Klippy request timed out" } },
    };
    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-503-timeout",
          filename: "cube.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.statusCode === 504 &&
        err.details?.["reason"] === "Moonraker upload timed out upstream" &&
        err.details?.["preStartConfirmedNotStarted"] !== true,
    );

    // 3. Strict Moonraker JSON 503 explicitly reporting Klippy not connected / not ready / unavailable
    //    before start (without live printing telemetry) -> PRINTER_OFFLINE 503 (deterministic pre-start)
    for (const msg of [
      "Klippy Host not connected",
      "Klippy not ready",
      "Klippy unavailable",
    ]) {
      nextSpec = { kind: "json", status: 503, body: { error: { message: msg } } };
      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: `job-det-503-${msg}`,
            filename: "cube.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.code === "PRINTER_OFFLINE" &&
          err.statusCode === 503,
      );
    }

    // 4. HTTP 201 with print_queued: true EVEN WITHOUT print_started -> conservative MOONRAKER_PRINT_QUEUED
    for (const queuedBody of [
      { print_queued: true },
      { result: { print_queued: true } },
      { result: { print_started: true, print_queued: true } },
    ]) {
      nextSpec = { kind: "json", status: 201, body: queuedBody };
      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: "job-201-queued",
            filename: "cube.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.code === "ADAPTER_ERROR" &&
          err.statusCode === 502 &&
          err.details?.["reason"] === "MOONRAKER_PRINT_QUEUED" &&
          err.details?.["moonrakerPrintQueued"] === true &&
          err.details?.["preStartConfirmedNotStarted"] !== true,
      );
      assert.equal((await adapter.getStatus()).state, "idle");
    }

    // 5. Unconfirmed HTTP 2xx without print_started: true and without matching WS telemetry
    //    MUST fail conservatively with MOONRAKER_START_UNCONFIRMED and NEVER register heating/printing
    const unconfirmed2xxCases: Array<{ label: string; spec: RawUploadSpec }> = [
      { label: "201 empty object {}", spec: { kind: "json", status: 201, body: {} } },
      {
        label: "201 item only without print_started",
        spec: {
          kind: "json",
          status: 201,
          body: { result: { item: { path: "lapin/cube.gcode" } } },
        },
      },
      { label: "204 no body", spec: { kind: "empty", status: 204 } },
    ];

    for (const tc of unconfirmed2xxCases) {
      nextSpec = tc.spec;
      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: `job-${tc.label}`,
            filename: "cube.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
          }),
        (err: unknown) => {
          assert.ok(err instanceof AppError, `${tc.label}: expected AppError`);
          assert.equal(err.code, "ADAPTER_ERROR");
          assert.equal(err.statusCode, 502);
          assert.equal(
            err.details?.["reason"],
            "MOONRAKER_START_UNCONFIRMED",
            `${tc.label}: expected MOONRAKER_START_UNCONFIRMED`,
          );
          assert.notEqual(err.details?.["preStartConfirmedNotStarted"], true);
          return true;
        },
      );
      assert.equal(
        (await adapter.getStatus()).state,
        "idle",
        `${tc.label}: adapter must NEVER transition to heating/printing`,
      );
    }

    // 6. 201 print_started:false + print_queued:false WITH live printing telemetry observed
    //    MUST stay conservative (NEVER preStartConfirmedNotStarted)
    nextSpec = {
      kind: "json",
      status: 201,
      body: { result: { print_started: false, print_queued: false } },
    };
    onUploadBeforeReply = (uploadedName) => {
      emitWsMsg({
        jsonrpc: "2.0",
        method: "notify_status_update",
        params: [
          {
            print_stats: {
              state: "printing",
              filename: `lapin/${uploadedName}`,
            },
          },
          101,
        ],
      });
    };
    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-contradictory-false",
          filename: "contradictory.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.details?.["reason"] === "MOONRAKER_START_UNCONFIRMED" &&
        err.details?.["preStartConfirmedNotStarted"] !== true,
    );
    onUploadBeforeReply = null;
    emitWsMsg({
      jsonrpc: "2.0",
      method: "notify_status_update",
      params: [{ print_stats: { state: "standby", filename: "" } }, 102],
    });

    // 7. Positive confirmation via matching WS telemetry (`printing` for exact `lapin/<filename>`)
    //    succeeds cleanly even when HTTP 201 omits `print_started`!
    nextSpec = { kind: "json", status: 201, body: {} };
    onUploadBeforeReply = (uploadedName) => {
      emitWsMsg({
        jsonrpc: "2.0",
        method: "notify_status_update",
        params: [
          {
            print_stats: {
              state: "printing",
              filename: `lapin/${uploadedName}`,
            },
          },
          103,
        ],
      });
    };
    await adapter.startPrint({
      jobId: "job-ws-positive",
      filename: "ws-confirmed.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    onUploadBeforeReply = null;
    assert.equal((await adapter.getStatus()).state, "printing");

    // Return to standby
    emitWsMsg({
      jsonrpc: "2.0",
      method: "notify_status_update",
      params: [
        { print_stats: { state: "complete", filename: "lapin/ws-confirmed.gcode" } },
        104,
      ],
    });
    assert.equal((await adapter.getStatus()).state, "idle");

    // 8. Positive confirmation via explicit terminal telemetry for exact `lapin/<filename>` during upload
    nextSpec = { kind: "json", status: 201, body: {} };
    onUploadBeforeReply = (uploadedName) => {
      emitWsMsg({
        jsonrpc: "2.0",
        method: "notify_status_update",
        params: [
          {
            print_stats: {
              state: "error",
              filename: `lapin/${uploadedName}`,
              message: "Extruder min temp",
            },
          },
          105,
        ],
      });
    };
    await adapter.startPrint({
      jobId: "job-ws-terminal-positive",
      filename: "ws-term.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    onUploadBeforeReply = null;
    assert.equal(failedJobs.some((f) => f.jobId === "job-ws-terminal-positive"), true);

    // Return to standby
    emitWsMsg({
      jsonrpc: "2.0",
      method: "notify_status_update",
      params: [{ print_stats: { state: "standby", filename: "" } }, 106],
    });

    // 8b. Deterministic 503 "Klippy Host not connected" WITH live printing telemetry observed
    //     during upload MUST stay conservative (MOONRAKER_UPLOAD_503_AMBIGUOUS, never PRINTER_OFFLINE)
    nextSpec = {
      kind: "json",
      status: 503,
      body: { error: { message: "Klippy Host not connected" } },
    };
    onUploadBeforeReply = (uploadedName) => {
      emitWsMsg({
        jsonrpc: "2.0",
        method: "notify_status_update",
        params: [
          {
            print_stats: {
              state: "printing",
              filename: `lapin/${uploadedName}`,
            },
          },
          107,
        ],
      });
    };
    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-503-after-live-printing",
          filename: "live503.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.statusCode === 502 &&
        err.details?.["reason"] === "MOONRAKER_UPLOAD_503_AMBIGUOUS" &&
        err.details?.["preStartConfirmedNotStarted"] !== true,
    );
    onUploadBeforeReply = null;
    emitWsMsg({
      jsonrpc: "2.0",
      method: "notify_status_update",
      params: [{ print_stats: { state: "standby", filename: "" } }, 108],
    });

    // 8c. notify_klippy_shutdown during upload (without matching filename telemetry) MUST NOT
    //     act as positive confirmation for an unconfirmed 201 {} response
    nextSpec = { kind: "json", status: 201, body: {} };
    onUploadBeforeReply = () => {
      emitWsMsg({ jsonrpc: "2.0", method: "notify_klippy_shutdown" });
    };
    await assert.rejects(
      () =>
        adapter.startPrint({
          jobId: "job-201-klippy-shutdown",
          filename: "shutdown201.gcode",
          filePath: gcode.filePath,
          sha256: gcode.sha256,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "ADAPTER_ERROR" &&
        err.statusCode === 502 &&
        err.details?.["reason"] === "MOONRAKER_START_UNCONFIRMED",
    );
    onUploadBeforeReply = null;
    // Recover from klippyShutdown via notify_klippy_ready -> re-subscribe
    emitWsMsg({ jsonrpc: "2.0", method: "notify_klippy_ready" });
    await waitFor(
      () =>
        (adapter as unknown as { wsSubscribed: boolean }).wsSubscribed === true,
      1500,
    );

    // 9. Positive confirmation via HTTP 201 `{ result: { print_started: true } }` succeeds cleanly
    nextSpec = {
      kind: "json",
      status: 201,
      body: { result: { item: { path: "lapin/http-ok.gcode" }, print_started: true } },
    };
    await adapter.startPrint({
      jobId: "job-http-positive",
      filename: "http-ok.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
    });
    assert.equal((await adapter.getStatus()).state, "heating");
  });

  it("A03: times out lost printer.objects.query responses, ignores late stale IDs, avoids concurrent queries, and cleans up on disconnect/dispose", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());

    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const emitMsg = (payload: unknown) => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ data: JSON.stringify(payload) });
      }
    };

    const queryIds: number[] = [];
    let serverInfoCount = 0;
    let inFlightQueries = 0;
    let maxConcurrentQueries = 0;
    let answerMode: "drop" | "respond" | "hold" = "drop";

    const adapter = new MoonrakerAdapter(
      "k1-a03-timeout",
      {
        type: "moonraker",
        baseUrl: server.baseUrl,
        minFreeStorageMb: 500,
      },
      {},
      {
        autoConnect: true,
        wsKeepaliveIntervalMs: 80,
        wsInactivityTimeoutMs: 3_000,
        wsTempRefreshIntervalMs: 120,
        wsTempRefreshTimeoutMs: 50,
        reconnectDelaysMs: [5_000],
        createWebSocket: () => ({
          readyState: 1,
          send(data: string) {
            const parsed = JSON.parse(data) as { id?: number; method?: string };
            if (parsed.method === "printer.objects.subscribe") {
              queueMicrotask(() => {
                emitMsg({
                  jsonrpc: "2.0",
                  id: parsed.id,
                  result: {
                    status: {
                      print_stats: { state: "standby", filename: "" },
                      extruder: { temperature: 27, target: 0 },
                      heater_bed: { temperature: 25, target: 0 },
                    },
                  },
                });
              });
            } else if (parsed.method === "server.info") {
              serverInfoCount += 1;
              queueMicrotask(() => {
                emitMsg({
                  jsonrpc: "2.0",
                  id: parsed.id,
                  result: { klippy_state: "ready" },
                });
              });
            } else if (parsed.method === "printer.objects.query") {
              const rpcId = parsed.id ?? -1;
              queryIds.push(rpcId);
              inFlightQueries += 1;
              maxConcurrentQueries = Math.max(maxConcurrentQueries, inFlightQueries);
              if (answerMode === "respond") {
                queueMicrotask(() => {
                  inFlightQueries = Math.max(0, inFlightQueries - 1);
                  emitMsg({
                    jsonrpc: "2.0",
                    id: rpcId,
                    result: {
                      status: {
                        extruder: { temperature: 28.5, target: 0 },
                        heater_bed: { temperature: 26.0, target: 0 },
                      },
                    },
                  });
                });
              }
            }
          },
          close() {},
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? [];
            list.push(listener);
            listeners.set(type, list);
            if (type === "open") {
              queueMicrotask(() => listener({}));
            }
          },
          removeEventListener() {},
        }),
      },
    );
    disposables.push(() => adapter.dispose());

    await waitFor(() => queryIds.length >= 1, 1500);
    const lostId = queryIds[0]!;
    const beforeTimeout = await adapter.getStatus();
    const initialNozzleTs = beforeTimeout.nozzleTempUpdatedAt;
    const initialBedTs = beforeTimeout.bedTempUpdatedAt;
    assert.equal(beforeTimeout.temperatures.nozzleCurrent, 27);

    // Wait for lost query #1 to time out while WS stays healthy (`server.info` continues)
    await waitFor(
      () =>
        (adapter as unknown as { pendingTempRefreshId: number | null })
          .pendingTempRefreshId === null,
      1000,
    );
    // Once timed out, decrement our test tracker for the abandoned first request
    inFlightQueries = 0;

    // Late response for the expired query ID MUST be ignored (no stale temp or timestamp bump)
    emitMsg({
      jsonrpc: "2.0",
      id: lostId,
      result: {
        status: {
          extruder: { temperature: 99.9, target: 0 },
          heater_bed: { temperature: 88.8, target: 0 },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const afterLate = await adapter.getStatus();
    assert.equal(
      afterLate.temperatures.nozzleCurrent,
      27,
      "Late response for expired query ID must be ignored",
    );
    assert.equal(afterLate.nozzleTempUpdatedAt, initialNozzleTs);
    assert.equal(afterLate.bedTempUpdatedAt, initialBedTs);

    // Subsequent thermal query MUST be sent and advance timestamps cleanly
    answerMode = "respond";
    await waitFor(() => queryIds.length >= 2, 1500);
    await new Promise((r) => setTimeout(r, 40));

    const refreshed = await adapter.getStatus();
    assert.equal(refreshed.state, "idle");
    assert.equal(refreshed.temperatures.nozzleCurrent, 28.5);
    assert.equal(refreshed.temperatures.bedCurrent, 26.0);
    assert.notEqual(refreshed.nozzleTempUpdatedAt, initialNozzleTs);
    assert.notEqual(refreshed.bedTempUpdatedAt, initialBedTs);
    assert.equal(
      maxConcurrentQueries,
      1,
      "Must never dispatch concurrent thermal queries while one is in flight",
    );
    assert.ok(serverInfoCount >= 1, "WS keepalive server.info must continue");

    // Cleanup check: in-flight thermal query cleared on notify_klippy_disconnected & dispose
    answerMode = "hold";
    const countBeforeHold = queryIds.length;
    await waitFor(() => queryIds.length > countBeforeHold, 1500);
    assert.notEqual(
      (adapter as unknown as { pendingTempRefreshId: number | null })
        .pendingTempRefreshId,
      null,
    );
    emitMsg({ jsonrpc: "2.0", method: "notify_klippy_disconnected" });
    assert.equal(
      (adapter as unknown as { pendingTempRefreshId: number | null })
        .pendingTempRefreshId,
      null,
      "notify_klippy_disconnected must clear pendingTempRefreshId",
    );
    assert.equal(
      (adapter as unknown as { wsTempRefreshTimer: unknown }).wsTempRefreshTimer,
      null,
      "notify_klippy_disconnected must clear wsTempRefreshTimer",
    );

    await adapter.dispose();
    assert.equal(
      (adapter as unknown as { wsTempRefreshTimer: unknown }).wsTempRefreshTimer,
      null,
    );
  });

  it("A03: preserves historical thermal timestamps while offline and invalidates omitted sensors on WS reconnect and HTTP poll recovery", async () => {
    // Part 1: WS disconnect -> offline preserves timestamps -> reconnect omits bed / all temps
    let httpOffline = false;
    const wsHttpServer = http.createServer((req, res) => {
      if (httpOffline) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Offline" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      wsHttpServer.listen(0, "127.0.0.1", () => resolve()),
    );
    disposables.push(
      () =>
        new Promise<void>((resolve) => {
          wsHttpServer.closeAllConnections?.();
          wsHttpServer.close(() => resolve());
        }),
    );
    const wsHttpAddr = wsHttpServer.address();
    assert.ok(wsHttpAddr && typeof wsHttpAddr !== "string");

    let socketNum = 0;
    let activeListeners = new Map<string, Array<(e: unknown) => void>>();
    const emitActive = (type: string, payload: unknown) => {
      for (const fn of activeListeners.get(type) ?? []) {
        fn(payload);
      }
    };
    const emittedStatuses: PrinterStatus[] = [];

    const wsAdapter = new MoonrakerAdapter(
      "k1-a03-reconnect",
      {
        type: "moonraker",
        baseUrl: `http://127.0.0.1:${wsHttpAddr.port}`,
        minFreeStorageMb: 500,
      },
      {
        onStatusChange: (status) => emittedStatuses.push(status),
      },
      {
        autoConnect: true,
        wsKeepaliveIntervalMs: 5_000,
        wsInactivityTimeoutMs: 15_000,
        wsTempRefreshIntervalMs: 60_000,
        reconnectDelaysMs: [40, 40, 40],
        createWebSocket: () => {
          socketNum += 1;
          const myNum = socketNum;
          const myListeners = new Map<string, Array<(e: unknown) => void>>();
          activeListeners = myListeners;
          return {
            readyState: 1,
            send(data: string) {
              const parsed = JSON.parse(data) as { id?: number; method?: string };
              if (parsed.method === "printer.objects.subscribe") {
                queueMicrotask(() => {
                  let statusPayload: Record<string, unknown>;
                  if (myNum === 1) {
                    statusPayload = {
                      print_stats: { state: "standby", filename: "" },
                      extruder: { temperature: 27, target: 0 },
                      heater_bed: { temperature: 25, target: 0 },
                    };
                  } else if (myNum === 2) {
                    // Reconnect #1 omits heater_bed!
                    statusPayload = {
                      print_stats: { state: "standby", filename: "" },
                      extruder: { temperature: 29, target: 0 },
                    };
                  } else {
                    // Reconnect #2 omits ALL temperatures!
                    statusPayload = {
                      print_stats: { state: "standby", filename: "" },
                    };
                  }
                  for (const fn of myListeners.get("message") ?? []) {
                    fn({
                      data: JSON.stringify({
                        jsonrpc: "2.0",
                        id: parsed.id,
                        result: { status: statusPayload },
                      }),
                    });
                  }
                });
              }
            },
            close() {},
            addEventListener(type, listener) {
              const list = myListeners.get(type) ?? [];
              list.push(listener);
              myListeners.set(type, list);
              if (type === "open") {
                queueMicrotask(() => listener({}));
              }
            },
            removeEventListener() {},
          };
        },
      },
    );
    disposables.push(() => wsAdapter.dispose());

    await waitFor(
      () =>
        (wsAdapter as unknown as { wsSubscribed: boolean }).wsSubscribed === true,
    );
    const initial = await wsAdapter.getStatus();
    assert.equal(initial.nozzleTempAvailable, true);
    assert.equal(initial.bedTempAvailable, true);
    assert.equal(initial.temperaturesAvailable, true);
    assert.ok(initial.nozzleTempUpdatedAt);
    assert.ok(initial.bedTempUpdatedAt);

    // Simulate disconnect -> while offline, historical timestamps MUST be preserved
    httpOffline = true;
    emitActive("close", {});
    const emittedOffline = emittedStatuses[emittedStatuses.length - 1]!;
    assert.equal(emittedOffline.state, "offline");
    assert.equal(emittedOffline.nozzleTempAvailable, true);
    assert.equal(emittedOffline.bedTempAvailable, true);
    assert.equal(emittedOffline.nozzleTempUpdatedAt, initial.nozzleTempUpdatedAt);
    assert.equal(emittedOffline.bedTempUpdatedAt, initial.bedTempUpdatedAt);
    const offlineStatus = await wsAdapter.getStatus();
    assert.equal(offlineStatus.state, "offline");
    assert.equal(offlineStatus.nozzleTempAvailable, true);
    assert.equal(offlineStatus.bedTempAvailable, true);
    assert.equal(offlineStatus.nozzleTempUpdatedAt, initial.nozzleTempUpdatedAt);
    assert.equal(offlineStatus.bedTempUpdatedAt, initial.bedTempUpdatedAt);

    // Wait for automatic reconnect #2 (subscribe returns ONLY nozzle, omitting bed)
    await waitFor(
      () =>
        socketNum >= 2 &&
        (wsAdapter as unknown as { wsSubscribed: boolean }).wsSubscribed === true,
      2000,
    );
    const afterReconnectPartial = await wsAdapter.getStatus();
    assert.equal(afterReconnectPartial.state, "idle");
    assert.equal(afterReconnectPartial.nozzleTempAvailable, true);
    assert.equal(afterReconnectPartial.temperatures.nozzleCurrent, 29);
    assert.equal(
      afterReconnectPartial.bedTempAvailable,
      false,
      "Omitted bed sensor on reconnect must reset bedTempAvailable to false",
    );
    assert.equal(
      afterReconnectPartial.bedTempUpdatedAt,
      null,
      "Omitted bed sensor on reconnect must reset bedTempUpdatedAt to null",
    );
    assert.equal(afterReconnectPartial.temperaturesAvailable, false);

    // Once bed sample arrives on live session, bed becomes available again
    emitActive("message", {
      data: JSON.stringify({
        jsonrpc: "2.0",
        method: "notify_status_update",
        params: [{ heater_bed: { temperature: 26, target: 0 } }, 200],
      }),
    });
    const afterBedSample = await wsAdapter.getStatus();
    assert.equal(afterBedSample.bedTempAvailable, true);
    assert.ok(afterBedSample.bedTempUpdatedAt);
    assert.equal(afterBedSample.temperaturesAvailable, true);

    // Disconnect again -> reconnect #3 omits ALL temperatures
    emitActive("close", {});
    await waitFor(
      () =>
        socketNum >= 3 &&
        (wsAdapter as unknown as { wsSubscribed: boolean }).wsSubscribed === true,
      2000,
    );
    const afterReconnectNoTemps = await wsAdapter.getStatus();
    assert.equal(afterReconnectNoTemps.state, "idle");
    assert.equal(afterReconnectNoTemps.nozzleTempAvailable, false);
    assert.equal(afterReconnectNoTemps.bedTempAvailable, false);
    assert.equal(afterReconnectNoTemps.nozzleTempUpdatedAt, null);
    assert.equal(afterReconnectNoTemps.bedTempUpdatedAt, null);
    assert.equal(afterReconnectNoTemps.temperaturesUpdatedAt, null);
    assert.equal(afterReconnectNoTemps.temperaturesAvailable, false);

    // Part 2: HTTP pollStatusOnce() recovery from offline invalidates omitted sensors
    let pollMode: "both" | "fail" | "nozzle-only" = "both";
    const pollServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/printer/objects/query") {
        if (pollMode === "fail") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Internal error" } }));
          return;
        }
        const status: Record<string, unknown> = {
          print_stats: { state: "standby", filename: "" },
          extruder: { temperature: 30, target: 0 },
        };
        if (pollMode === "both") {
          status["heater_bed"] = { temperature: 25, target: 0 };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { status } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      pollServer.listen(0, "127.0.0.1", () => resolve()),
    );
    disposables.push(
      () =>
        new Promise<void>((resolve) => {
          pollServer.closeAllConnections?.();
          pollServer.close(() => resolve());
        }),
    );
    const pollAddr = pollServer.address();
    assert.ok(pollAddr && typeof pollAddr !== "string");

    const pollAdapter = new MoonrakerAdapter(
      "k1-a03-poll-recovery",
      {
        type: "moonraker",
        baseUrl: `http://127.0.0.1:${pollAddr.port}`,
        minFreeStorageMb: 500,
      },
      {},
      { autoConnect: false, offlinePollCooldownMs: 0 },
    );
    disposables.push(() => pollAdapter.dispose());

    const s1 = await pollAdapter.getStatus({ bypassCooldown: true });
    assert.equal(s1.state, "idle");
    assert.equal(s1.nozzleTempAvailable, true);
    assert.equal(s1.bedTempAvailable, true);

    pollMode = "fail";
    const sOffline = await pollAdapter.getStatus({ bypassCooldown: true });
    assert.equal(sOffline.state, "offline");
    assert.equal(sOffline.bedTempAvailable, true);
    assert.equal(sOffline.bedTempUpdatedAt, s1.bedTempUpdatedAt);

    pollMode = "nozzle-only";
    const sRecovered = await pollAdapter.getStatus({ bypassCooldown: true });
    assert.equal(sRecovered.state, "idle");
    assert.equal(sRecovered.nozzleTempAvailable, true);
    assert.equal(
      sRecovered.bedTempAvailable,
      false,
      "pollStatusOnce() recovery from offline must invalidate omitted bed sensor",
    );
    assert.equal(sRecovered.bedTempUpdatedAt, null);
    assert.equal(sRecovered.temperaturesAvailable, false);
  });

  function startControllableMoonrakerHttp() {
    type HoldSlot<T extends unknown[]> = {
      hold: boolean;
      release: ((...args: T) => void) | null;
    };
    const makeSlot = <T extends unknown[]>(): HoldSlot<T> => ({
      hold: false,
      release: null,
    });
    const waitSlot = <T extends unknown[]>(slot: HoldSlot<T>) =>
      waitFor(() => slot.release !== null);
    const fireSlot = <T extends unknown[]>(slot: HoldSlot<T>, ...args: T) => {
      const fn = slot.release;
      slot.release = null;
      fn?.(...args);
    };

    let upload = makeSlot<[number, unknown] | ["drop"]>();
    let pause = makeSlot<[number?]>();
    let cancel = makeSlot<[number?]>();
    let query = makeSlot<[Record<string, unknown>]>();
    let queryStatus: Record<string, unknown> = {
      print_stats: { state: "standby", filename: "" },
    };
    let queryFailCode: number | null = null;

    const replyJson = (res: http.ServerResponse, code: number, body: unknown) => {
      if (res.destroyed || res.writableEnded) return;
      try {
        res.writeHead(code, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(body));
      } catch {
        // Ignore socket teardown after client-side abort.
      }
    };

    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/server/files/directory") {
        replyJson(res, 200, {
          result: { disk_usage: { total: 8e9, used: 1e9, free: 7e9 } },
        });
        return;
      }
      if (pathname === "/server/files/upload") {
        req.resume();
        req.on("end", () => {
          upload.release = (codeOrDrop, body?) => {
            if (codeOrDrop === "drop") {
              res.socket?.destroy();
              return;
            }
            replyJson(res, codeOrDrop, codeOrDrop < 300 ? { result: body } : body);
          };
        });
        return;
      }
      req.resume();
      if (pathname === "/printer/print/pause" && pause.hold) {
        pause.release = (code = 200) => replyJson(res, code, { result: "ok" });
        return;
      }
      if (pathname === "/printer/print/cancel" && cancel.hold) {
        cancel.release = (code = 200) => replyJson(res, code, { result: "ok" });
        return;
      }
      if (pathname === "/printer/objects/query") {
        if (query.hold) {
          query.hold = false;
          query.release = (snap) => replyJson(res, 200, { result: { status: snap } });
          return;
        }
        if (queryFailCode !== null) {
          replyJson(res, queryFailCode, { error: { message: "Query failed" } });
          return;
        }
        replyJson(res, 200, { result: { status: queryStatus } });
        return;
      }
      replyJson(res, 200, { result: "ok" });
    });

    const ready = new Promise<string>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        assert.ok(addr && typeof addr !== "string");
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });

    disposables.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );

    return {
      ready,
      reset() {
        upload = makeSlot<[number, unknown] | ["drop"]>();
        pause = makeSlot<[number?]>();
        cancel = makeSlot<[number?]>();
        query = makeSlot<[Record<string, unknown>]>();
        queryStatus = { print_stats: { state: "standby", filename: "" } };
        queryFailCode = null;
      },
      setQueryStatus(snap: Record<string, unknown>) {
        queryStatus = snap;
      },
      setQueryFailCode(code: number | null) {
        queryFailCode = code;
      },
      holdPause() {
        pause.hold = true;
      },
      holdCancel() {
        cancel.hold = true;
      },
      holdQuery() {
        query.hold = true;
      },
      waitUpload: () => waitSlot(upload),
      releaseUpload: (code: number, body: unknown) => fireSlot(upload, code, body),
      dropUpload: () => fireSlot(upload, "drop"),
      waitPause: () => waitSlot(pause),
      releasePause: (code = 200) => fireSlot(pause, code),
      waitCancel: () => waitSlot(cancel),
      releaseCancel: (code = 200) => fireSlot(cancel, code),
      waitQuery: () => waitSlot(query),
      releaseQuery: (snap: Record<string, unknown>) => fireSlot(query, snap),
    };
  }

  async function mountFakeWsAdapter(
    id: string,
    baseUrl: string,
    callbacks: MoonrakerAdapterCallbacks,
    options?: {
      autoConnect?: boolean;
      unclearStart?: boolean;
      deferSubscribe?: boolean;
      onSocketClose?: (sendPatch: (patch: Record<string, unknown>) => void) => void;
    },
  ) {
    let subscribeId: number | null = null;
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const fire = (type: string, ev: unknown = {}) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    };
    const emitMsg = (obj: unknown) => fire("message", { data: JSON.stringify(obj) });
    const sendPatch = (patch: Record<string, unknown>) =>
      emitMsg({ jsonrpc: "2.0", method: "notify_status_update", params: [patch, 1] });
    const sendMethod = (method: string) =>
      emitMsg({ jsonrpc: "2.0", method });
    const replySubscribe = (status: Record<string, unknown>) => {
      assert.notEqual(subscribeId, null, "Expected pending printer.objects.subscribe id");
      const idToReply = subscribeId;
      subscribeId = null;
      emitMsg({ jsonrpc: "2.0", id: idToReply, result: { status } });
    };
    const dropSocket = () => {
      (socket as { readyState: number }).readyState = 3;
      fire("close");
    };

    let created = false;
    const socket: MoonrakerWebSocketLike = {
      readyState: 1,
      send(data: string) {
        const parsed = JSON.parse(data) as { id?: number; method?: string };
        if (parsed.method === "printer.objects.subscribe" && typeof parsed.id === "number") {
          subscribeId = parsed.id;
        }
      },
      close() {
        (socket as { readyState: number }).readyState = 3;
        options?.onSocketClose?.(sendPatch);
      },
      terminate() {
        (socket as { readyState: number }).readyState = 3;
        options?.onSocketClose?.(sendPatch);
      },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener() {},
    };

    const adapter = new MoonrakerAdapter(
      id,
      { type: "moonraker", baseUrl, minFreeStorageMb: 10 },
      callbacks,
      {
        autoConnect: options?.autoConnect ?? true,
        ...(options?.unclearStart !== undefined ? { unclearStart: options.unclearStart } : {}),
        offlinePollCooldownMs: 0,
        // Bound the wait if a regression prevents the expected upload abort.
        uploadTimeoutMs: 2_000,
        reconnectDelaysMs: [60_000],
        createWebSocket: () => {
          created = true;
          return socket;
        },
      },
    );
    disposables.push(() => adapter.dispose());

    if (options?.autoConnect !== false) {
      await waitFor(() => created);
      fire("open");
      assert.notEqual(subscribeId, null);
      if (!options?.deferSubscribe) {
        replySubscribe({
          print_stats: { state: "standby", filename: "" },
          extruder: { temperature: 25, target: 0 },
          heater_bed: { temperature: 25, target: 0 },
        });
      }
    }

    return { adapter, sendPatch, sendMethod, replySubscribe, dropSocket };
  }

  it("handles printer cancel fallback without onJobCanceled across steady print, upload and Hub cancel echo", async () => {
    const ctrl = startControllableMoonrakerHttp();
    const baseUrl = await ctrl.ready;
    const gcode = createTempGcodeFile(1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    const req = (jobId: string) => ({
      jobId,
      filename: "part.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
      sizeBytes: gcode.byteLength,
    });

    // (a) Steady print canceled on printer without onJobCanceled:
    // publishes idle before onJobFailed with exact text, bumps controlGeneration against late pause(), and ignores follow-up error.
    {
      ctrl.reset();
      const events: string[] = [];
      const { adapter, sendPatch } = await mountFakeWsAdapter("k1-cancel-steady", baseUrl, {
        onStatusChange: (s) => events.push(`status:${s.state}:${s.message ?? "-"}`),
        onJobFailed: (_p, j, reason) => events.push(`failed:${j}:${reason}`),
        onExternalPrintDetected: (_p, fn) => events.push(`external:${fn}`),
      });

      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-steady"));
      await uploadWait;
      ctrl.releaseUpload(201, { print_started: true, print_queued: false });
      await startP;
      sendPatch({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });

      ctrl.holdPause();
      const pauseWait = ctrl.waitPause();
      const pauseP = adapter.pause();
      await pauseWait;

      events.length = 0;
      sendPatch({
        print_stats: { state: "cancelled", filename: "lapin/part.gcode", message: "Stopped on K1 LCD" },
      });
      assert.deepEqual(events, [
        "status:idle:Stopped on K1 LCD",
        "failed:j-steady:Print canceled on printer",
      ]);

      ctrl.releasePause(200);
      await pauseP;
      assert.equal((await adapter.getStatus()).state, "idle");

      const beforeLateError = events.length;
      sendPatch({ print_stats: { state: "error", filename: "lapin/part.gcode", message: "Late fault" } });
      assert.equal(events.slice(beforeLateError).filter((e) => e.startsWith("failed:")).length, 0);
      await adapter.dispose();
    }

    // (b) Printer cancel during startPrint upload without onJobCanceled preserves idle even on empty 201 {}.
    {
      ctrl.reset();
      const events: string[] = [];
      const { adapter, sendPatch } = await mountFakeWsAdapter("k1-cancel-upload", baseUrl, {
        onStatusChange: (s) => events.push(`status:${s.state}:${s.message ?? "-"}`),
        onJobFailed: (_p, j, reason) => events.push(`failed:${j}:${reason}`),
      });

      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-upload"));
      await uploadWait;
      events.length = 0;

      sendPatch({
        print_stats: { state: "cancelled", filename: "lapin/part.gcode", message: "Early cancel" },
      });
      assert.deepEqual(events, [
        "status:idle:Early cancel",
        "failed:j-upload:Print canceled on printer",
      ]);

      ctrl.releaseUpload(201, {});
      await startP;
      assert.equal((await adapter.getStatus()).state, "idle");
      await adapter.dispose();
    }

    // (c) Hub-initiated cancel() without onJobCanceled never triggers onJobFailed on WS echo during or after POST.
    {
      ctrl.reset();
      const events: string[] = [];
      const { adapter, sendPatch } = await mountFakeWsAdapter("k1-cancel-hub", baseUrl, {
        onJobFailed: (_p, j, reason) => events.push(`failed:${j}:${reason}`),
        onExternalPrintDetected: (_p, fn) => events.push(`external:${fn}`),
      });

      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-hub"));
      await uploadWait;
      ctrl.releaseUpload(201, { print_started: true, print_queued: false });
      await startP;
      sendPatch({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });

      ctrl.holdCancel();
      const cancelWait = ctrl.waitCancel();
      const cancelP = adapter.cancel();
      await cancelWait;

      sendPatch({ print_stats: { state: "cancelled", filename: "lapin/part.gcode" } });
      ctrl.releaseCancel(200);
      await cancelP;
      sendPatch({ print_stats: { state: "cancelled", filename: "lapin/part.gcode" } });
      assert.deepEqual(events, []);
      await adapter.dispose();
    }
  });

  it("aborts upload and captures failure reason before emitting status, then dispatches callbacks", async () => {
    const ctrl = startControllableMoonrakerHttp();
    const baseUrl = await ctrl.ready;
    const gcode = createTempGcodeFile(1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    const req = (jobId: string) => ({
      jobId,
      filename: "part.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
      sizeBytes: gcode.byteLength,
    });

    const isExternalUploadAbort = (err: unknown): boolean =>
      err instanceof AppError &&
      err.code === "BED_NOT_CONFIRMED" &&
      err.statusCode === 409 &&
      err.details?.["reason"] === "External print activity detected during upload";

    // Normal flow: onStatusChange fires strictly before onExternalPrintDetected.
    {
      ctrl.reset();
      const events: string[] = [];
      const { adapter, sendPatch } = await mountFakeWsAdapter("k1-order-normal", baseUrl, {
        onStatusChange: (s) => events.push(`status:${s.state}:${s.currentFilename ?? "-"}`),
        onExternalPrintDetected: (_p, fn) => events.push(`external:${fn}`),
      });
      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-normal"));
      await uploadWait;
      events.length = 0;

      sendPatch({ print_stats: { state: "printing", filename: "screen.gcode" } });
      await assert.rejects(startP, isExternalUploadAbort);
      assert.deepEqual(events, ["status:printing:screen.gcode", "external:screen.gcode"]);

      // A failed start releases the Hub job and keeps the external print active.
      events.length = 0;
      sendPatch({ print_stats: { state: "printing", filename: "screen.gcode" } });
      assert.deepEqual(events, ["status:printing:screen.gcode"]);
      sendPatch({ print_stats: { state: "standby", filename: "" } });
      await adapter.resetError();
      await adapter.dispose();
    }

    // Throwing probe in onStatusChange proves abort() already ran before emitStatus() for both printing and paused.
    for (const rawState of ["printing", "paused"] as const) {
      ctrl.reset();
      const events: string[] = [];
      const { adapter, sendPatch } = await mountFakeWsAdapter(`k1-abort-${rawState}`, baseUrl, {
        onStatusChange: (s) => {
          events.push(`status:${s.state}:${s.currentFilename ?? "-"}`);
          if (s.currentFilename === "screen.gcode") throw new Error("stop-at-emitStatus");
        },
        onExternalPrintDetected: (_p, fn) => events.push(`external:${fn}`),
      });
      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req(`j-${rawState}`));
      await uploadWait;
      events.length = 0;

      assert.throws(
        () => sendPatch({ print_stats: { state: rawState, filename: "screen.gcode" } }),
        /stop-at-emitStatus/,
      );
      await assert.rejects(startP, isExternalUploadAbort);
      assert.deepEqual(events, [`status:${rawState}:screen.gcode`]);
      await adapter.dispose();
    }

    // Failure reason is captured before emitStatus(), even if onStatusChange triggers a message overwrite.
    {
      ctrl.reset();
      const failedReasons: string[] = [];
      let injected = false;
      let sendRef: ((patch: Record<string, unknown>) => void) | null = null;
      const { adapter, sendPatch } = await mountFakeWsAdapter("k1-reason-order", baseUrl, {
        onStatusChange: (s) => {
          if (!injected && s.state === "error") {
            injected = true;
            sendRef?.({ print_stats: { message: "Overwritten during emitStatus" } });
          }
        },
        onJobFailed: (_p, _j, reason) => failedReasons.push(reason),
      });
      sendRef = sendPatch;

      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-reason"));
      await uploadWait;
      ctrl.releaseUpload(201, { print_started: true, print_queued: false });
      await startP;
      sendPatch({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
      sendPatch({
        print_stats: { state: "error", filename: "lapin/part.gcode", message: "Heater fault" },
      });
      assert.equal(injected, true);
      assert.deepEqual(failedReasons, ["Heater fault"]);
      await adapter.dispose();
    }
  });

  it("suppresses callbacks and reports upload abort on dispose during in-transit and re-entrant status patches", async () => {
    const ctrl = startControllableMoonrakerHttp();
    const baseUrl = await ctrl.ready;
    const gcode = createTempGcodeFile(1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
    const req = (jobId: string) => ({
      jobId,
      filename: "part.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
      sizeBytes: gcode.byteLength,
    });

    const isDisposeUploadAbort = (err: unknown): boolean =>
      err instanceof AppError &&
      err.code === "ADAPTER_ERROR" &&
      err.statusCode === 503 &&
      err.details?.["reason"] === "Moonraker upload aborted";

    // (a) WS frame emitted inside socket.close() and after dispose() during startPrint.
    {
      ctrl.reset();
      const events: string[] = [];
      const { adapter, sendPatch } = await mountFakeWsAdapter(
        "k1-dispose-ws",
        baseUrl,
        {
          onStatusChange: (s) => events.push(`status:${s.state}`),
          onJobFailed: (_p, j) => events.push(`failed:${j}`),
          onExternalPrintDetected: (_p, fn) => events.push(`external:${fn}`),
        },
        {
          onSocketClose: (emit) =>
            emit({ print_stats: { state: "printing", filename: "screen.gcode" } }),
        },
      );
      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-dispose-ws"));
      await uploadWait;
      events.length = 0;

      await adapter.dispose();
      sendPatch({ print_stats: { state: "cancelled", filename: "lapin/part.gcode" } });
      await assert.rejects(startP, isDisposeUploadAbort);
      assert.deepEqual(events, []);
      assert.equal((await adapter.getStatus()).state, "offline");
    }

    // (b) In-flight HTTP poll resolving after dispose() during startPrint emits zero callbacks.
    {
      ctrl.reset();
      const events: string[] = [];
      const { adapter } = await mountFakeWsAdapter(
        "k1-dispose-poll",
        baseUrl,
        {
          onStatusChange: (s) => events.push(`status:${s.state}`),
          onExternalPrintDetected: (_p, fn) => events.push(`external:${fn}`),
        },
        { autoConnect: false },
      );
      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-dispose-poll"));
      await uploadWait;

      ctrl.holdQuery();
      const queryWait = ctrl.waitQuery();
      const pollP = adapter.getStatus({ bypassCooldown: true });
      await queryWait;

      events.length = 0;
      await adapter.dispose();
      ctrl.releaseQuery({ print_stats: { state: "printing", filename: "screen.gcode" } });
      await assert.rejects(startP, isDisposeUploadAbort);
      await pollP;
      assert.deepEqual(events, []);
    }

    // (c) Re-entrant dispose() inside stampObservedStatus mid-applyStatusPatch (WS external, WS cancel fallback, HTTP poll cancel fallback).
    for (const scenario of [
      {
        name: "external printing mid-upload",
        patch: { print_stats: { state: "printing", filename: "screen.gcode" } },
        match: (s: PrinterStatus) => s.currentFilename === "screen.gcode",
      },
      {
        name: "cancelled fallback mid-upload",
        patch: {
          print_stats: {
            state: "cancelled",
            filename: "lapin/part.gcode",
            message: "LCD cancel mid-dispose",
          },
        },
        match: (s: PrinterStatus) => s.message === "LCD cancel mid-dispose",
      },
    ]) {
      ctrl.reset();
      const events: string[] = [];
      let triggered = false;
      let adapterRef: MoonrakerAdapter | null = null;
      const { adapter, sendPatch } = await mountFakeWsAdapter(`k1-reentrant-${scenario.name}`, baseUrl, {
        onStatusChange: (s) => events.push(`status:${s.state}`),
        onJobFailed: (_p, j) => events.push(`failed:${j}`),
        onExternalPrintDetected: (_p, fn) => events.push(`external:${fn}`),
        stampObservedStatus: (s) => {
          if (!triggered && scenario.match(s)) {
            triggered = true;
            void adapterRef?.dispose();
          }
          return s;
        },
      });
      adapterRef = adapter;

      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-reentrant"));
      await uploadWait;
      events.length = 0;

      sendPatch(scenario.patch);
      assert.equal(triggered, true, scenario.name);
      await assert.rejects(startP, isDisposeUploadAbort, scenario.name);
      assert.deepEqual(events, [], scenario.name);
    }

    {
      ctrl.reset();
      ctrl.setQueryStatus({
        print_stats: {
          state: "cancelled",
          filename: "lapin/part.gcode",
          message: "Poll cancel mid-dispose",
        },
      });
      const events: string[] = [];
      let triggered = false;
      let adapterRef: MoonrakerAdapter | null = null;
      const { adapter } = await mountFakeWsAdapter(
        "k1-reentrant-poll",
        baseUrl,
        {
          onStatusChange: (s) => events.push(`status:${s.state}`),
          onJobFailed: (_p, j) => events.push(`failed:${j}`),
          stampObservedStatus: (s) => {
            if (!triggered && s.message === "Poll cancel mid-dispose") {
              triggered = true;
              void adapterRef?.dispose();
            }
            return s;
          },
        },
        { autoConnect: false },
      );
      adapterRef = adapter;
      adapter.attachActiveJob("j-poll-reentrant", "part.gcode", { confirmedPrinting: true });
      events.length = 0;
      await adapter.getStatus({ bypassCooldown: true });
      assert.equal(triggered, true);
      assert.deepEqual(events, []);
    }
  });

  it("distinguishes fresh autoConnect:false state from observed offline, blocks mid-storage interruptions, and keeps valid upload/space/422 behavior", async () => {
    const server = await startMockMoonrakerServer();
    disposables.push(() => server.close());
    const gcode = createTempGcodeFile(8 * 1024);
    disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));

    const req = (jobId: string) => ({
      jobId,
      filename: "window.gcode",
      filePath: gcode.filePath,
      sha256: gcode.sha256,
      sizeBytes: gcode.byteLength,
    });

    // 1. Fresh autoConnect:false starts in initial "offline" without any observed interruption:
    //    low storage, 422, and a single valid upload must all keep working normally.
    const manualAdapter = new MoonrakerAdapter(
      "k1-fresh-manual",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {},
      { autoConnect: false, offlinePollCooldownMs: 0 },
    );
    disposables.push(() => manualAdapter.dispose());

    server.setDiskUsage(100 * 1024 * 1024, 8 * 1024 * 1024 * 1024);
    await assert.rejects(
      () => manualAdapter.startPrint(req("j-low")),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "PRINTER_STORAGE_LOW" &&
        err.details?.["sentToPrinter"] === false,
    );
    assert.equal(server.getState().uploads.length, 0);

    server.setDiskUsage(4 * 1024 * 1024 * 1024, 8 * 1024 * 1024 * 1024);
    server.setUploadBehavior("force-422");
    await assert.rejects(
      () => manualAdapter.startPrint(req("j-422")),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "GCODE_CHECKSUM_MISMATCH" &&
        err.statusCode === 422 &&
        err.details?.["sentToPrinter"] === undefined,
    );
    assert.equal(server.getState().uploads.length, 1);

    server.setUploadBehavior("checksum-check");
    await manualAdapter.startPrint(req("j-valid"));
    assert.equal(server.getState().uploads.length, 2);
    await manualAdapter.cancel();

    // 2. Once offline IS observed (failed status poll), startPrint refuses immediately with zero storage check and zero POST.
    let directoryHits = 0;
    let failPoll = true;
    const flakyServer = http.createServer((reqHttp, res) => {
      const pathname = new URL(reqHttp.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/printer/objects/query") {
        if (failPoll) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Offline" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { status: { print_stats: { state: "standby", filename: "" } } } }));
        return;
      }
      if (pathname === "/server/files/directory") {
        directoryHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result: { disk_usage: { free: 4e9, total: 8e9 } } }));
        return;
      }
      if (pathname === "/server/files/upload") {
        reqHttp.resume();
        reqHttp.on("end", () => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { print_started: true, print_queued: false } }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => flakyServer.listen(0, "127.0.0.1", () => resolve()));
    disposables.push(
      () =>
        new Promise<void>((resolve) => {
          flakyServer.closeAllConnections?.();
          flakyServer.close(() => resolve());
        }),
    );
    const flakyAddr = flakyServer.address();
    assert.ok(flakyAddr && typeof flakyAddr !== "string");

    const observedAdapter = new MoonrakerAdapter(
      "k1-observed-offline",
      { type: "moonraker", baseUrl: `http://127.0.0.1:${flakyAddr.port}`, minFreeStorageMb: 500 },
      {},
      { autoConnect: false, offlinePollCooldownMs: 0 },
    );
    disposables.push(() => observedAdapter.dispose());

    assert.equal((await observedAdapter.getStatus()).state, "offline");
    await assert.rejects(
      () => observedAdapter.startPrint(req("j-obs-offline")),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "PRINTER_OFFLINE" &&
        err.statusCode === 503 &&
        err.details?.["sentToPrinter"] === false,
    );
    assert.equal(directoryHits, 0, "Observed offline must refuse before storage check and upload");

    // Recover via poll -> startPrint succeeds cleanly with one storage check and one upload.
    failPoll = false;
    assert.equal((await observedAdapter.getStatus({ bypassCooldown: true })).state, "idle");
    await observedAdapter.startPrint(req("j-recovered"));
    assert.equal(directoryHits, 1);

    // 3. Mid-storage WS loss + fast reconnect back to idle AND transient error from `complete` -> `standby`
    //    both block with sentToPrinter: false and zero uploads.
    const wsAdapter = new MoonrakerAdapter(
      "k1-ws-mid-storage",
      { type: "moonraker", baseUrl: server.baseUrl, minFreeStorageMb: 500 },
      {},
      { autoConnect: true, reconnectDelaysMs: [15, 30] },
    );
    disposables.push(() => wsAdapter.dispose());
    await waitFor(() => server.getState().subscribeMessages.length >= 1);

    const cases: Array<{
      label: string;
      expectedCode: string;
      setup?: () => Promise<void>;
      duringStorage: () => Promise<void>;
    }> = [
      {
        label: "WS drop and reconnect to idle during storage check",
        expectedCode: "BED_NOT_CONFIRMED",
        duringStorage: async () => {
          const subsBefore = server.getState().subscribeMessages.length;
          server.dropAllWsClients();
          await waitFor(() => server.getState().subscribeMessages.length > subsBefore, 2000);
          await waitFor(() => (wsAdapter as unknown as { state: string }).state === "idle", 1000);
        },
      },
      {
        label: "transient error -> standby starting from prevRawState=complete",
        expectedCode: "BED_NOT_CONFIRMED",
        setup: async () => {
          server.broadcastStatusUpdate({
            print_stats: { state: "complete", filename: "lapin/prev.gcode" },
          });
          await waitFor(
            () => (wsAdapter as unknown as { rawPrintState: string | null }).rawPrintState === "complete",
          );
        },
        duringStorage: async () => {
          server.broadcastStatusUpdate({
            print_stats: { state: "error", filename: "lapin/prev.gcode", message: "Glitch" },
          });
          await waitFor(() => (wsAdapter as unknown as { state: string }).state === "error");
          server.broadcastStatusUpdate({
            print_stats: { state: "standby", filename: "", message: "" },
          });
          await waitFor(() => (wsAdapter as unknown as { state: string }).state === "idle");
        },
      },
      {
        label: "klippy shutdown during storage check",
        expectedCode: "PRINTER_BUSY",
        duringStorage: async () => {
          server.broadcastRawWs(JSON.stringify({ jsonrpc: "2.0", method: "notify_klippy_shutdown" }));
          await waitFor(() => (wsAdapter as unknown as { state: string }).state === "error");
        },
      },
    ];

    for (const tc of cases) {
      await tc.setup?.();
      const uploadsBefore = server.getState().uploads.length;
      server.setDirectoryHandler(async () => {
        await tc.duringStorage();
        return {
          result: {
            dirs: [],
            files: [],
            disk_usage: { total: 8e9, used: 1e9, free: 7e9 },
          },
        };
      });
      await assert.rejects(
        () => wsAdapter.startPrint(req(`j-${tc.label}`)),
        (err: unknown) =>
          err instanceof AppError &&
          err.code === tc.expectedCode &&
          err.details?.["sentToPrinter"] === false,
        tc.label,
      );
      assert.equal(server.getState().uploads.length, uploadsBefore, `${tc.label}: zero POST`);
      server.setDirectoryHandler(null);
    }

    // Adapter is currently in klippyShutdown: entry check must also refuse immediately with zero storage check.
    let entryStorageHits = 0;
    server.setDirectoryHandler(() => {
      entryStorageHits += 1;
      return { result: { disk_usage: { total: 8e9, used: 1e9, free: 7e9 } } };
    });
    const uploadsBeforeShutdownEntry = server.getState().uploads.length;
    await assert.rejects(
      () => wsAdapter.startPrint(req("j-shutdown-entry")),
      (err: unknown) =>
        err instanceof AppError &&
        err.code === "PRINTER_BUSY" &&
        err.details?.["state"] === "error" &&
        err.details?.["sentToPrinter"] === false,
    );
    assert.equal(entryStorageHits, 0);
    assert.equal(server.getState().uploads.length, uploadsBeforeShutdownEntry);
    server.setDirectoryHandler(null);
  });

  describe("pollStatusOnce settling unclearStart", () => {
    const setupControllablePollFixture = async () => {
      const ctrl = startControllableMoonrakerHttp();
      const baseUrl = await ctrl.ready;
      const gcode = createTempGcodeFile(8 * 1024);
      disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
      const req = (jobId: string) => ({
        jobId,
        filename: "part.gcode",
        filePath: gcode.filePath,
        sha256: gcode.sha256,
        sizeBytes: gcode.byteLength,
      });
      return { ctrl, baseUrl, req };
    };

    for (const activeState of ["printing", "paused"] as const) {
      it(`settles unclearStart on a fresh post-loss ${activeState} poll before WS subscribe and preserves the start veto`, async () => {
        const { ctrl, baseUrl, req } = await setupControllablePollFixture();
        ctrl.setQueryStatus({
          print_stats: { state: activeState, filename: "lapin/part.gcode" },
          extruder: { temperature: 210, target: 210 },
          heater_bed: { temperature: 60, target: 60 },
        });
        const { adapter, replySubscribe, dropSocket } = await mountFakeWsAdapter(
          `k1-poll-settle-${activeState}`,
          baseUrl,
          {},
          { unclearStart: true, deferSubscribe: true },
        );

        const polled = await adapter.getStatus();
        assert.equal(polled.state, activeState);
        assert.equal(
          adapter.hasUnclearStart(),
          false,
          `Fresh post-loss HTTP poll with ${activeState} before WS subscribe must settle unclearStart`,
        );

        replySubscribe({
          print_stats: { state: "complete", filename: "lapin/part.gcode" },
          extruder: { temperature: 40, target: 0 },
          heater_bed: { temperature: 30, target: 0 },
        });
        assert.equal(adapter.hasUnclearStart(), false);

        // Offline local confirmation skips query once settled, while start veto still queries and fails.
        ctrl.setQueryFailCode(503);
        dropSocket();
        assert.equal(await adapter.checkNothingIsPrinting({ personAtPrinter: true }), null);
        await assert.rejects(
          () => adapter.checkNothingIsPrinting(),
          (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR",
        );
        await assert.rejects(
          () => adapter.startPrint(req(`j-veto-${activeState}`)),
          (err: unknown) =>
            err instanceof AppError &&
            err.code === "PRINTER_OFFLINE" &&
            err.details?.["sentToPrinter"] === false,
        );
      });
    }

    const nonSettlingPayloads: ReadonlyArray<{ label: string; status: Record<string, unknown> }> = [
      { label: "standby", status: { print_stats: { state: "standby", filename: "" } } },
      { label: "complete", status: { print_stats: { state: "complete", filename: "lapin/part.gcode" } } },
      { label: "cancelled", status: { print_stats: { state: "cancelled", filename: "lapin/part.gcode" } } },
      { label: "error", status: { print_stats: { state: "error", filename: "lapin/part.gcode", message: "Err" } } },
      {
        label: "missing print_stats.state",
        status: { extruder: { temperature: 210, target: 210 }, print_stats: { filename: "lapin/part.gcode" } },
      },
      {
        label: "unknown print_stats.state",
        status: { extruder: { temperature: 210, target: 210 }, print_stats: { state: "busy", filename: "lapin/part.gcode" } },
      },
    ];
    for (const tc of nonSettlingPayloads) {
      it(`keeps unclearStart when poll returns ${tc.label}`, async () => {
        const { ctrl, baseUrl } = await setupControllablePollFixture();
        ctrl.setQueryStatus(tc.status);
        const { adapter } = await mountFakeWsAdapter(
          `k1-poll-nonsettle-${tc.label}`,
          baseUrl,
          {},
          { autoConnect: false, unclearStart: true },
        );
        await adapter.getStatus({ bypassCooldown: true });
        assert.equal(
          adapter.hasUnclearStart(),
          true,
          `Non-printing/incomplete poll (${tc.label}) must keep unclearStart=true`,
        );
      });
    }

    it("rejects a poll started before a lost upload", async () => {
      const { ctrl, baseUrl, req } = await setupControllablePollFixture();
      const { adapter } = await mountFakeWsAdapter(
        "k1-poll-before-loss",
        baseUrl,
        {},
        { autoConnect: false, unclearStart: false },
      );
      ctrl.holdQuery();
      const preLossPoll = adapter.getStatus({ bypassCooldown: true });
      await ctrl.waitQuery();

      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-before-loss"));
      await uploadWait;
      ctrl.dropUpload();
      await assert.rejects(
        startP,
        (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR",
      );
      assert.equal(adapter.hasUnclearStart(), true);

      ctrl.releaseQuery({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
      await preLossPoll;
      assert.equal(adapter.hasUnclearStart(), true);
    });

    it("rejects a poll started during an upload and held until after the loss", async () => {
      const { ctrl, baseUrl, req } = await setupControllablePollFixture();
      const { adapter } = await mountFakeWsAdapter(
        "k1-poll-during-upload-held",
        baseUrl,
        {},
        { autoConnect: false, unclearStart: true },
      );
      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-during-held"));
      await uploadWait;

      ctrl.holdQuery();
      const duringPoll = adapter.getStatus({ bypassCooldown: true });
      await ctrl.waitQuery();

      ctrl.dropUpload();
      await assert.rejects(
        startP,
        (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR",
      );
      ctrl.releaseQuery({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
      await duringPoll;
      assert.equal(adapter.hasUnclearStart(), true);
    });

    it("keeps unclearStart when an HTTP poll observes a foreign print mid-upload and aborts a connected send", async () => {
      const { ctrl, baseUrl, req } = await setupControllablePollFixture();
      const { adapter } = await mountFakeWsAdapter(
        "k1-poll-during-upload-external",
        baseUrl,
        {},
        { autoConnect: false, unclearStart: false },
      );
      const uploadWait = ctrl.waitUpload();
      const startP = adapter.startPrint(req("j-during-external"));
      await uploadWait;

      ctrl.setQueryStatus({ print_stats: { state: "printing", filename: "other-job.gcode" } });
      await adapter.getStatus({ bypassCooldown: true });
      await assert.rejects(
        startP,
        (err: unknown) =>
          err instanceof AppError &&
          err.code === "BED_NOT_CONFIRMED" &&
          err.details?.["preStartConfirmedNotStarted"] === false,
      );
      assert.equal(adapter.hasUnclearStart(), true);
    });

    it("rejects a poll invalidated by newer WS subscribe evidence followed by disconnect", async () => {
      const { ctrl, baseUrl } = await setupControllablePollFixture();
      const observedStates: string[] = [];
      const { adapter, replySubscribe, sendMethod } = await mountFakeWsAdapter(
        "k1-poll-pre-ws-evidence",
        baseUrl,
        { onStatusChange: (s) => observedStates.push(s.state) },
        { unclearStart: true, deferSubscribe: true },
      );
      ctrl.holdQuery();
      const oldPoll = adapter.getStatus({ bypassCooldown: true });
      await ctrl.waitQuery();

      replySubscribe({ print_stats: { state: "complete", filename: "lapin/part.gcode" } });
      sendMethod("notify_klippy_disconnected");
      observedStates.length = 0;

      ctrl.releaseQuery({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
      await oldPoll;
      assert.equal(adapter.hasUnclearStart(), true);
      assert.deepEqual(observedStates, [], "Stale poll after newer WS evidence + disconnect must not apply");
    });

    it("rejects a poll invalidated by newer checkNothingIsPrinting evidence", async () => {
      const { ctrl, baseUrl } = await setupControllablePollFixture();
      const { adapter } = await mountFakeWsAdapter(
        "k1-poll-pre-check-evidence",
        baseUrl,
        {},
        { autoConnect: false, unclearStart: true },
      );
      ctrl.holdQuery();
      const oldPoll = adapter.getStatus({ bypassCooldown: true });
      await ctrl.waitQuery();

      ctrl.setQueryStatus({ print_stats: { state: "complete", filename: "lapin/part.gcode" } });
      const checked = await adapter.checkNothingIsPrinting();
      assert.equal(checked?.rawPrintState, "complete");

      ctrl.releaseQuery({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
      await oldPoll;
      assert.equal(adapter.hasUnclearStart(), true);
    });

    for (const dropKind of ["ws-drop", "klippy-disconnected", "klippy-shutdown"] as const) {
      it(`rejects a poll spanning ${dropKind} and settles only on a subsequent fresh poll`, async () => {
        const { ctrl, baseUrl } = await setupControllablePollFixture();
        const { adapter, dropSocket, sendMethod } = await mountFakeWsAdapter(
          `k1-poll-drop-${dropKind}`,
          baseUrl,
          {},
          { unclearStart: true, deferSubscribe: true },
        );
        ctrl.holdQuery();
        const oldPoll = adapter.getStatus({ bypassCooldown: true });
        await ctrl.waitQuery();

        if (dropKind === "ws-drop") dropSocket();
        else if (dropKind === "klippy-disconnected") sendMethod("notify_klippy_disconnected");
        else sendMethod("notify_klippy_shutdown");

        ctrl.releaseQuery({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
        await oldPoll;
        assert.equal(adapter.hasUnclearStart(), true, `Drop (${dropKind}) during poll must keep unclearStart=true`);
        if (dropKind === "klippy-shutdown") {
          assert.equal((await adapter.getStatus()).state, "error");
        } else {
          // A genuinely NEW poll started AFTER the drop settles unclearStart cleanly.
          ctrl.setQueryStatus({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
          const fresh = await adapter.getStatus({ bypassCooldown: true });
          assert.equal(fresh.state, "printing");
          assert.equal(adapter.hasUnclearStart(), false);
        }
      });
    }

    it("rejects a poll invalidated by a control generation change (cancel)", async () => {
      const { ctrl, baseUrl } = await setupControllablePollFixture();
      const { adapter } = await mountFakeWsAdapter(
        "k1-poll-other-gen",
        baseUrl,
        {},
        { autoConnect: false, unclearStart: true },
      );
      ctrl.holdQuery();
      const oldPoll = adapter.getStatus({ bypassCooldown: true });
      await ctrl.waitQuery();

      await adapter.cancel();
      ctrl.releaseQuery({ print_stats: { state: "printing", filename: "lapin/part.gcode" } });
      await oldPoll;
      assert.equal(adapter.hasUnclearStart(), true);
    });
  });

  describe("uploadGcodeStreamToMoonraker fresh connection and pre-connect failure classification", () => {
    const createUploadFixture = () => {
      const gcode = createTempGcodeFile(16 * 1024);
      disposables.push(() => fs.rmSync(gcode.dir, { recursive: true, force: true }));
      const uploadOptions = (
        url: URL,
        filename: string,
        extra: Partial<Parameters<typeof uploadGcodeStreamToMoonraker>[0]> = {},
      ): Parameters<typeof uploadGcodeStreamToMoonraker>[0] => ({
        url,
        filePath: gcode.filePath,
        filename,
        sha256: gcode.sha256,
        timeoutMs: 5_000,
        idleTimeoutMs: 5_000,
        maxResponseBytes: 64 * 1024,
        ...extra,
      });
      return { gcode, uploadOptions };
    };

    const startKeepAliveMoonrakerHttp = async (options?: {
      onUpload?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
    }) => {
      const sockets = new Set<net.Socket>();
      const jsonSocketIds = new Set<net.Socket>();
      let totalConnections = 0;
      let uploadRequests = 0;
      let lastUploadSocket: net.Socket | null = null;
      let lastUploadConnectionHeader: string | undefined;
      let uploadRedirectMode = false;

      const server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (pathname === "/server/files/directory") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { disk_usage: { total: 8e9, used: 1e9, free: 7e9 } } }));
          return;
        }
        if (pathname === "/printer/objects/query") {
          jsonSocketIds.add(req.socket);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { status: { print_stats: { state: "standby", filename: "" } } } }));
          return;
        }
        if (pathname === "/server/files/upload") {
          uploadRequests += 1;
          lastUploadSocket = req.socket;
          lastUploadConnectionHeader = req.headers.connection;
          if (options?.onUpload) {
            options.onUpload(req, res);
            return;
          }
          req.resume();
          if (uploadRedirectMode) {
            res.writeHead(302, { location: "http://127.0.0.1:9/redirected" });
            res.end();
            return;
          }
          req.on("end", () => {
            res.writeHead(201, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: { print_started: true, print_queued: false } }));
          });
          return;
        }
        res.writeHead(404).end();
      });
      server.on("connection", (sock) => {
        totalConnections += 1;
        sockets.add(sock);
        sock.on("close", () => sockets.delete(sock));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      const closedP = new Promise<void>((resolve) => server.once("close", () => resolve()));
      disposables.push(async () => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections?.();
        server.close();
        await closedP;
      });
      return {
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        sockets,
        jsonSocketIds,
        getTotalConnections: () => totalConnections,
        getUploadRequests: () => uploadRequests,
        getLastUploadSocket: () => lastUploadSocket,
        getLastUploadConnectionHeader: () => lastUploadConnectionHeader,
        setUploadRedirectMode: (enabled: boolean) => {
          uploadRedirectMode = enabled;
        },
      };
    };

    it("opens a fresh connection for same-host and pinned-hostname uploads, rejects redirects, and preserves JSON keep-alive pooling", async () => {
      const { uploadOptions } = createUploadFixture();
      const srv = await startKeepAliveMoonrakerHttp();

      const queryUrl = new URL(`${srv.baseUrl}/printer/objects/query`);
      await requestMoonrakerJson({ method: "GET", url: queryUrl, timeoutMs: 2_000, maxResponseBytes: 64 * 1024 });
      await requestMoonrakerJson({ method: "GET", url: queryUrl, timeoutMs: 2_000, maxResponseBytes: 64 * 1024 });
      assert.equal(srv.getTotalConnections(), 1, "JSON requests must keep using keep-alive pooling");
      assert.equal(srv.jsonSocketIds.size, 1);

      let connectedCalls = 0;
      const sameHostUploadRes = await uploadGcodeStreamToMoonraker(
        uploadOptions(new URL(`${srv.baseUrl}/server/files/upload`), "fresh-same-host.gcode", {
          onConnected: () => {
            connectedCalls += 1;
          },
        }),
      );
      assert.equal(sameHostUploadRes.statusCode, 201);
      assert.equal(connectedCalls, 1);
      assert.equal(srv.getUploadRequests(), 1);
      assert.equal(
        srv.getTotalConnections(),
        2,
        "Upload to same host must open a fresh TCP connection rather than reusing JSON socket",
      );
      assert.ok(srv.getLastUploadSocket() !== null && !srv.jsonSocketIds.has(srv.getLastUploadSocket()!));
      assert.equal(srv.getLastUploadConnectionHeader(), "close");

      let lookupCalls = 0;
      const pinnedUploadRes = await uploadGcodeStreamToMoonraker(
        uploadOptions(
          new URL(`http://k1-fresh-upload.invalid:${srv.port}/server/files/upload`),
          "fresh-pinned.gcode",
          {
            onConnected: () => {
              connectedCalls += 1;
            },
            lookup: async () => {
              lookupCalls += 1;
              return [{ address: "127.0.0.1", family: 4 }];
            },
          },
        ),
      );
      assert.equal(pinnedUploadRes.statusCode, 201);
      assert.equal(lookupCalls, 1, "Pinned lookup must run for fresh upload connection");
      assert.equal(connectedCalls, 2);
      assert.equal(srv.getUploadRequests(), 2);
      assert.equal(srv.getTotalConnections(), 3);
      assert.equal(srv.getLastUploadConnectionHeader(), "close");

      // Subsequent JSON request still reuses the pooled JSON socket.
      await requestMoonrakerJson({ method: "GET", url: queryUrl, timeoutMs: 2_000, maxResponseBytes: 64 * 1024 });
      assert.equal(srv.getTotalConnections(), 3, "General JSON keep-alive pool must remain intact");

      // Redirect refusal remains intact on fresh upload connection.
      srv.setUploadRedirectMode(true);
      await assert.rejects(
        () =>
          uploadGcodeStreamToMoonraker(
            uploadOptions(new URL(`${srv.baseUrl}/server/files/upload`), "redir.gcode"),
          ),
        (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR" && err.statusCode === 502,
      );
    });

    it("does not reuse a stale keep-alive socket after server.close and leaves unclearStart false", async (t) => {
      const { gcode } = createUploadFixture();
      const srv = await startKeepAliveMoonrakerHttp();

      const adapter = new MoonrakerAdapter(
        "k1-stale-keepalive",
        { type: "moonraker", baseUrl: srv.baseUrl, minFreeStorageMb: 500 },
        {},
        { autoConnect: false, offlinePollCooldownMs: 0 },
      );
      disposables.push(() => adapter.dispose());

      // Intercept `fs.promises.stat` right after `checkStorage` + `checkNothingIsPrinting` pooled a live keep-alive socket.
      const origStat = fs.promises.stat;
      const statMock = t.mock.method(
        fs.promises,
        "stat",
        async (target: fs.PathLike, opts?: fs.StatOptions) => {
          statMock.mock.restore();
          assert.ok(srv.sockets.size >= 1, "Expected live keep-alive socket pooled before upload");
          assert.ok(
            Object.keys(http.globalAgent.freeSockets).some((k) => k.includes(`:${srv.port}:`)),
            "Expected pooled keep-alive socket in http.globalAgent.freeSockets",
          );
          // Stop listening for new connections while keeping the idle pooled socket open (destroying it if reused).
          srv.server.close();
          for (const s of srv.sockets) {
            s.on("data", () => s.destroy());
          }
          return origStat(target, opts as never);
        },
      );

      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: "j-stale-ka",
            filename: "never-sent.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
            sizeBytes: gcode.byteLength,
          }),
        (err: unknown) => err instanceof AppError && err.code === "PRINTER_OFFLINE" && err.statusCode === 503,
      );
      assert.equal(srv.getUploadRequests(), 0);
      assert.equal(adapter.hasUnclearStart(), false, "Pre-connect refusal must not arm unclearStart");
    });

    it("classifies a synchronous pre-connect lookup failure on real http.request as PRINTER_OFFLINE without calling onConnected or arming unclearStart", async (t) => {
      const { gcode, uploadOptions } = createUploadFixture();
      const srv = await startKeepAliveMoonrakerHttp();

      // Inject ONLY a synchronous ENETUNREACH lookup callback on POST /server/files/upload
      // while running Node's real http.request socket/event lifecycle against host "localhost" (zero real DNS).
      const origHttpRequest = http.request;
      let observedSocketSnapshot: { connecting: boolean; destroyed: boolean; erroredCode: string | null } | null = null;
      let uploadHttpRequests = 0;

      const wrapSyncLookupFailure = (
        urlArg: string | URL,
        optionsArg: http.RequestOptions,
        cb?: (res: http.IncomingMessage) => void,
      ) => {
        const parsed = urlArg instanceof URL ? urlArg : new URL(urlArg);
        if (optionsArg.method === "POST" && parsed.pathname === "/server/files/upload") {
          uploadHttpRequests += 1;
          const localUrl = new URL(`http://localhost:${srv.port}/server/files/upload`);
          const syncFailingLookup = ((
            _hostname: string,
            _opts: unknown,
            callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
          ) => {
            const err = Object.assign(new Error("Network is unreachable"), {
              code: "ENETUNREACH",
            }) as NodeJS.ErrnoException;
            callback(err, "", 0);
          }) as NonNullable<http.RequestOptions["lookup"]>;
          const req = origHttpRequest(localUrl, { ...optionsArg, lookup: syncFailingLookup }, cb);
          req.on("socket", (sock) => {
            observedSocketSnapshot = {
              connecting: sock.connecting,
              destroyed: sock.destroyed,
              erroredCode: (sock.errored as NodeJS.ErrnoException | null)?.code ?? null,
            };
          });
          return req;
        }
        return origHttpRequest(urlArg, optionsArg, cb);
      };
      t.mock.method(http, "request", wrapSyncLookupFailure as unknown as typeof http.request);

      // 1. Direct helper check with pinnedTarget (no real DNS lookup).
      let connectedCalls = 0;
      const uploadUrl = new URL(`http://localhost:${srv.port}/server/files/upload`);
      await assert.rejects(
        () =>
          uploadGcodeStreamToMoonraker(
            uploadOptions(uploadUrl, "sync-lookup-fail.gcode", {
              pinnedTarget: {
                url: uploadUrl,
                resolvedAddress: "127.0.0.1",
                family: 4,
                resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
              },
              onConnected: () => {
                connectedCalls += 1;
              },
            }),
          ),
        (err: unknown) => err instanceof AppError && err.code === "PRINTER_OFFLINE" && err.statusCode === 503,
      );
      assert.equal(connectedCalls, 0, "Socket destroyed synchronously before connect must never call onConnected");
      assert.equal(uploadHttpRequests, 1);
      assert.equal(srv.getUploadRequests(), 0);
      assert.deepEqual(observedSocketSnapshot, {
        connecting: false,
        destroyed: true,
        erroredCode: "ENETUNREACH",
      });

      // 2. Through MoonrakerAdapter: pre-upload storage/status checks succeed on loopback,
      //    POST fails synchronously before connect -> PRINTER_OFFLINE, zero POSTs, unclearStart stays false.
      const adapter = new MoonrakerAdapter(
        "k1-sync-lookup-fail",
        { type: "moonraker", baseUrl: srv.baseUrl, minFreeStorageMb: 500 },
        {},
        { autoConnect: false, offlinePollCooldownMs: 0 },
      );
      disposables.push(() => adapter.dispose());

      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: "j-sync-lookup",
            filename: "sync-lookup-fail.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
            sizeBytes: gcode.byteLength,
          }),
        (err: unknown) => err instanceof AppError && err.code === "PRINTER_OFFLINE" && err.statusCode === 503,
      );
      assert.equal(uploadHttpRequests, 2);
      assert.equal(srv.getUploadRequests(), 0);
      assert.equal(adapter.hasUnclearStart(), false);
    });

    it("keeps post-connect socket drops as ADAPTER_ERROR without retrying and arms unclearStart on the adapter", async () => {
      const { gcode, uploadOptions } = createUploadFixture();

      // 1. Raw TCP accept followed immediately by socket destroy via uploadGcodeStreamToMoonraker.
      let rawTcpAccepts = 0;
      const dropAfterAccept = net.createServer((sock) => {
        rawTcpAccepts += 1;
        sock.destroy();
      });
      await new Promise<void>((resolve) => dropAfterAccept.listen(0, "127.0.0.1", () => resolve()));
      disposables.push(() => new Promise<void>((resolve) => dropAfterAccept.close(() => resolve())));
      const dropAddr = dropAfterAccept.address();
      assert.ok(dropAddr && typeof dropAddr !== "string");

      let dropConnectedCalls = 0;
      await assert.rejects(
        () =>
          uploadGcodeStreamToMoonraker(
            uploadOptions(new URL(`http://127.0.0.1:${dropAddr.port}/server/files/upload`), "dropped.gcode", {
              onConnected: () => {
                dropConnectedCalls += 1;
              },
            }),
          ),
        (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR" && err.statusCode === 502,
      );
      assert.equal(dropConnectedCalls, 1);
      assert.equal(rawTcpAccepts, 1, "Upload POST must never be retried after connecting");

      // 2. Positive control through MoonrakerAdapter: connected POST dropped before reply
      //    returns ADAPTER_ERROR once and arms unclearStart.
      const srv = await startKeepAliveMoonrakerHttp({
        onUpload: (_req, res) => {
          res.socket?.destroy();
        },
      });
      const adapter = new MoonrakerAdapter(
        "k1-post-connect-drop",
        { type: "moonraker", baseUrl: srv.baseUrl, minFreeStorageMb: 500 },
        {},
        { autoConnect: false, offlinePollCooldownMs: 0 },
      );
      disposables.push(() => adapter.dispose());

      await assert.rejects(
        () =>
          adapter.startPrint({
            jobId: "j-post-connect-drop",
            filename: "dropped.gcode",
            filePath: gcode.filePath,
            sha256: gcode.sha256,
            sizeBytes: gcode.byteLength,
          }),
        (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR" && err.statusCode === 502,
      );
      assert.equal(srv.getUploadRequests(), 1, "MoonrakerAdapter must never retry upload POST");
      assert.equal(adapter.hasUnclearStart(), true, "Post-connect upload drop must arm unclearStart");
    });

    it("preserves HTTPS DNS pinning, TLS SNI, fail-closed TLS error handling, and sync lookup pre-connect classification", async (t) => {
      const { uploadOptions } = createUploadFixture();

      let observedUploadSni: string | null = null;
      const tlsServer = tls.createServer({
        SNICallback: (servername, cb) => {
          observedUploadSni = servername;
          cb(new Error("abort-after-sni"));
        },
      });
      await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", () => resolve()));
      disposables.push(() => new Promise<void>((resolve) => tlsServer.close(() => resolve())));
      const tlsAddr = tlsServer.address();
      assert.ok(tlsAddr && typeof tlsAddr !== "string");

      let tlsLookupCalls = 0;
      await assert.rejects(
        () =>
          uploadGcodeStreamToMoonraker(
            uploadOptions(
              new URL(`https://k1max-upload-tls.invalid:${tlsAddr.port}/server/files/upload`),
              "tls.gcode",
              {
                lookup: async () => {
                  tlsLookupCalls += 1;
                  return [{ address: "127.0.0.1", family: 4 }];
                },
              },
            ),
          ),
        (err: unknown) => err instanceof AppError && err.code === "ADAPTER_ERROR" && err.statusCode === 502,
      );
      assert.equal(tlsLookupCalls, 1);
      assert.equal(observedUploadSni, "k1max-upload-tls.invalid");

      // Synchronous lookup failure on HTTPS must also stay PRINTER_OFFLINE without calling onConnected.
      const origHttpsRequest = https.request;
      t.mock.method(https, "request", ((
        urlArg: string | URL,
        optionsArg: https.RequestOptions,
        cb?: (res: http.IncomingMessage) => void,
      ) => {
        const syncFailingLookup = ((
          _hostname: string,
          _opts: unknown,
          callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
        ) => {
          const err = Object.assign(new Error("Network is unreachable"), {
            code: "ENETUNREACH",
          }) as NodeJS.ErrnoException;
          callback(err, "", 0);
        }) as NonNullable<https.RequestOptions["lookup"]>;
        return origHttpsRequest(urlArg, { ...optionsArg, lookup: syncFailingLookup }, cb);
      }) as unknown as typeof https.request);

      let httpsConnectedCalls = 0;
      const httpsUrl = new URL(`https://localhost:${tlsAddr.port}/server/files/upload`);
      await assert.rejects(
        () =>
          uploadGcodeStreamToMoonraker(
            uploadOptions(httpsUrl, "tls-sync-fail.gcode", {
              pinnedTarget: {
                url: httpsUrl,
                resolvedAddress: "127.0.0.1",
                family: 4,
                resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
              },
              onConnected: () => {
                httpsConnectedCalls += 1;
              },
            }),
          ),
        (err: unknown) => err instanceof AppError && err.code === "PRINTER_OFFLINE" && err.statusCode === 503,
      );
      assert.equal(httpsConnectedCalls, 0);
    });

    it("createPinnedLookup invokes its callback asynchronously after sync return and process.nextTick", async () => {
      const target = {
        url: new URL("https://k1max.local:7125/server/files/upload"),
        resolvedAddress: "::1",
        family: 6 as const,
        resolvedAddresses: [
          { address: "::1", family: 6 as const },
          { address: "127.0.0.1", family: 4 as const },
        ],
      };
      const pinnedLookup = createPinnedLookup(target) as unknown as (
        host: string,
        opts: unknown,
        cb: (err: NodeJS.ErrnoException | null, addr: unknown, family?: number) => void,
      ) => void;

      for (const tc of [
        { label: "all:true", opts: { all: true } },
        { label: "family:4", opts: { family: 4 } },
        { label: "unmatched family:6", opts: { family: 6 }, singleIpv4: true },
      ]) {
        const lookupFn = tc.singleIpv4
          ? (createPinnedLookup({
              url: target.url,
              resolvedAddress: "127.0.0.1",
              family: 4,
              resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
            }) as unknown as typeof pinnedLookup)
          : pinnedLookup;
        const order: string[] = [];
        await new Promise<void>((resolve) => {
          lookupFn("k1max.local", tc.opts, (err, addr, family) => {
            order.push("lookup-cb");
            if (tc.singleIpv4) {
              assert.equal(err?.code, "ENOTFOUND");
            } else if (tc.label === "all:true") {
              assert.equal(err, null);
              assert.deepEqual(addr, [
                { address: "::1", family: 6 },
                { address: "127.0.0.1", family: 4 },
              ]);
            } else {
              assert.equal(err, null);
              assert.equal(addr, "127.0.0.1");
              assert.equal(family, 4);
            }
            resolve();
          });
          order.push("after-sync");
          process.nextTick(() => order.push("next-tick"));
        });
        assert.deepEqual(
          order,
          ["after-sync", "next-tick", "lookup-cb"],
          `${tc.label}: callback must fire after sync return and nextTick (onSocketNT)`,
        );
      }
    });

    const preconnectChildScript = fileURLToPath(
      new URL("./moonraker-preconnect.child.js", import.meta.url),
    );
    const runPreconnectChild = (payload: Record<string, unknown>) => {
      const result = spawnSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", preconnectChildScript, JSON.stringify(payload)],
        { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" },
      );
      assert.deepEqual(
        {
          error: (result.error as NodeJS.ErrnoException | undefined)?.code,
          signal: result.signal,
          status: result.status,
          stderr: result.stderr.trim(),
        },
        { error: undefined, signal: null, status: 0, stderr: "" },
        `Child failed for ${JSON.stringify(payload)}; stdout=${result.stdout.trim()}`,
      );
      const parsed = JSON.parse(result.stdout.trim()) as { ok: boolean };
      assert.equal(parsed.ok, true);
    };

    for (const protocol of ["https", "http"] as const) {
      for (const hostKind of ["hostname", "ip"] as const) {
        it(`keeps Hub alive and preserves queue/bed/preview/backup printer on immediate pre-connect destroy (${protocol} ${hostKind})`, () => {
          runPreconnectChild({ mode: "sync-destroy-hub", protocol, hostKind });
        });
      }
    }

    for (const hostKind of ["hostname", "ip"] as const) {
      it(`attaches socket error listener before pinned lookup runs on native immediate connect errno (https ${hostKind})`, () => {
        runPreconnectChild({ mode: "native-errno", hostKind });
      });
    }

    it("preserves fail-closed ADAPTER_ERROR and dispatched queue state on post-connect TLS rejection and HTTP drop", () => {
      runPreconnectChild({ mode: "post-connect-controls" });
    });

    it("marks pre-request DNS validation failures in uploadGcodeStreamToMoonraker as deterministic pre-start without affecting status polls", () => {
      runPreconnectChild({ mode: "dns-validation-before-upload" });
    });
  });
});
