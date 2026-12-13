import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { z } from "zod";
import {
  isLoopbackHost,
  MARLIN_DEVICE_PATH_RE,
  normalizeLoopbackBindHost,
  type SerialDaemonConfig,
} from "./config.js";
import {
  DaemonHttpError,
  type SerialDaemonManager,
} from "./daemon-manager.js";

const MAX_IPC_BODY_BYTES = 64 * 1024; // 64 KiB cap for JSON control payloads
const MAX_SSE_BACKPRESSURE_BYTES = 1024 * 1024; // 1 MiB cap per slow SSE consumer
const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_SSE_CLIENTS = 16;

const PrinterIdParamSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

const EnsurePrinterBodySchema = z
  .object({
    devicePath: z
      .string()
      .min(1)
      .max(256)
      .refine((v) => MARLIN_DEVICE_PATH_RE.test(v) && !v.includes("..")),
    baudRate: z.number().int().min(9600).max(1_000_000).default(115200),
    limits: z
      .object({
        bedX: z.number().positive().max(2000),
        bedY: z.number().positive().max(2000),
        bedZ: z.number().positive().max(2000),
      })
      .default({ bedX: 220, bedY: 220, bedZ: 250 }),
  })
  .strict();

const StartPrintBodySchema = z
  .object({
    jobId: z.string().min(1).max(128),
    filename: z.string().min(1).max(256),
    filePath: z.string().min(1).max(1024),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  })
  .strict();

export interface SerialIpcServerHandle {
  server: http.Server;
  address: { socketPath: string } | { host: string; port: number; url: string };
  close: () => Promise<void>;
}

export interface SerialIpcServerOptions {
  onGracefulShutdownApproved?: () => void;
}

function hashToken(token: string): Buffer {
  return crypto.createHash("sha256").update(token, "utf8").digest();
}

function isAuthorized(
  req: IncomingMessage,
  expectedTokenDigest: Buffer | null,
): boolean {
  if (!expectedTokenDigest) {
    return true;
  }
  const header = req.headers["x-lapin-ipc-token"];
  if (typeof header !== "string" || header.length === 0) {
    return false;
  }
  const actualDigest = hashToken(header);
  return crypto.timingSafeEqual(actualDigest, expectedTokenDigest);
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentType = req.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new DaemonHttpError(415, "UNSUPPORTED_MEDIA_TYPE");
  }

  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let finished = false;

    const fail = (err: DaemonHttpError) => {
      if (finished) return;
      finished = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      if (finished) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_IPC_BODY_BYTES) {
        req.pause();
        fail(new DaemonHttpError(413, "PAYLOAD_TOO_LARGE"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (finished) return;
      finished = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim().length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new DaemonHttpError(400, "INVALID_JSON"));
      }
    });

    req.on("error", () => {
      fail(new DaemonHttpError(400, "REQUEST_READ_ERROR"));
    });

    req.on("close", () => {
      if (!finished) {
        fail(new DaemonHttpError(400, "REQUEST_ABORTED"));
      }
    });
  });
}

function isUnixSocketLive(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = net.createConnection({ path: socketPath });
    let settled = false;
    const done = (live: boolean) => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(live);
    };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    probe.setTimeout(300, () => done(false));
  });
}

async function cleanupStaleUnixSocket(socketPath: string): Promise<void> {
  try {
    const stat = await fsp.lstat(socketPath);
    if (!stat.isSocket()) {
      throw new Error(
        `Refusing to overwrite non-socket file at IPC path: ${socketPath}`,
      );
    }
    if (await isUnixSocketLive(socketPath)) {
      throw new Error(
        `Refusing to unlink live serial daemon IPC socket at ${socketPath}`,
      );
    }
    await fsp.unlink(socketPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return;
    }
    throw err;
  }
}

export async function startSerialIpcServer(
  config: SerialDaemonConfig,
  manager: SerialDaemonManager,
  options: SerialIpcServerOptions = {},
): Promise<SerialIpcServerHandle> {
  if (!config.ipcPath && !isLoopbackHost(config.ipcHost)) {
    throw new Error("Refusing to bind serial daemon IPC on non-loopback host");
  }
  if ((!config.ipcPath || process.platform === "win32") && !config.ipcToken) {
    throw new Error(
      "Refusing to start serial daemon IPC without LAPIN_SERIAL_IPC_TOKEN",
    );
  }

  const expectedTokenDigest = config.ipcToken ? hashToken(config.ipcToken) : null;
  const sseClients = new Set<ServerResponse>();
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let shutdownSignalScheduled = false;

  const writeSsePayload = (client: ServerResponse, payload: string): void => {
    if (client.writableEnded || client.destroyed) {
      sseClients.delete(client);
      return;
    }
    if (client.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
      sseClients.delete(client);
      client.destroy();
      return;
    }
    client.write(payload);
  };

  const unsubscribeEvents = manager.subscribe((event) => {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of Array.from(sseClients)) {
      writeSsePayload(client, payload);
    }
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of Array.from(sseClients)) {
      writeSsePayload(client, ": ping\n\n");
    }
  }, SSE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (err instanceof DaemonHttpError) {
        const extraHeaders =
          err.statusCode === 413 ? { connection: "close" } : undefined;
        sendJson(
          res,
          err.statusCode,
          { ok: false, error: err.code },
          extraHeaders,
        );
        if (err.statusCode === 413) {
          req.destroy();
        }
        return;
      }
      if (err instanceof z.ZodError) {
        sendJson(res, 400, { ok: false, error: "VALIDATION_ERROR" });
        return;
      }
      sendJson(res, 500, { ok: false, error: "INTERNAL_ERROR" });
    });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!isAuthorized(req, expectedTokenDigest)) {
      sendJson(res, 401, { ok: false, error: "UNAUTHORIZED" });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", "http://localhost");
    const pathname = parsedUrl.pathname;

    // 1. Daemon status (shared contract with scripts/deploy-pi.sh)
    if (method === "GET" && pathname === "/v1/status") {
      const summary = manager.getDaemonStatus();
      sendJson(res, 200, summary as unknown as Record<string, unknown>);
      return;
    }

    // 2. Real-time SSE event stream for lapin-hub
    if (method === "GET" && pathname === "/v1/events") {
      if (closing || manager.isShuttingDown()) {
        sendJson(
          res,
          503,
          { ok: false, error: "DAEMON_SHUTTING_DOWN" },
          { connection: "close" },
        );
        return;
      }
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        sendJson(res, 429, { ok: false, error: "TOO_MANY_EVENT_STREAMS" });
        return;
      }
      req.setTimeout(0);
      res.setTimeout(0);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-content-type-options": "nosniff",
      });
      res.flushHeaders();
      sseClients.add(res);

      const cleanupClient = () => {
        sseClients.delete(res);
      };
      req.on("close", cleanupClient);
      res.on("close", cleanupClient);
      res.on("error", cleanupClient);

      writeSsePayload(
        res,
        `event: daemon.snapshot\ndata: ${JSON.stringify(manager.getDaemonStatus())}\n\n`,
      );
      return;
    }

    // 3. Graceful shutdown request (atomically refuses if any USB job is active)
    if (method === "POST" && pathname === "/v1/shutdown") {
      const decision = manager.tryBeginGracefulShutdown();
      if (!decision.allowed) {
        sendJson(res, 409, {
          ok: false,
          error: "ACTIVE_JOBS_IN_PROGRESS",
          activeJobCount: decision.activeJobCount,
        });
        return;
      }
      sendJson(
        res,
        200,
        { ok: true, shuttingDown: true },
        { connection: "close" },
      );
      if (options.onGracefulShutdownApproved && !shutdownSignalScheduled) {
        shutdownSignalScheduled = true;
        setImmediate(() => options.onGracefulShutdownApproved?.());
      }
      return;
    }

    // 4. Printer-scoped routes: /v1/printers/:printerId[/action]
    const segments = pathname.split("/").filter(Boolean);
    if (segments[0] === "v1" && segments[1] === "printers" && segments.length >= 3) {
      let decodedPrinterId: string;
      try {
        decodedPrinterId = decodeURIComponent(segments[2]!);
      } catch {
        throw new DaemonHttpError(400, "INVALID_PRINTER_ID");
      }
      const idParse = PrinterIdParamSchema.safeParse(decodedPrinterId);
      if (!idParse.success) {
        throw new DaemonHttpError(400, "INVALID_PRINTER_ID");
      }
      const printerId = idParse.data;
      const action = segments[3];

      if (segments.length === 3 && method === "DELETE") {
        await manager.removePrinter(printerId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (segments.length === 4 && method === "GET" && action === "status") {
        const snapshot = manager.getPrinterStatus(printerId);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (segments.length === 4 && method === "POST" && action === "ensure") {
        const raw = await readJsonBody(req);
        const body = EnsurePrinterBodySchema.parse(raw);
        const snapshot = await manager.ensurePrinter({
          printerId,
          devicePath: body.devicePath,
          baudRate: body.baudRate,
          limits: body.limits,
        });
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (segments.length === 4 && method === "POST" && action === "print") {
        const raw = await readJsonBody(req);
        const body = StartPrintBodySchema.parse(raw);
        const snapshot = await manager.startPrint(printerId, body);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (segments.length === 4 && method === "POST" && action === "pause") {
        // Pause waits for the current in-flight command (e.g. G28/G29/long move) before parking.
        req.setTimeout(240_000);
        res.setTimeout(240_000);
        const snapshot = await manager.pausePrint(printerId);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (segments.length === 4 && method === "POST" && action === "resume") {
        // Post-pause M190 (cold bed) + M109 (nozzle) reheat after HOTEND_IDLE_TIMEOUT can exceed 4 minutes.
        req.setTimeout(600_000);
        res.setTimeout(600_000);
        const snapshot = await manager.resumePrint(printerId);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (segments.length === 4 && method === "POST" && action === "cancel") {
        const snapshot = await manager.cancelPrint(printerId);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      if (segments.length === 4 && method === "POST" && action === "reset") {
        const snapshot = await manager.resetPrinterError(printerId);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: "NOT_FOUND" });
  }

  let address: SerialIpcServerHandle["address"];
  let boundUnixSocket = false;

  try {
    if (config.ipcPath) {
      await cleanupStaleUnixSocket(config.ipcPath);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.ipcPath, () => {
          server.off("error", reject);
          boundUnixSocket = true;
          resolve();
        });
      });
      if (process.platform !== "win32") {
        await fsp.chmod(config.ipcPath, 0o600);
      }
      address = { socketPath: config.ipcPath };
    } else {
      const bindHost = normalizeLoopbackBindHost(config.ipcHost);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.ipcPort, bindHost, () => {
          server.off("error", reject);
          resolve();
        });
      });
      const info = server.address() as AddressInfo;
      const hostForUrl = info.address.includes(":")
        ? `[${info.address}]`
        : info.address;
      address = {
        host: info.address,
        port: info.port,
        url: `http://${hostForUrl}:${info.port}`,
      };
    }
  } catch (err) {
    clearInterval(heartbeatTimer);
    unsubscribeEvents();
    if (boundUnixSocket && config.ipcPath) {
      closing = true;
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      for (const client of Array.from(sseClients)) {
        client.end();
        client.destroy();
      }
      sseClients.clear();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await serverClosed;
      try {
        await fsp.unlink(config.ipcPath);
      } catch {
        // Ignore if already removed
      }
    }
    throw err;
  }

  // Keep a persistent runtime error handler so transient socket errors (e.g. EMFILE)
  // never crash the daemon while USB prints are active.
  server.on("error", () => {
    // Non-fatal server error ignored to preserve active USB prints
  });

  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    closing = true;
    closePromise = (async () => {
      clearInterval(heartbeatTimer);
      unsubscribeEvents();

      // Stop accepting new sockets FIRST, then tear down active SSE & idle keep-alive sockets
      // so a late GET /v1/events can never deadlock server.close().
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });

      for (const client of Array.from(sseClients)) {
        client.end();
        client.destroy();
      }
      sseClients.clear();
      server.closeIdleConnections?.();
      const forceCloseTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 250);
      forceCloseTimer.unref();

      await serverClosed;
      clearTimeout(forceCloseTimer);

      if (config.ipcPath) {
        try {
          await fsp.unlink(config.ipcPath);
        } catch {
          // Ignore if already removed
        }
      }
    })();
    return closePromise;
  };

  return { server, address, close };
}
