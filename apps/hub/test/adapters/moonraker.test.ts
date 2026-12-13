import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, it } from "node:test";
import fastifyMultipart from "@fastify/multipart";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { AppError, type PrinterStatus } from "@lapin/shared";
import { matchesMoonrakerLapinFilename } from "../../dist/adapters/moonraker-protocol.js";
import {
  createPinnedMoonrakerWebSocket,
  MoonrakerAdapter,
  type MoonrakerWebSocketLike,
} from "../../dist/adapters/moonraker.adapter.js";
import { createHubApp } from "../../dist/app.js";
import { loadHubConfig } from "../../dist/config.js";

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
      (adapterC as unknown as { hubJobConfirmedPrinting: boolean })
        .hubJobConfirmedPrinting,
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
        (adapterC as unknown as { hubJobConfirmedPrinting: boolean })
          .hubJobConfirmedPrinting === true,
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
});
