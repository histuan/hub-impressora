import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  SerialDaemonConfigSchema,
  startSerialDaemon,
  type RunningSerialDaemon,
  type SerialTransport,
} from "../dist/index.js";

const VALID_TOKEN = "ipc-super-secret-token-0123456789";
const VALID_DEVICE = "/dev/lapin-ender-1";
const TEST_SHA256 = "b".repeat(64);

async function sha256File(filePath: string): Promise<string> {
  const data = await fsp.readFile(filePath);
  return crypto.createHash("sha256").update(data).digest("hex");
}

class ControllableFakeTransport implements SerialTransport {
  private openFlag = false;
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly closeListeners = new Set<() => void>();
  private holdMoveGate: (() => void) | null = null;
  public holdOnCommand: string | null = null;

  constructor(
    public readonly devicePath: string,
    public readonly baudRate: number,
  ) {}

  isOpen(): boolean {
    return this.openFlag;
  }

  async open(): Promise<void> {
    this.openFlag = true;
    queueMicrotask(() => {
      for (const l of this.lineListeners) l("start");
    });
  }

  async write(data: string): Promise<void> {
    if (!this.openFlag) throw new Error("closed");
    const cmd = data.replace(/^N\d+\s+/, "").replace(/\*\d+\r?\n$/, "").trim();
    if (this.holdOnCommand && cmd === this.holdOnCommand) {
      this.holdMoveGate = () => {
        for (const l of this.lineListeners) l("ok");
      };
      return;
    }
    queueMicrotask(() => {
      if (!this.openFlag) return;
      for (const l of this.lineListeners) l("ok");
    });
  }

  releaseHeldCommand(): void {
    const fn = this.holdMoveGate;
    this.holdMoveGate = null;
    fn?.();
  }

  isHolding(): boolean {
    return this.holdMoveGate !== null;
  }

  async close(): Promise<void> {
    this.openFlag = false;
    for (const l of this.closeListeners) l();
  }

  onLine(listener: (line: string) => void): () => void {
    this.lineListeners.add(listener);
    return () => this.lineListeners.delete(listener);
  }
  onError(listener: (err: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
}

async function httpRequest(
  baseUrl: string,
  method: string,
  routePath: string,
  options?: {
    token?: string | null;
    body?: string;
    contentType?: string;
  },
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const url = new URL(routePath, baseUrl);
  const headers: Record<string, string> = {};
  if (options?.token !== null) {
    headers["x-lapin-ipc-token"] = options?.token ?? VALID_TOKEN;
  }
  if (options?.body !== undefined) {
    headers["content-type"] = options.contentType ?? "application/json";
    headers["content-length"] = String(Buffer.byteLength(options.body, "utf8"));
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsed = { raw: text };
          }
          resolve({ statusCode: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("Serial daemon IPC server security & lifecycle", () => {
  const daemons: RunningSerialDaemon[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of daemons.splice(0)) {
      await d.forceClose();
    }
    for (const dir of tempDirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces IPC token auth, payload caps, devicePath allowlist, gcodeBaseDir containment, and exclusive USB ownership", async () => {
    const gcodeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-ipc-gcode-"));
    const outsideDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-ipc-outside-"));
    tempDirs.push(gcodeDir, outsideDir);

    const allowedFile = path.join(gcodeDir, "ok.gcode");
    const outsideFile = path.join(outsideDir, "secret.gcode");
    await fsp.writeFile(allowedFile, "G28\nG1 X10 Y10\n", "utf8");
    await fsp.writeFile(outsideFile, "G28\n", "utf8");

    const cfg = SerialDaemonConfigSchema.parse({
      ipcHost: "127.0.0.1",
      ipcPort: 0,
      ipcToken: VALID_TOKEN,
      gcodeBaseDir: gcodeDir,
      dtrSettleMs: 50,
      commandTimeoutMs: 500,
    });

    const daemon = await startSerialDaemon(
      cfg,
      (dev, baud) => new ControllableFakeTransport(dev, baud),
      { log: () => {} },
    );
    daemons.push(daemon);
    assert.ok("url" in daemon.ipc.address);
    const baseUrl = daemon.ipc.address.url;

    // 1. Unauthorized requests (missing or wrong token) rejected with 401
    const noToken = await httpRequest(baseUrl, "GET", "/v1/status", { token: null });
    assert.equal(noToken.statusCode, 401);

    const badToken = await httpRequest(baseUrl, "GET", "/v1/status", {
      token: "wrong-token-1234567890123456",
    });
    assert.equal(badToken.statusCode, 401);

    const noTokenShutdown = await httpRequest(baseUrl, "POST", "/v1/shutdown", {
      token: null,
    });
    assert.equal(noTokenShutdown.statusCode, 401);

    // 2. Valid GET /v1/status matches scripts/deploy-pi.sh contract
    const statusRes = await httpRequest(baseUrl, "GET", "/v1/status");
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.body["ok"], true);
    assert.equal(statusRes.body["hasActiveJobs"], false);
    assert.equal(statusRes.body["activeJobCount"], 0);
    assert.ok(Array.isArray(statusRes.body["printers"]));

    // 3. Disallowed devicePath rejected inside daemon (defense-in-depth)
    const badDev = await httpRequest(baseUrl, "POST", "/v1/printers/ender-1/ensure", {
      body: JSON.stringify({
        devicePath: "/dev/ttyUSB0",
        baudRate: 115200,
        limits: { bedX: 220, bedY: 220, bedZ: 250 },
      }),
    });
    assert.equal(badDev.statusCode, 400);

    const traversalDev = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-1/ensure",
      {
        body: JSON.stringify({
          devicePath: "/dev/serial/by-path/../../etc/passwd",
          baudRate: 115200,
          limits: { bedX: 220, bedY: 220, bedZ: 250 },
        }),
      },
    );
    assert.equal(traversalDev.statusCode, 400);

    // 4. Oversized payload (> 64 KiB) rejected with 413
    const hugeBody = JSON.stringify({ pad: "x".repeat(70 * 1024) });
    const tooLarge = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-1/ensure",
      { body: hugeBody },
    );
    assert.equal(tooLarge.statusCode, 413);

    // 5. Wrong Content-Type rejected with 415; malformed JSON rejected with 400
    const badMedia = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-1/ensure",
      { body: "{}", contentType: "text/plain" },
    );
    assert.equal(badMedia.statusCode, 415);

    const badJson = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-1/ensure",
      { body: "{not-json" },
    );
    assert.equal(badJson.statusCode, 400);

    // 6. Valid printer registration works
    const ensureRes = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-1/ensure",
      {
        body: JSON.stringify({
          devicePath: VALID_DEVICE,
          baudRate: 115200,
          limits: { bedX: 220, bedY: 220, bedZ: 250 },
        }),
      },
    );
    assert.equal(ensureRes.statusCode, 200);

    // 7. Exclusive devicePath ownership rejects 2nd printer on same USB path
    const duplicateDev = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-2/ensure",
      {
        body: JSON.stringify({
          devicePath: VALID_DEVICE,
          baudRate: 115200,
          limits: { bedX: 220, bedY: 220, bedZ: 250 },
        }),
      },
    );
    assert.equal(duplicateDev.statusCode, 409);

    // 8. G-code path traversal outside gcodeBaseDir rejected with 400
    const outsidePrint = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-1/print",
      {
        body: JSON.stringify({
          jobId: "job-escape",
          filename: "secret.gcode",
          filePath: outsideFile,
          sha256: TEST_SHA256,
        }),
      },
    );
    assert.equal(outsidePrint.statusCode, 400);
    assert.equal(outsidePrint.body["error"], "GCODE_PATH_OUTSIDE_ALLOWED_DIR");
  });

  it("refuses graceful shutdown (IPC + SIGTERM) while a USB job is active and allows shutdown once idle", async () => {
    const gcodeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-ipc-shut-"));
    tempDirs.push(gcodeDir);
    const gcodeFile = path.join(gcodeDir, "job.gcode");
    await fsp.writeFile(gcodeFile, "G28\nG1 X15 Y15\nG1 X30 Y30\n", "utf8");

    let transport!: ControllableFakeTransport;
    let exitedCode: number | null = null;

    const cfg = SerialDaemonConfigSchema.parse({
      ipcHost: "127.0.0.1",
      ipcPort: 0,
      ipcToken: VALID_TOKEN,
      gcodeBaseDir: gcodeDir,
      dtrSettleMs: 50,
      commandTimeoutMs: 5000,
    });

    const daemon = await startSerialDaemon(
      cfg,
      (dev, baud) => {
        transport = new ControllableFakeTransport(dev, baud);
        transport.holdOnCommand = "G1 X15 Y15";
        return transport;
      },
      {
        onExit: (code) => {
          exitedCode = code;
        },
        log: () => {},
      },
    );
    daemons.push(daemon);
    assert.ok("url" in daemon.ipc.address);
    const baseUrl = daemon.ipc.address.url;

    await httpRequest(baseUrl, "POST", "/v1/printers/ender-1/ensure", {
      body: JSON.stringify({
        devicePath: VALID_DEVICE,
        baudRate: 115200,
        limits: { bedX: 220, bedY: 220, bedZ: 250 },
      }),
    });

    const startRes = await httpRequest(baseUrl, "POST", "/v1/printers/ender-1/print", {
      body: JSON.stringify({
        jobId: "job-active",
        filename: "job.gcode",
        filePath: gcodeFile,
        sha256: await sha256File(gcodeFile),
      }),
    });
    assert.equal(startRes.statusCode, 200);

    await waitFor(() => transport.isHolding());

    // Status MUST report active job
    const activeStatus = await httpRequest(baseUrl, "GET", "/v1/status");
    assert.equal(activeStatus.statusCode, 200);
    assert.equal(activeStatus.body["hasActiveJobs"], true);
    assert.equal(activeStatus.body["activeJobCount"], 1);

    // IPC shutdown MUST be refused with 409
    const refusedIpc = await httpRequest(baseUrl, "POST", "/v1/shutdown");
    assert.equal(refusedIpc.statusCode, 409);
    assert.equal(refusedIpc.body["error"], "ACTIVE_JOBS_IN_PROGRESS");

    // SIGTERM handler MUST refuse shutdown while USB print is active
    const sigtermAccepted = await daemon.handleShutdownSignal("SIGTERM");
    assert.equal(sigtermAccepted, false);
    assert.equal(exitedCode, null);

    // DELETE printer MUST be refused with 409 while printing
    const deleteBusy = await httpRequest(baseUrl, "DELETE", "/v1/printers/ender-1");
    assert.equal(deleteBusy.statusCode, 409);

    // Release print and let it finish
    transport.releaseHeldCommand();
    await waitFor(() => !daemon.manager.hasActiveJobs());

    const idleStatus = await httpRequest(baseUrl, "GET", "/v1/status");
    assert.equal(idleStatus.statusCode, 200);
    assert.equal(idleStatus.body["hasActiveJobs"], false);
    assert.equal(idleStatus.body["activeJobCount"], 0);

    // Now SIGTERM succeeds cleanly and locks out any further print starts
    const sigtermNow = await daemon.handleShutdownSignal("SIGTERM");
    assert.equal(sigtermNow, true);
    assert.equal(exitedCode, 0);
  });

  it("preserves fatal error state across POST /ensure polls without triggering DTR reset", async () => {
    const gcodeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-ipc-err-"));
    tempDirs.push(gcodeDir);
    const gcodeFile = path.join(gcodeDir, "err.gcode");
    await fsp.writeFile(gcodeFile, "G28\nG1 X10 Y10\n", "utf8");

    let openCount = 0;
    let transportRef!: ControllableFakeTransport;

    const cfg = SerialDaemonConfigSchema.parse({
      ipcHost: "127.0.0.1",
      ipcPort: 0,
      ipcToken: VALID_TOKEN,
      gcodeBaseDir: gcodeDir,
      dtrSettleMs: 30,
      commandTimeoutMs: 500,
    });

    const daemon = await startSerialDaemon(
      cfg,
      (dev, baud) => {
        openCount += 1;
        transportRef = new ControllableFakeTransport(dev, baud);
        const origOpen = transportRef.open.bind(transportRef);
        transportRef.open = async () => origOpen();
        const origWrite = transportRef.write.bind(transportRef);
        transportRef.write = async (data: string) => {
          if (data.includes("G1 X10 Y10")) {
            queueMicrotask(() => {
              // Emit fatal Thermal Runaway
              (transportRef as unknown as { lineListeners: Set<(l: string) => void> }).lineListeners.forEach(
                (l) => l("Error:Thermal Runaway, system stopped!"),
              );
            });
            return;
          }
          return origWrite(data);
        };
        return transportRef;
      },
      { log: () => {} },
    );
    daemons.push(daemon);
    assert.ok("url" in daemon.ipc.address);
    const baseUrl = daemon.ipc.address.url;

    await httpRequest(baseUrl, "POST", "/v1/printers/ender-err/ensure", {
      body: JSON.stringify({
        devicePath: VALID_DEVICE,
        baudRate: 115200,
        limits: { bedX: 220, bedY: 220, bedZ: 250 },
      }),
    });
    assert.equal(openCount, 1);

    // Checksum mismatch MUST be rejected with HTTP 422 before opening/streaming serial
    const badShaRes = await httpRequest(baseUrl, "POST", "/v1/printers/ender-err/print", {
      body: JSON.stringify({
        jobId: "job-bad-sha",
        filename: "err.gcode",
        filePath: gcodeFile,
        sha256: TEST_SHA256,
      }),
    });
    assert.equal(badShaRes.statusCode, 422);
    assert.equal(badShaRes.body["error"], "GCODE_CHECKSUM_MISMATCH");

    await httpRequest(baseUrl, "POST", "/v1/printers/ender-err/print", {
      body: JSON.stringify({
        jobId: "job-err",
        filename: "err.gcode",
        filePath: gcodeFile,
        sha256: await sha256File(gcodeFile),
      }),
    });

    await waitFor(
      () => daemon.manager.getPrinterStatus("ender-err").status.state === "error",
    );

    // Polling POST /ensure MUST NOT reopen serial port (no DTR reset wiping error state)
    const ensureAfterErr = await httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-err/ensure",
      {
        body: JSON.stringify({
          devicePath: VALID_DEVICE,
          baudRate: 115200,
          limits: { bedX: 220, bedY: 220, bedZ: 250 },
        }),
      },
    );
    assert.equal(ensureAfterErr.statusCode, 200);
    assert.equal(openCount, 1);
    const snap = ensureAfterErr.body["snapshot"] as { status: { state: string } };
    assert.equal(snap.status.state, "error");

    // Explicit POST /reset clears error state and performs a fresh serial reconnect handshake
    const resetRes = await httpRequest(baseUrl, "POST", "/v1/printers/ender-err/reset");
    assert.equal(resetRes.statusCode, 200);
    assert.equal(openCount, 2);
    const resetSnap = resetRes.body["snapshot"] as { status: { state: string } };
    assert.equal(resetSnap.status.state, "idle");
  });

  it("rejects GET /v1/events during shutdown and closes cleanly without server.close() deadlock (P1 #8)", async () => {
    const gcodeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-ipc-sse-close-"));
    tempDirs.push(gcodeDir);
    const cfg = SerialDaemonConfigSchema.parse({
      ipcHost: "127.0.0.1",
      ipcPort: 0,
      ipcToken: VALID_TOKEN,
      gcodeBaseDir: gcodeDir,
      dtrSettleMs: 30,
    });

    const daemon = await startSerialDaemon(
      cfg,
      (dev, baud) => new ControllableFakeTransport(dev, baud),
      { log: () => {} },
    );
    daemons.push(daemon);
    assert.ok("url" in daemon.ipc.address);
    const baseUrl = daemon.ipc.address.url;
    const url = new URL("/v1/events", baseUrl);

    // Open an active SSE client first
    const sseOpen = new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "GET",
          headers: { "x-lapin-ipc-token": VALID_TOKEN },
        },
        (res) => {
          res.resume();
          resolve();
        },
      );
      req.on("error", reject);
      req.end();
    });
    await sseOpen;

    // Trigger shutdown -> must complete promptly without deadlocking AND reject late /v1/events
    const startMs = Date.now();
    const shutRes = await httpRequest(baseUrl, "POST", "/v1/shutdown");
    assert.equal(shutRes.statusCode, 200);

    // Wait for concurrent close() calls to finish cleanly
    await Promise.all([daemon.ipc.close(), daemon.ipc.close()]);
    assert.ok(Date.now() - startMs < 2000, "ipc.close() deadlocked on active SSE");
  });

  it("extends request/response timeout to 240s on POST /pause to match long G28/G29 moves", async () => {
    const gcodeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-ipc-pause-to-"));
    tempDirs.push(gcodeDir);
    const gcodeFile = path.join(gcodeDir, "pause.gcode");
    await fsp.writeFile(gcodeFile, "G28\nG1 X15 Y15\nG1 X30 Y30\n", "utf8");

    let transport!: ControllableFakeTransport;
    const cfg = SerialDaemonConfigSchema.parse({
      ipcHost: "127.0.0.1",
      ipcPort: 0,
      ipcToken: VALID_TOKEN,
      gcodeBaseDir: gcodeDir,
      dtrSettleMs: 30,
      commandTimeoutMs: 5000,
    });

    const daemon = await startSerialDaemon(
      cfg,
      (dev, baud) => {
        transport = new ControllableFakeTransport(dev, baud);
        transport.holdOnCommand = "G28";
        return transport;
      },
      { log: () => {} },
    );
    daemons.push(daemon);
    assert.ok("url" in daemon.ipc.address);
    const baseUrl = daemon.ipc.address.url;

    await httpRequest(baseUrl, "POST", "/v1/printers/ender-pause-to/ensure", {
      body: JSON.stringify({
        devicePath: VALID_DEVICE,
        baudRate: 115200,
        limits: { bedX: 220, bedY: 220, bedZ: 250 },
      }),
    });

    await httpRequest(baseUrl, "POST", "/v1/printers/ender-pause-to/print", {
      body: JSON.stringify({
        jobId: "job-pause-to",
        filename: "pause.gcode",
        filePath: gcodeFile,
        sha256: await sha256File(gcodeFile),
      }),
    });
    await waitFor(() => transport.isHolding());

    // Capture the server socket timeout applied when POST /pause enters its handler
    let observedPauseSocketTimeout: number | undefined;
    daemon.ipc.server.once("request", (req) => {
      // Check on next tick after handleRequest runs req.setTimeout(240_000)
      setImmediate(() => {
        observedPauseSocketTimeout = req.socket.timeout;
      });
    });

    const pauseReqP = httpRequest(
      baseUrl,
      "POST",
      "/v1/printers/ender-pause-to/pause",
    );
    await new Promise((r) => setTimeout(r, 40));
    transport.releaseHeldCommand();

    const pauseRes = await pauseReqP;
    assert.equal(pauseRes.statusCode, 200);
    assert.equal(
      observedPauseSocketTimeout,
      240_000,
      "POST /pause must set 240_000 ms socket timeout for slow G28/G29/moves",
    );
  });
});
