import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  BoundedLineSplitter,
  computeMarlinChecksum,
  MarlinPrinterSession,
  SerialDaemonConfigSchema,
  SerialDaemonManager,
  type SerialDaemonConfig,
  type SerialTransport,
} from "../dist/index.js";
import { SimulatedMarlinBoard } from "./simulated-marlin-board.js";

const VALID_DEVICE = "/dev/lapin-ender-1";

async function sha256File(filePath: string): Promise<string> {
  const data = await fsp.readFile(filePath);
  return crypto.createHash("sha256").update(data).digest("hex");
}

const MARLIN_MAX_LINE_BYTES = 95; // Marlin MAX_CMD_SIZE = 96 (95 bytes + NUL terminator)

interface FakeFrame {
  raw: string;
  rawByteLength: number;
  truncated: boolean;
  lineNumber: number | null;
  command: string;
  checksumValid: boolean;
}

class FakeMarlinTransport implements SerialTransport {
  public readonly sentFrames: FakeFrame[] = [];
  public closeCalled = false;
  public stallWriteOn: ((data: string) => boolean) | null = null;
  private openFlag = false;
  private lastAcceptedLine = 0;
  private readonly rxSplitter = new BoundedLineSplitter(8192);
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly closeListeners = new Set<() => void>();

  public onWriteBehavior: (
    frame: FakeFrame,
    transport: FakeMarlinTransport,
  ) => void;

  constructor(
    public readonly devicePath: string,
    public readonly baudRate: number,
    onWriteBehavior?: (frame: FakeFrame, transport: FakeMarlinTransport) => void,
    private readonly emitBootOnOpen = true,
  ) {
    this.onWriteBehavior =
      onWriteBehavior ??
      ((frame, transport) => {
        if (frame.truncated || !frame.checksumValid) {
          const errLine = frame.truncated
            ? `Error:No Checksum with line number, Last Line: ${transport.lastAcceptedLine}`
            : `Error:checksum mismatch, Last Line: ${transport.lastAcceptedLine}`;
          transport.emitLine(errLine);
          transport.emitLine(`Resend: ${transport.lastAcceptedLine + 1}`);
          transport.emitLine("ok");
          return;
        }
        if (frame.command.startsWith("M110")) {
          const nMatch = /\bN(\d+)/i.exec(frame.command);
          transport.lastAcceptedLine = nMatch ? Number.parseInt(nMatch[1]!, 10) : 0;
        } else if (frame.lineNumber !== null) {
          transport.lastAcceptedLine = frame.lineNumber;
        }
        if (frame.command === "M115") {
          transport.emitLine(
            "FIRMWARE_NAME:Marlin 2.1.2 (Fake Ender-3 V2) PROTOCOL_VERSION:1.0",
          );
        }
        transport.emitLine("ok");
      });
  }

  isOpen(): boolean {
    return this.openFlag;
  }

  async open(): Promise<void> {
    this.openFlag = true;
    this.rxSplitter.reset();
    queueMicrotask(() => {
      if (this.openFlag && this.emitBootOnOpen) {
        this.emitLine("start");
        this.emitLine("echo:Marlin 2.1.2");
      }
    });
  }

  async write(data: string): Promise<void> {
    if (!this.openFlag) {
      throw new Error("EIO: port closed");
    }
    const trimmed = data.replace(/\r?\n$/, "");
    const parsed = parseSentFrame(trimmed);
    this.sentFrames.push(parsed);
    if (this.stallWriteOn?.(data)) {
      // Simulate stalled USB TTY write/drain that never completes on its own
      return new Promise<void>(() => {});
    }
    queueMicrotask(() => {
      if (this.openFlag) {
        this.onWriteBehavior(parsed, this);
      }
    });
  }

  async close(): Promise<void> {
    this.closeCalled = true;
    if (!this.openFlag) return;
    this.openFlag = false;
    this.rxSplitter.reset();
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  simulateHotendIdleTimeout(nozzleCurrent = 45, bedCurrent = 32): void {
    this.emitLine("echo:Hotend Idle Timeout");
    this.emitLine(
      `T:${nozzleCurrent.toFixed(2)} /0.00 B:${bedCurrent.toFixed(2)} /0.00 @:0 B@:0`,
    );
  }

  simulateUsbUnplug(err?: Error): void {
    this.openFlag = false;
    this.rxSplitter.reset();
    if (err) {
      for (const listener of this.errorListeners) {
        listener(err);
      }
    }
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  simulateLinuxErrorWithoutClose(err: Error): void {
    for (const listener of this.errorListeners) {
      listener(err);
    }
  }

  emitLine(line: string): void {
    for (const listener of this.lineListeners) {
      listener(line);
    }
  }

  pushRawChunk(chunk: string): void {
    for (const line of this.rxSplitter.push(chunk)) this.emitLine(line);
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

function parseSentFrame(trimmed: string): FakeFrame {
  const rawBuf = Buffer.from(trimmed, "utf8");
  const rawByteLength = rawBuf.length;
  const truncated = rawByteLength > MARLIN_MAX_LINE_BYTES;
  // Emulate real Marlin 2.x serial_line_buffer[MAX_CMD_SIZE] truncation at 95 bytes
  const effective = truncated
    ? rawBuf.subarray(0, MARLIN_MAX_LINE_BYTES).toString("utf8")
    : trimmed;

  const starIdx = effective.lastIndexOf("*");
  if (starIdx > 0 && effective.startsWith("N")) {
    const payload = effective.slice(0, starIdx);
    const csStr = effective.slice(starIdx + 1);
    const expectedCs = computeMarlinChecksum(payload);
    const spaceIdx = payload.indexOf(" ");
    const lineNum = Number.parseInt(payload.slice(1, spaceIdx), 10);
    const command = payload.slice(spaceIdx + 1);
    return {
      raw: effective,
      rawByteLength,
      truncated,
      lineNumber: Number.isInteger(lineNum) ? lineNum : null,
      command,
      checksumValid: !truncated && Number.parseInt(csStr, 10) === expectedCs,
    };
  }
  if (effective.startsWith("N")) {
    const spaceIdx = effective.indexOf(" ");
    const lineNum =
      spaceIdx > 1 ? Number.parseInt(effective.slice(1, spaceIdx), 10) : null;
    const command = spaceIdx > 0 ? effective.slice(spaceIdx + 1) : effective;
    return {
      raw: effective,
      rawByteLength,
      truncated,
      lineNumber: lineNum !== null && Number.isInteger(lineNum) ? lineNum : null,
      command,
      checksumValid: false,
    };
  }
  return {
    raw: effective,
    rawByteLength,
    truncated,
    lineNumber: null,
    command: effective,
    checksumValid: !truncated,
  };
}

function makeTestConfig(overrides: Partial<SerialDaemonConfig> = {}): SerialDaemonConfig {
  return SerialDaemonConfigSchema.parse({
    ipcHost: "127.0.0.1",
    ipcPort: 0,
    ipcToken: "test-token-0123456789abcdef",
    dtrSettleMs: 100,
    commandTimeoutMs: 250,
    busyTimeoutMs: 250,
    maxResendRetriesPerLine: 3,
    historyBufferSize: 16,
    cancelMacroTimeoutMs: 1000,
    resendFlushGraceMs: 40,
    ...overrides,
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("MarlinPrinterSession state machine & fault injection", () => {
  const tempDirs: string[] = [];

  async function writeTempGcode(lines: string[]): Promise<{ dir: string; filePath: string }> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-marlin-test-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "sample.gcode");
    await fsp.writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
    return { dir, filePath };
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("handshakes (DTR boot, M110 N0, M115, M155 S2), streams G-code, parses temps, and completes", async () => {
    const { dir, filePath } = await writeTempGcode([
      "; Ender-3 V2 test print",
      "G28",
      "G90",
      "G1 X20 Y20 Z0.2 F1500",
      "G1 X50 Y50 E1.2",
      "M104 S0",
    ]);

    let transport!: FakeMarlinTransport;
    let completedJobId: string | null = null;

    const session = new MarlinPrinterSession(
      "ender-1",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          assert.equal(frame.checksumValid, true);
          if (frame.command === "M115") {
            t.emitLine("FIRMWARE_NAME:Marlin 2.1.2.4");
          }
          if (frame.command === "G1 X20 Y20 Z0.2 F1500") {
            t.emitLine("T:205.50 /210.00 B:60.00 /60.00 @:127 B@:0");
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: (_printerId, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-1",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => completedJobId === "job-1");

      const snap = session.getSnapshot();
      assert.equal(snap.status.state, "idle");
      assert.equal(snap.firmwareName, "Marlin 2.1.2.4");
      assert.equal(snap.status.temperatures.nozzleCurrent, 205.5);
      assert.equal(snap.status.temperatures.bedCurrent, 60);
      assert.equal(snap.lastTerminalJob?.outcome, "completed");

      const commands = transport.sentFrames.map((f) => f.command);
      assert.ok(commands.includes("M110 N0"));
      assert.ok(commands.includes("M115"));
      assert.ok(commands.includes("M155 S2"));
      assert.ok(commands.includes("G28"));
      assert.ok(commands.includes("G1 X50 Y50 E1.2"));
    } finally {
      await session.dispose();
    }
  });

  it("recovers from checksum corruption via Resend: N (with immediate and delayed trailing ok)", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X10 Y10 F1200",
      "G1 X20 Y20 F1200",
      "G1 X30 Y30 F1200",
    ]);

    let injectedLine2Once = false;
    let injectedLine3LateOkOnce = false;
    let completedJobId: string | null = null;
    let transport!: FakeMarlinTransport;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const session = new MarlinPrinterSession(
      "ender-resend",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 600, resendFlushGraceMs: 40 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          assert.equal(frame.checksumValid, true);
          if (frame.command === "G1 X10 Y10 F1200" && !injectedLine2Once) {
            injectedLine2Once = true;
            // Standard Marlin sequence: Error -> Resend: N -> ok
            t.emitLine("Error:checksum mismatch, Last Line: 1");
            t.emitLine(`Resend: ${frame.lineNumber}`);
            t.emitLine("ok");
            return;
          }
          if (frame.command === "G1 X20 Y20 F1200" && !injectedLine3LateOkOnce) {
            injectedLine3LateOkOnce = true;
            // Delayed trailing ok arriving well after legacy 40ms resendFlushGraceMs
            t.emitLine("Error:checksum mismatch, Last Line: 2");
            t.emitLine(`Resend: ${frame.lineNumber}`);
            timers.push(setTimeout(() => {
              if (t.isOpen()) t.emitLine("ok");
            }, 90));
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-resend-ok",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => completedJobId === "job-resend-ok");

      const line2Transmits = transport.sentFrames.filter(
        (f) => f.command === "G1 X10 Y10 F1200",
      );
      const line3Transmits = transport.sentFrames.filter(
        (f) => f.command === "G1 X20 Y20 F1200",
      );
      assert.equal(line2Transmits.length, 2);
      assert.equal(line3Transmits.length, 2);
      assert.equal(line2Transmits[0]!.lineNumber, line2Transmits[1]!.lineNumber);
      assert.equal(line3Transmits[0]!.lineNumber, line3Transmits[1]!.lineNumber);
    } finally {
      for (const timer of timers) clearTimeout(timer);
      await session.dispose();
    }
  });

  it("caps infinite Resend loops, fails job, and runs safe cancel macro", async () => {
    const { dir, filePath } = await writeTempGcode(["G28", "G1 X10 Y10"]);
    let failedReason: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-resend-loop",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, maxResendRetriesPerLine: 2 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10") {
            t.emitLine("Error:checksum mismatch, Last Line: 1");
            t.emitLine(`Resend: ${frame.lineNumber}`);
            t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobFailed: (_p, _jobId, reason) => {
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-resend-fail",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => failedReason !== null);
      assert.match(failedReason!, /MARLIN_RESEND_LIMIT_EXCEEDED/);

      const sentCommands = transport.sentFrames.map((f) => f.command);
      assert.ok(sentCommands.includes("M104 S0"));
      assert.ok(sentCommands.includes("M140 S0"));
      assert.ok(sentCommands.includes("M106 S0"));
      assert.ok(sentCommands.includes("M84"));
      assert.equal(session.getSnapshot().status.state, "error");
    } finally {
      await session.dispose();
    }
  });

  it("resets watchdog on echo:busy: processing during M190 heating without false timeout", async () => {
    const { dir, filePath } = await writeTempGcode([
      "M190 S60",
      "G1 X10 Y10 F1200",
    ]);

    let completedJobId: string | null = null;
    let sawHeatingState = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const session = new MarlinPrinterSession(
      "ender-busy",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 120,
        busyTimeoutMs: 120,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M190 S60") {
            // Span 300ms (> 2.5x commandTimeoutMs) while emitting busy every 60ms
            timers.push(setTimeout(() => t.emitLine("echo:busy: processing"), 60));
            timers.push(setTimeout(() => t.emitLine("echo:busy: processing"), 120));
            timers.push(setTimeout(() => t.emitLine("echo:busy: processing"), 180));
            timers.push(setTimeout(() => t.emitLine("echo:busy: processing"), 240));
            timers.push(setTimeout(() => t.emitLine("ok"), 300));
            return;
          }
          t.emitLine("ok");
        }),
      {
        onStatusChange: (snap) => {
          if (snap.status.state === "heating") {
            sawHeatingState = true;
          }
        },
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-busy",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => completedJobId === "job-busy");
      assert.equal(sawHeatingState, true);
    } finally {
      for (const timer of timers) clearTimeout(timer);
      await session.dispose();
    }
  });

  it("triggers watchdog timeout on silent firmware hang and runs safe cancel macro", async () => {
    const { dir, filePath } = await writeTempGcode(["G28", "G1 X10 Y10"]);
    let failedReason: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-hang",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 100,
        busyTimeoutMs: 100,
      }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10") {
            // Silent hang: emit neither ok nor busy
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobFailed: (_p, _jobId, reason) => {
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-hang",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => failedReason !== null);
      assert.match(failedReason!, /MARLIN_WATCHDOG_TIMEOUT/);
      const cmds = transport.sentFrames.map((f) => f.command);
      assert.ok(cmds.includes("M104 S0"));
      assert.ok(cmds.includes("M140 S0"));
    } finally {
      await session.dispose();
    }
  });

  it("handles mid-print USB unplug / EIO cleanly and marks printer offline", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X10 Y10",
      "G1 X20 Y20",
      "G1 X30 Y30",
    ]);

    let failedJobId: string | null = null;
    let failedReason: string | null = null;

    const session = new MarlinPrinterSession(
      "ender-unplug",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X20 Y20") {
            t.simulateUsbUnplug(new Error("EIO: i/o error on USB serial"));
            return;
          }
          t.emitLine("ok");
        }),
      {
        onJobFailed: (_p, jobId, reason) => {
          failedJobId = jobId;
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-unplug",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => failedJobId === "job-unplug");
      assert.match(failedReason!, /SERIAL_IO_ERROR|USB_DISCONNECTED/);
      assert.equal(session.getSnapshot().status.state, "offline");
      assert.equal(session.hasActiveJob(), false);
    } finally {
      await session.dispose();
    }
  });

  it("aborts immediately on Marlin fatal thermal runaway and runs safe cooldown", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X10 Y10",
      "G1 X20 Y20",
    ]);

    let failedReason: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-thermal",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10") {
            t.emitLine("Error:Thermal Runaway, system stopped! Heater_ID: 0");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-thermal",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => failedReason !== null);
      assert.match(failedReason!, /MARLIN_FATAL_ERROR.*Thermal Runaway/i);
      const cmds = transport.sentFrames.map((f) => f.command);
      assert.equal(cmds.includes("G1 X20 Y20"), false);
      assert.ok(cmds.includes("M104 S0"));
      assert.ok(cmds.includes("M140 S0"));
    } finally {
      await session.dispose();
    }
  });

  it("executes safe pause + resume restoring coordinates (even with Resend during macro) and completes print", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G90",
      "M82",
      "G1 X40 Y60 Z1.2 F1800",
      "G1 X80 Y80 F1800",
      "G1 X90 Y90 F1800",
    ]);

    let releaseFirstMove: (() => void) | null = null;
    let injectedPauseResendOnce = false;
    let completedJobId: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-pause",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28") {
            // Simulate hot nozzle so pause macro performs safe retract
            t.emitLine("T:205.00 /205.00 B:60.00 /60.00");
          }
          if (frame.command === "G1 X40 Y60 Z1.2 F1800") {
            releaseFirstMove = () => t.emitLine("ok");
            return;
          }
          if (frame.command === "G1 E-2 F1800" && !injectedPauseResendOnce) {
            injectedPauseResendOnce = true;
            t.emitLine("Error:checksum mismatch, Last Line: 10");
            t.emitLine(`Resend: ${frame.lineNumber}`);
            t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-pause",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => releaseFirstMove !== null);
      const pausePromise = session.pause();
      releaseFirstMove!();
      await pausePromise;

      assert.equal(session.getSnapshot().status.state, "paused");
      const sentBeforeResume = transport.sentFrames.map((f) => f.command);
      assert.equal(
        sentBeforeResume.filter((c) => c === "G1 E-2 F1800").length,
        2,
      );
      assert.ok(sentBeforeResume.includes("G1 Z10 F600"));
      assert.ok(sentBeforeResume.includes("G1 X0 Y0 F3000"));
      assert.equal(sentBeforeResume.includes("G1 X80 Y80 F1800"), false);

      await session.resume();
      // resume() resolves AFTER resume macro finishes so state is already printing
      await waitFor(() => completedJobId === "job-pause");

      const allCmds = transport.sentFrames.map((f) => f.command);
      assert.ok(allCmds.includes("G1 X40 Y60 F3000"));
      assert.ok(allCmds.includes("G1 Z1.2 F600"));
      assert.ok(allCmds.includes("G1 E2 F1800"));
      assert.ok(allCmds.includes("G1 X90 Y90 F1800"));
    } finally {
      await session.dispose();
    }
  });

  it("cancels mid-heating (M109), sends M108 + full safe cancel macro, and returns to idle", async () => {
    const { dir, filePath } = await writeTempGcode([
      "M109 S210",
      "G1 X50 Y50 E5",
    ]);

    let reachedM109 = false;
    let canceledJobId: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-cancel",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 5000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M109 S210") {
            reachedM109 = true;
            // Blocking heat command: does not answer ok until M108 arrives
            return;
          }
          if (frame.command === "M108") {
            t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCanceled: (_p, jobId) => {
          canceledJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-cancel",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => reachedM109);
      await session.cancel();

      assert.equal(canceledJobId, "job-cancel");
      assert.equal(session.getSnapshot().status.state, "idle");
      assert.equal(session.hasActiveJob(), false);

      const cmds = transport.sentFrames.map((f) => f.command);
      assert.ok(cmds.includes("M108"));
      assert.equal(cmds.includes("G1 X50 Y50 E5"), false);
      // Axes were NOT homed yet (preheat before G28): MUST skip BOTH XY park AND Z-lift!
      assert.equal(cmds.includes("G1 X0 Y200 F3000"), false);
      assert.equal(cmds.some((c) => /^G1\s+Z/i.test(c)), false);
      const cancelTail = cmds.slice(-4);
      assert.deepEqual(cancelTail, [
        "M104 S0",
        "M140 S0",
        "M106 S0",
        "M84",
      ]);
    } finally {
      await session.dispose();
    }
  });

  it("handles fatal firmware error while paused without running resume macro, turning heaters off and never marking completed", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X30 Y30 Z2.0 F1800",
      "G1 X60 Y60 F1800",
    ]);

    let releaseMove: (() => void) | null = null;
    const events: string[] = [];
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-fatal-paused",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28") {
            t.emitLine("T:205.0 /205.0 B:60.0 /60.0");
          }
          if (frame.command === "G1 X30 Y30 Z2.0 F1800") {
            releaseMove = () => t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: () => events.push("completed"),
        onJobFailed: (_p, _j, reason) => events.push(`failed:${reason}`),
      },
    );

    try {
      await session.startPrint({
        jobId: "job-fatal-paused",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => releaseMove !== null);
      const p = session.pause();
      releaseMove!();
      await p;
      assert.equal(session.getSnapshot().status.state, "paused");

      const countBeforeError = transport.sentFrames.length;
      transport.emitLine("Error:Heating failed, system stopped!");

      await waitFor(() => events.length >= 1);
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(events.length, 1);
      assert.match(events[0]!, /^failed:MARLIN_FATAL_ERROR/);
      assert.equal(session.getSnapshot().status.state, "error");
      assert.equal(session.getSnapshot().lastTerminalJob?.outcome, "failed");

      const cmdsAfterFatal = transport.sentFrames
        .slice(countBeforeError)
        .map((f) => f.command);
      assert.equal(cmdsAfterFatal.includes("G1 X30 Y30 F3000"), false);
      assert.equal(cmdsAfterFatal.includes("G1 E2 F1800"), false);
      assert.ok(cmdsAfterFatal.includes("M104 S0"));
      assert.ok(cmdsAfterFatal.includes("M140 S0"));
      assert.ok(cmdsAfterFatal.includes("M106 S0"));
    } finally {
      await session.dispose();
    }
  });

  it("falls back to unnumbered heater-off commands when M110 N0 is rejected during safe cancel macro", async () => {
    const { dir, filePath } = await writeTempGcode(["G28", "G1 X10 Y10"]);

    let inCancel = false;
    let releaseMove: (() => void) | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-cancel-failsafe",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10") {
            releaseMove = () => t.emitLine("ok");
            return;
          }
          if (inCancel && frame.command === "M110 N0") {
            // Marlin rejects M110 N0 with checksum mismatch + Resend + ok!
            t.emitLine("Error:checksum mismatch, Last Line: 99");
            t.emitLine("Resend: 100");
            t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
    );

    try {
      await session.startPrint({
        jobId: "job-cancel-failsafe",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => releaseMove !== null);
      inCancel = true;
      const cancelP = session.cancel();
      releaseMove!();
      await cancelP;

      // Must NOT send M108 for non-blocking G1, and MUST send unnumbered M104/M140/M106 S0 failsafe!
      const rawFrames = transport.sentFrames.map((f) => f.raw);
      assert.equal(rawFrames.includes("M108"), false);
      assert.ok(rawFrames.includes("M104 S0"));
      assert.ok(rawFrames.includes("M140 S0"));
      assert.ok(rawFrames.includes("M106 S0"));
    } finally {
      await session.dispose();
    }
  });

  it("blocks bare-CR smuggling inside StreamingGcodeLineSource and handles cancel racing during initial M110 N0", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-marlin-cr-"));
    tempDirs.push(dir);
    const bareCrPath = path.join(dir, "smuggle.gcode");
    await fsp.writeFile(
      bareCrPath,
      "; safe comment\rM104 S400\nG1 X10 Y10\n",
      "utf8",
    );

    let failedReason: string | null = null;
    let transport!: FakeMarlinTransport;
    const session = new MarlinPrinterSession(
      "ender-cr",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud);
        return transport;
      },
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-cr",
        filename: "smuggle.gcode",
        filePath: bareCrPath,
        sha256: await sha256File(bareCrPath),
      });
      await waitFor(() => failedReason !== null);
      assert.match(failedReason!, /GCODE_ILLEGAL_CR/);
      assert.equal(
        transport.sentFrames.some((f) => f.command.includes("400")),
        false,
      );
    } finally {
      await session.dispose();
    }

    // Cancel racing during startPrint's initial M110 N0 must finalize cleanly to idle (not error)
    const normalPath = path.join(dir, "normal.gcode");
    await fsp.writeFile(normalPath, "G28\nG1 X10 Y10\n", "utf8");
    let holdSecondM110 = false;
    let m110Count = 0;
    let canceledId: string | null = null;

    const session2 = new MarlinPrinterSession(
      "ender-m110-race",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M110 N0") {
            m110Count += 1;
            if (m110Count === 2 && holdSecondM110) {
              // Hold initial job M110 N0 while cancel() races in
              return;
            }
          }
          t.emitLine("ok");
        }),
      {
        onJobCanceled: (_p, jobId) => {
          canceledId = jobId;
        },
      },
    );

    try {
      await session2.ensureConnected();
      holdSecondM110 = true;
      const startP = session2.startPrint({
        jobId: "job-m110-race",
        filename: "normal.gcode",
        filePath: normalPath,
        sha256: await sha256File(normalPath),
      });
      await waitFor(() => m110Count === 2);
      const cancelP = session2.cancel();
      await Promise.all([startP, cancelP]);
      assert.equal(canceledId, "job-m110-race");
      assert.equal(session2.getSnapshot().status.state, "idle");
    } finally {
      await session2.dispose();
    }
  });

  it("rejects pause while heating (M190) and aborts cleanly on MARLIN_RESEND_OUT_OF_WINDOW", async () => {
    const { dir, filePath } = await writeTempGcode([
      "M190 S60",
      "G1 X10 Y10",
    ]);

    let releaseHeat: (() => void) | null = null;
    let failedReason: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-heat-oow",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M190 S60") {
            releaseHeat = () => t.emitLine("ok");
            return;
          }
          if (frame.command === "G1 X10 Y10") {
            // Request an impossible line outside history ring buffer
            t.emitLine("Resend: 9999");
            t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-heat-oow",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => releaseHeat !== null);
      assert.equal(session.getSnapshot().status.state, "heating");
      await assert.rejects(() => session.pause(), /CANNOT_PAUSE_WHILE_HEATING/);

      releaseHeat!();
      await waitFor(() => failedReason !== null);
      assert.match(failedReason!, /MARLIN_RESEND_OUT_OF_WINDOW/);
      const cmds = transport.sentFrames.map((f) => f.command);
      assert.ok(cmds.includes("M104 S0"));
      assert.ok(cmds.includes("M140 S0"));
    } finally {
      await session.dispose();
    }
  });

  it("handles same-chunk ok + fatal error synchronously without marking job completed", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X10 Y10",
    ]);

    const events: string[] = [];
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-same-chunk-fatal",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10") {
            // Same serial chunk: ok clears inFlight synchronously, followed immediately by fatal error
            t.emitLine("ok");
            t.emitLine("Error:Thermal Runaway, system stopped! Heater_ID: 0");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: () => events.push("completed"),
        onJobFailed: (_p, _j, reason) => events.push(`failed:${reason}`),
      },
    );

    try {
      await session.startPrint({
        jobId: "job-same-chunk-fatal",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => events.length >= 1);
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(events.length, 1);
      assert.match(events[0]!, /^failed:MARLIN_FATAL_ERROR/);
      assert.equal(session.getSnapshot().status.state, "error");
      assert.equal(session.getSnapshot().lastTerminalJob?.outcome, "failed");
      const cmds = transport.sentFrames.map((f) => f.command);
      assert.ok(cmds.includes("M104 S0"));
      assert.ok(cmds.includes("M140 S0"));
    } finally {
      await session.dispose();
    }
  });

  it("aborts immediately on unexpected mid-print Marlin reboot instead of rewinding Resend: 1 to G28", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X20 Y20 Z0.2 F1500",
      "G1 X50 Y50 Z0.4 F1500",
      "G1 X80 Y80 Z0.6 F1500",
    ]);

    const events: string[] = [];
    let transport!: FakeMarlinTransport;
    let rebootTriggered = false;

    const session = new MarlinPrinterSession(
      "ender-reboot",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X50 Y50 Z0.4 F1500" && !rebootTriggered) {
            rebootTriggered = true;
            // Simulate brownout / MCU reset emitting boot banner + trailing kill + Resend: 1
            t.emitLine("start");
            t.emitLine("echo:Marlin 2.1.2");
            t.emitLine("Resend: 1");
            setTimeout(() => {
              if (t.isOpen()) {
                t.emitLine("Error:Printer halted. kill() called!");
              }
            }, 5);
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: () => events.push("completed"),
        onJobFailed: (_p, _j, reason) => events.push(`failed:${reason}`),
      },
    );

    try {
      await session.startPrint({
        jobId: "job-reboot",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => events.length >= 1);
      assert.equal(events.length, 1);
      assert.match(events[0]!, /^failed:MARLIN_FATAL_ERROR: MARLIN_UNEXPECTED_REBOOT/);
      assert.equal(session.getSnapshot().status.state, "error");
      // G28 must NEVER have been re-executed after reboot!
      const g28Count = transport.sentFrames.filter((f) => f.command === "G28").length;
      assert.equal(g28Count, 1);
      // Homing was invalidated by MCU reboot -> MUST NOT send absolute XY park (`G1 X0 Y200`)!
      const cmds = transport.sentFrames.map((f) => f.command);
      assert.equal(cmds.includes("G1 X0 Y200 F3000"), false);
      // Safe heater-off macro MUST complete despite trailing kill() line!
      assert.ok(cmds.includes("M104 S0"));
      assert.ok(cmds.includes("M140 S0"));
      assert.ok(cmds.includes("M106 S0"));
    } finally {
      await session.dispose();
    }
  });

  it("supports stock Ender-3 V2 without M155 via M105 fallback polling and uses longCommandTimeoutMs for G28", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X10 Y10 Z0.2 F1500",
    ]);

    let completed = false;
    let m105Seen = 0;

    const session = new MarlinPrinterSession(
      "ender-stock-compat",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 120,
        longCommandTimeoutMs: 500,
        tempPollIntervalMs: 60,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M155 S2") {
            // Simulate stock firmware ignoring/rejecting M155 S2
            t.emitLine('echo:Unknown command: "M155 S2"');
            t.emitLine("ok");
            return;
          }
          if (frame.command === "M105") {
            m105Seen += 1;
            t.emitLine("ok T:208.50 /210.00 B:60.00 /60.00");
            return;
          }
          if (frame.command === "G28") {
            // Takes 220ms (> 120ms commandTimeoutMs, < 500ms longCommandTimeoutMs) without busy:
            setTimeout(() => {
              if (t.isOpen()) t.emitLine("ok");
            }, 220);
            return;
          }
          t.emitLine("ok");
        }),
      {
        onJobCompleted: () => {
          completed = true;
        },
      },
    );

    try {
      await session.ensureConnected();
      // Wait for idle M105 fallback poll to populate temperatures
      await waitFor(() => m105Seen >= 1, 1500);
      assert.equal(session.getSnapshot().status.temperatures.nozzleCurrent, 208.5);

      await session.startPrint({
        jobId: "job-stock-g28",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => completed, 2000);
      assert.equal(session.getSnapshot().status.state, "idle");
    } finally {
      await session.dispose();
    }
  });

  it("streams OrcaSlicer job with EXCLUDE_OBJECT_DEFINE + long UTF-8 M117 under 95B Marlin cap with pause/resume", async () => {
    const { dir, filePath } = await writeTempGcode([
      "; generated by OrcaSlicer 2.3.0",
      "EXCLUDE_OBJECT_DEFINE NAME=Clip_v2e1 CENTER=110.000,110.000 POLYGON=[[60.000,60.000],[160.000,60.000],[160.000,160.000],[60.000,160.000]]",
      "M117 Printing very_long_orcaslicer_project_peça_nº_42_unifor_lapin_final_v2e1_rev3.gcode (1/2)",
      "M190 S60",
      "M109 S205",
      "G28",
      "G90",
      "M83",
      "EXCLUDE_OBJECT_START NAME=Clip_v2e1",
      "G1 X40 Y40 Z0.2 F1800",
      "G1 X80 Y80 E2.5 F1800",
      "EXCLUDE_OBJECT_END NAME=Clip_v2e1",
      "M104 S0",
      "M140 S0",
    ]);

    let releaseFirstMove: (() => void) | null = null;
    let completedJobId: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-orca-95b",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        let lastN = 0;
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          // Strict Marlin MAX_CMD_SIZE = 96 (95B) enforcement
          if (frame.truncated || !frame.checksumValid) {
            t.emitLine(`Error:No Checksum with line number, Last Line: ${lastN}`);
            t.emitLine(`Resend: ${lastN + 1}`);
            t.emitLine("ok");
            return;
          }
          if (frame.command.startsWith("M110")) {
            lastN = 0;
          } else if (frame.lineNumber !== null) {
            lastN = frame.lineNumber;
          }
          if (frame.command === "G28") {
            t.emitLine("T:205.00 /205.00 B:60.00 /60.00");
          }
          if (frame.command === "G1 X40 Y40 Z0.2 F1800") {
            releaseFirstMove = () => t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-orca-95b",
        filename: "orca.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => releaseFirstMove !== null);
      const pauseP = session.pause();
      releaseFirstMove!();
      await pauseP;
      assert.equal(session.getSnapshot().status.state, "paused");

      await session.resume();
      await waitFor(() => completedJobId === "job-orca-95b");

      assert.equal(
        transport.sentFrames.some((f) => f.truncated),
        false,
        "No transmitted frame may exceed Marlin 95-byte MAX_CMD_SIZE",
      );
      assert.equal(
        transport.sentFrames.some((f) => f.command.startsWith("EXCLUDE_OBJECT_")),
        false,
        "EXCLUDE_OBJECT_* must be stripped before transmission",
      );
      const m117Frame = transport.sentFrames.find((f) =>
        f.command.startsWith("M117 "),
      );
      assert.ok(m117Frame !== undefined);
      assert.ok(m117Frame.rawByteLength <= MARLIN_MAX_LINE_BYTES);
    } finally {
      await session.dispose();
    }
  });

  it("restores BOTH bedTarget (M190) and nozzleTarget (M109) on resume() after HOTEND_IDLE_TIMEOUT", async () => {
    const { dir, filePath } = await writeTempGcode([
      "M190 S60",
      "M109 S210",
      "G28",
      "G90",
      "M82",
      "G1 X40 Y60 Z1.2 F1800",
      "G1 X80 Y80 F1800",
    ]);

    let releaseFirstMove: (() => void) | null = null;
    let completedJobId: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-idle-timeout",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28") {
            t.emitLine("T:210.00 /210.00 B:60.00 /60.00");
          }
          if (frame.command === "G1 X40 Y60 Z1.2 F1800") {
            releaseFirstMove = () => t.emitLine("ok");
            return;
          }
          if (frame.command === "M190 S60") {
            t.emitLine("T:45.00 /0.00 B:60.00 /60.00");
          }
          if (frame.command === "M109 S210") {
            t.emitLine("T:210.00 /210.00 B:60.00 /60.00");
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-idle-timeout",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => releaseFirstMove !== null);
      const pauseP = session.pause();
      releaseFirstMove!();
      await pauseP;
      assert.equal(session.getSnapshot().status.state, "paused");

      // Simulate Marlin HOTEND_IDLE_TIMEOUT zeroing BOTH nozzle and bed targets during long pause
      transport.simulateHotendIdleTimeout(45, 32);
      assert.equal(session.getSnapshot().status.temperatures.nozzleTarget, 0);
      assert.equal(session.getSnapshot().status.temperatures.bedTarget, 0);

      const countBeforeResume = transport.sentFrames.length;
      await session.resume();
      await waitFor(() => completedJobId === "job-idle-timeout");

      const resumeCmds = transport.sentFrames
        .slice(countBeforeResume)
        .map((f) => f.command);
      const m190Idx = resumeCmds.indexOf("M190 S60");
      const m109Idx = resumeCmds.indexOf("M109 S210");
      const xyIdx = resumeCmds.indexOf("G1 X40 Y60 F3000");
      assert.ok(m190Idx >= 0, "resume must restore bedTarget via M190 S60");
      assert.ok(m109Idx >= 0, "resume must restore nozzleTarget via M109 S210");
      assert.ok(m190Idx < m109Idx, "bed must reheat before nozzle to prevent oozing");
      assert.ok(m109Idx < xyIdx, "heaters must finish before returning XY/Z and priming");
    } finally {
      await session.dispose();
    }
  });

  it("prevents +1 lockstep desync when trailing ok after Resend arrives late (past resendFlushGraceMs) and fails closed if trailing ok never arrives", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X10 Y10 F1200",
      "G1 X20 Y20 F1200",
      "G1 X30 Y30 F1200",
    ]);

    let line2Attempts = 0;
    let line2RealOkSent = false;
    let line3SentBeforeLine2Done = false;
    let completedJobId: string | null = null;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const session = new MarlinPrinterSession(
      "ender-late-ok",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 600,
        resendFlushGraceMs: 40,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10 F1200") {
            line2Attempts += 1;
            if (line2Attempts === 1) {
              t.emitLine("Error:checksum mismatch, Last Line: 1");
              t.emitLine(`Resend: ${frame.lineNumber}`);
              // Late trailing ok arrives at 90ms (> 40ms resendFlushGraceMs)
              timers.push(setTimeout(() => {
                if (t.isOpen()) t.emitLine("ok");
              }, 90));
              return;
            }
            // Second attempt (retransmit): execute for 80ms before emitting real ok
            timers.push(setTimeout(() => {
              line2RealOkSent = true;
              if (t.isOpen()) t.emitLine("ok");
            }, 80));
            return;
          }
          if (frame.command === "G1 X20 Y20 F1200" && !line2RealOkSent) {
            line3SentBeforeLine2Done = true;
          }
          t.emitLine("ok");
        }),
      {
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-late-ok",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => completedJobId === "job-late-ok", 3000);
      assert.equal(line2Attempts, 2);
      assert.equal(
        line3SentBeforeLine2Done,
        false,
        "Line 3 must NEVER be transmitted before retransmitted line 2 receives its real ok (+1 lockstep shift)",
      );
    } finally {
      for (const timer of timers) clearTimeout(timer);
      await session.dispose();
    }

    // Fail-closed check: if trailing ok after Resend NEVER arrives, abort via watchdog instead of drifting lockstep
    let missingOkFailedReason: string | null = null;
    let missingOkAttempts = 0;
    const session2 = new MarlinPrinterSession(
      "ender-missing-resend-ok",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 180,
        resendFlushGraceMs: 40,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10 F1200") {
            missingOkAttempts += 1;
            t.emitLine(`Resend: ${frame.lineNumber}`);
            // Never emit trailing ok
            return;
          }
          t.emitLine("ok");
        }),
      {
        onJobFailed: (_p, _j, reason) => {
          missingOkFailedReason = reason;
        },
      },
    );

    try {
      await session2.startPrint({
        jobId: "job-missing-ok",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => missingOkFailedReason !== null, 2000);
      assert.match(missingOkFailedReason!, /MARLIN_WATCHDOG_TIMEOUT/);
      assert.equal(
        missingOkAttempts,
        1,
        "Must not prematurely retransmit before trailing ok arrives",
      );
    } finally {
      await session2.dispose();
    }
  });

  it("times out stalled raw writes in cancel() (M108 and unnumbered failsafe) and closes transport cleanly", async () => {
    const { dir, filePath } = await writeTempGcode(["M109 S210", "G1 X10 Y10"]);

    // Case 1: transport.write("M108\n") stalls indefinitely during cancel()
    let reachedM109 = false;
    let transport1!: FakeMarlinTransport;
    let failedReason1: string | null = null;

    const session1 = new MarlinPrinterSession(
      "ender-stall-m108",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 5000,
        cancelMacroTimeoutMs: 600,
      }),
      (dev, baud) => {
        transport1 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M109 S210") {
            reachedM109 = true;
            return;
          }
          t.emitLine("ok");
        });
        transport1.stallWriteOn = (data) => data === "M108\n";
        return transport1;
      },
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason1 = reason;
        },
      },
    );

    try {
      await session1.startPrint({
        jobId: "job-stall-m108",
        filename: "sample.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => reachedM109);

      const cancelStart = Date.now();
      let cancelTimeout1: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          session1.cancel(),
          new Promise<never>((_r, reject) => {
            cancelTimeout1 = setTimeout(
              () => reject(new Error("cancel() hung on stalled M108 write")),
              1500,
            );
          }),
        ]);
      } finally {
        if (cancelTimeout1 !== undefined) clearTimeout(cancelTimeout1);
      }
      const elapsed = Date.now() - cancelStart;
      assert.ok(elapsed < 1400, `cancel() took too long (${elapsed}ms)`);
      assert.equal(transport1.closeCalled, true, "Stalled transport must be closed");
      assert.equal(session1.hasActiveJob(), false);
      assert.equal(session1.getSnapshot().status.state, "offline");
      assert.match(failedReason1 ?? "", /MARLIN_CANCEL_UNCONFIRMED/);
    } finally {
      await session1.dispose();
    }

    // Case 2: transport.write("M104 S0\n") failsafe stalls indefinitely after M110 N0 rejection
    const { dir: dir2, filePath: filePath2 } = await writeTempGcode([
      "G28",
      "G1 X10 Y10",
    ]);
    let inCancel2 = false;
    let releaseMove2: (() => void) | null = null;
    let transport2!: FakeMarlinTransport;
    let failedReason2: string | null = null;

    const session2 = new MarlinPrinterSession(
      "ender-stall-failsafe",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir2,
        commandTimeoutMs: 2000,
        cancelMacroTimeoutMs: 800,
      }),
      (dev, baud) => {
        transport2 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10") {
            releaseMove2 = () => t.emitLine("ok");
            return;
          }
          if (inCancel2 && frame.command === "M110 N0") {
            t.emitLine("Error:checksum mismatch, Last Line: 9");
            t.emitLine("Resend: 10");
            t.emitLine("ok");
            return;
          }
          t.emitLine("ok");
        });
        transport2.stallWriteOn = (data) => data === "M104 S0\n";
        return transport2;
      },
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason2 = reason;
        },
      },
    );

    try {
      await session2.startPrint({
        jobId: "job-stall-failsafe",
        filename: "sample.gcode",
        filePath: filePath2,
        sha256: await sha256File(filePath2),
      });
      await waitFor(() => releaseMove2 !== null);
      inCancel2 = true;
      const cancelStart = Date.now();
      const cancelP = session2.cancel();
      releaseMove2!();
      let cancelTimeout2: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          cancelP,
          new Promise<never>((_r, reject) => {
            cancelTimeout2 = setTimeout(
              () =>
                reject(
                  new Error("cancel() hung on stalled M104 S0 failsafe write"),
                ),
              1800,
            );
          }),
        ]);
      } finally {
        if (cancelTimeout2 !== undefined) clearTimeout(cancelTimeout2);
      }
      const elapsed = Date.now() - cancelStart;
      assert.ok(elapsed < 1700, `failsafe cancel() took too long (${elapsed}ms)`);
      assert.equal(transport2.closeCalled, true, "Stalled failsafe transport must be closed");
      assert.equal(session2.hasActiveJob(), false);
      assert.equal(session2.getSnapshot().status.state, "offline");
      assert.match(failedReason2 ?? "", /MARLIN_CANCEL_UNCONFIRMED/);
    } finally {
      await session2.dispose();
    }

    // Case 3: Relative Z move (G91 G1 Z2) before G28 must NOT fabricate known lastZ -> cancel stays liftZ = 0
    const { dir: dir3, filePath: filePath3 } = await writeTempGcode([
      "G91",
      "G1 Z2 F600",
      "M109 S210",
      "G28",
    ]);
    let reachedM109Case3 = false;
    let transport3!: FakeMarlinTransport;
    const session3 = new MarlinPrinterSession(
      "ender-g91-unhomed",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir3, commandTimeoutMs: 3000 }),
      (dev, baud) => {
        transport3 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M109 S210") {
            reachedM109Case3 = true;
            return;
          }
          t.emitLine("ok");
        });
        return transport3;
      },
    );
    try {
      await session3.startPrint({
        jobId: "job-g91-unhomed",
        filename: "sample.gcode",
        filePath: filePath3,
        sha256: await sha256File(filePath3),
      });
      await waitFor(() => reachedM109Case3);
      const countBeforeCancel = transport3.sentFrames.length;
      await session3.cancel();
      const cancelCmds = transport3.sentFrames
        .slice(countBeforeCancel)
        .map((f) => f.command);
      assert.equal(
        cancelCmds.some((c) => /^G1\s+Z/i.test(c)),
        false,
        "Relative G1 Z2 before G28 must not bypass unhomed Z-lift guard",
      );
    } finally {
      await session3.dispose();
    }

    // Case 4: Internal transport write timeout closing port early must still run closeTransportQuietly()
    // and preserve MARLIN_CANCEL_UNCONFIRMED even if late close/error fires afterward
    const { dir: dir4, filePath: filePath4 } = await writeTempGcode([
      "M109 S210",
      "G1 X10 Y10",
    ]);
    let reachedM109Case4 = false;
    let transport4!: FakeMarlinTransport;
    const session4 = new MarlinPrinterSession(
      "ender-internal-write-to",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir4,
        commandTimeoutMs: 5000,
        cancelMacroTimeoutMs: 800,
      }),
      (dev, baud) => {
        transport4 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M109 S210") {
            reachedM109Case4 = true;
            return;
          }
          t.emitLine("ok");
        });
        const origWrite = transport4.write.bind(transport4);
        transport4.write = async (data: string) => {
          if (data === "M108\n") {
            // Simulate RealSerialPortTransport internal timeout winning before writeRawWithTimeout's timer:
            // transport becomes !isOpen() and emits late close/error asynchronously afterward.
            transport4.simulateUsbUnplug();
            setTimeout(() => {
              transport4.simulateUsbUnplug(new Error("LATE_DESTROY_ERR"));
            }, 30);
            throw new Error("SERIAL_WRITE_TIMEOUT: internal timeout");
          }
          return origWrite(data);
        };
        return transport4;
      },
    );
    try {
      await session4.startPrint({
        jobId: "job-internal-write-to",
        filename: "sample.gcode",
        filePath: filePath4,
        sha256: await sha256File(filePath4),
      });
      await waitFor(() => reachedM109Case4);
      await session4.cancel();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(transport4.closeCalled, true, "closeTransportQuietly must still tear down transport");
      assert.equal(session4.getSnapshot().status.state, "offline");
      assert.match(
        session4.getSnapshot().status.message ?? "",
        /MARLIN_CANCEL_UNCONFIRMED/,
        "Late close/error must NEVER overwrite MARLIN_CANCEL_UNCONFIRMED safety alert",
      );
    } finally {
      await session4.dispose();
    }
  });

  it("Lote 7A: rejects false heaterOffConfirmed when orphan ok follows preempted M109, and waits cleanly on slow G28 without M108", async () => {
    // Case A (P0): Stock Marlin without EMERGENCY_PARSER ignores M108, emits delayed orphan `ok`s
    // without T:/0 B:/0 telemetry -> M105 target check MUST refuse false heaterOffConfirmed!
    const { dir: dirA, filePath: gcodeA } = await writeTempGcode([
      "G28",
      "M109 S210",
      "G1 X50 Y50 Z0.2 E1 F1500",
      "M104 S0",
    ]);
    let reachedM109A = false;
    let m105Sent = 0;
    let orphanCount = 0;
    const transportA = new FakeMarlinTransport(VALID_DEVICE, 115200, (frame, t) => {
      if (frame.command === "M108") return; // Stock Marlin ignores M108
      if (frame.command === "M109 S210") {
        reachedM109A = true;
        return; // stays blocked past preempt grace
      }
      if (frame.command === "M105") {
        m105Sent += 1;
        // Simulate M105 still showing S210 target (heaters NOT off yet!)
        t.emitLine("ok T:185.0 /210.0 B:60.0 /60.0");
        return;
      }
      if (reachedM109A && orphanCount < 5) {
        orphanCount += 1;
        t.emitLine("ok");
        return;
      }
      t.emitLine("ok");
    });
    let failedReasonA: string | null = null;
    const sessionA = new MarlinPrinterSession(
      "ender-orphan-ok",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dirA, cancelMacroTimeoutMs: 1200 }),
      () => transportA,
      { onJobFailed: (_id, _jobId, reason) => { failedReasonA = reason; } },
    );
    try {
      await sessionA.startPrint({
        jobId: "job-orphan-ok",
        filename: "orphan-ok.gcode",
        filePath: gcodeA,
        sha256: await sha256File(gcodeA),
      });
      await waitFor(() => reachedM109A);
      await sessionA.cancel();
      assert.ok(m105Sent >= 1, "Must probe M105 targets after forced cancel preemption");
      assert.match(
        failedReasonA ?? "",
        /MARLIN_CANCEL_UNCONFIRMED/,
        "Orphan ok / non-zero M105 target MUST NOT confirm heater shutdown",
      );
    } finally {
      await sessionA.dispose();
    }

    // Case B: Slow G28 emitting busy: processing MUST NOT receive M108 and MUST complete cancel cleanly with Z-lift/park
    const { dir: dirB, filePath: gcodeB } = await writeTempGcode([
      "G28",
      "G1 X50 Y50 Z0.2 E1 F1500",
      "M104 S0",
    ]);
    let reachedG28 = false;
    let m108SentDuringG28 = false;
    const cancelCommandsB: string[] = [];
    const transportB = new FakeMarlinTransport(VALID_DEVICE, 115200, (frame, t) => {
      if (frame.command === "M108") {
        m108SentDuringG28 = true;
        return;
      }
      if (frame.command === "G28") {
        reachedG28 = true;
        t.emitLine("echo:busy: processing");
        // Finish G28 after 700ms (exceeds old 500ms preempt grace, well within new motion grace)
        setTimeout(() => t.emitLine("ok"), 700);
        return;
      }
      if (reachedG28) {
        cancelCommandsB.push(frame.command);
      }
      t.emitLine("ok");
    });
    let canceledJobIdB: string | null = null;
    const sessionB = new MarlinPrinterSession(
      "ender-slow-g28",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dirB, cancelMacroTimeoutMs: 3000 }),
      () => transportB,
      { onJobCanceled: (_id, jobId) => { canceledJobIdB = jobId; } },
    );
    try {
      await sessionB.startPrint({
        jobId: "job-slow-g28",
        filename: "slow-g28.gcode",
        filePath: gcodeB,
        sha256: await sha256File(gcodeB),
      });
      await waitFor(() => reachedG28);
      await sessionB.cancel();
      assert.equal(m108SentDuringG28, false, "Must NOT inject M108 during G28 motion");
      assert.equal(canceledJobIdB, "job-slow-g28");
      assert.equal(sessionB.getSnapshot().status.state, "idle");
      assert.ok(cancelCommandsB.includes("M104 S0"));
      assert.ok(cancelCommandsB.includes("M84"));
    } finally {
      await sessionB.dispose();
    }
  });

  it("Lote 7A: handles Linux EIO error without close (transitions to offline cleanly without dead-port cancel) and preserves MINTEMP boot error", async () => {
    // 1. EIO emitted via error listener while transport.isOpen() still reports true
    const { dir, filePath: gcode } = await writeTempGcode([
      "G28",
      "G1 X50 Y50 Z0.2 E1 F1500",
      "M104 S0",
    ]);
    let reachedMove = false;
    let writesAfterEio = 0;
    let eioTriggered = false;
    const transport = new FakeMarlinTransport(VALID_DEVICE, 115200, (frame, t) => {
      if (eioTriggered) {
        writesAfterEio += 1;
        return;
      }
      if (frame.command.startsWith("G1 X50")) {
        reachedMove = true;
        return;
      }
      t.emitLine("ok");
    });
    const session = new MarlinPrinterSession(
      "ender-eio",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir }),
      () => transport,
    );
    try {
      await session.startPrint({
        jobId: "job-eio",
        filename: "eio-test.gcode",
        filePath: gcode,
        sha256: await sha256File(gcode),
      });
      await waitFor(() => reachedMove);
      eioTriggered = true;
      // Simulate Linux serialport emitting EIO without immediate close event
      transport.simulateLinuxErrorWithoutClose(new Error("EIO: i/o error, read"));
      await waitFor(() => session.getSnapshot().activeJobId === null, 1500);
      assert.equal(session.getSnapshot().status.state, "offline");
      assert.equal(writesAfterEio, 0, "Must NOT run cancel macro on dead FD after EIO");
      assert.equal(transport.closeCalled, true, "Must close dead transport to prevent FD leak");
    } finally {
      await session.dispose();
    }

    // 2. MINTEMP during boot handshake MUST fail fast with state="error" (not masked as offline timeout)
    let m110Count = 0;
    const transportMintemp = new FakeMarlinTransport(VALID_DEVICE, 115200, (frame, t) => {
      if (frame.command === "M110 N0") {
        m110Count += 1;
        t.emitLine("Error:MINTEMP triggered, system stopped! Heater_ID: 0");
      }
    });
    const sessionMintemp = new MarlinPrinterSession(
      "ender-mintemp",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      () => transportMintemp,
    );
    try {
      await assert.rejects(() => sessionMintemp.ensureConnected(), /MINTEMP/i);
      assert.equal(m110Count, 1, "Must NOT retry M110 N0 after fatal MINTEMP");
      assert.equal(sessionMintemp.getSnapshot().status.state, "error");
      assert.match(sessionMintemp.getSnapshot().status.message ?? "", /MINTEMP/i);
    } finally {
      await sessionMintemp.dispose();
    }
  });

  it("Lote 7C: streams a heavy 'crazy' realistic Ender-3 V2 G-code (M420 S1 non-fatal warning, long UTF-8/paren M486, M117 '*', arcs, G90/G91, pause/resume M84 S0/S120) with zero frame truncations", async () => {
    const crazyLines: string[] = [
      "%",
      ";FLAVOR:Marlin",
      "M140 S60",
      "M104 S205",
      "G90",
      "M82",
      "G28",
      "M420 S1",
      "EXCLUDE_OBJECT_DEFINE NAME=Peça_Gigante_(1).stl POLYGON=[[10,10],[100,10],[100,100],[10,100]]",
      "M486 APeça_Sensor_Ultrassônico_LAPIN_UNIFOR_Laboratorio_v3_(final).stl_id_0_copy_0",
      "M117 Imprimindo * Peça_ação_LAPIN_UNIFOR_muito_longa_com_acentos_e_asterisco",
      "G92 E0",
    ];
    for (let i = 0; i < 300; i += 1) {
      const x = (40 + (i % 100)).toFixed(2);
      const y = (40 + ((i * 3) % 100)).toFixed(2);
      const z = (0.2 + Math.floor(i / 60) * 0.2).toFixed(2);
      crazyLines.push(`G1 X${x} Y${y} Z${z} E${(i * 0.1).toFixed(2)} F2400`);
      if (i % 50 === 0) {
        crazyLines.push("G2 X90 Y90 I5 J0 E0.2 F1800");
        crazyLines.push("G91", "G1 Z0.4 F600", "G1 Z-0.4 F600", "G90", "M82");
      }
    }
    crazyLines.push("M104 S0", "M140 S0", "M106 S0", "M84", "%");

    const { dir, filePath } = await writeTempGcode(crazyLines);
    let m420Seen = false;
    let m486Seen = false;
    let m117Seen = false;
    let excludeSeen = false;
    let pausedAtLine = false;
    const pauseGate: { release: (() => void) | null } = { release: null };
    let completedJobId: string | null = null;
    const transport = new FakeMarlinTransport(VALID_DEVICE, 115200, (frame, t) => {
      if (frame.command === "M420 S1") {
        m420Seen = true;
        // Real stock Ender-3 V2 warning when EEPROM has no bed mesh saved
        t.emitLine("Error:Failed to enable Bed Leveling");
        t.emitLine("ok");
        return;
      }
      if (frame.command.startsWith("M486")) m486Seen = true;
      if (frame.command.startsWith("M117")) m117Seen = true;
      if (frame.command.startsWith("EXCLUDE_OBJECT")) excludeSeen = true;
      if (frame.command.startsWith("G1 X") && t.sentFrames.length > 80 && !pausedAtLine) {
        pausedAtLine = true;
        // Hold this command's ok briefly until test invokes session.pause()
        pauseGate.release = () => t.emitLine("ok");
        return;
      }
      t.emitLine("ok");
    });

    const session = new MarlinPrinterSession(
      "ender-crazy-gcode",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir }),
      () => transport,
      { onJobCompleted: (_id, jobId) => { completedJobId = jobId; } },
    );

    try {
      await session.startPrint({
        jobId: "job-crazy-ender",
        filename: "crazy-ender.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => pausedAtLine, 3000);
      const pausePromise = session.pause();
      pauseGate.release?.();
      await pausePromise;
      assert.equal(session.getSnapshot().status.state, "paused");
      await session.resume();
      await waitFor(() => completedJobId === "job-crazy-ender", 5000);

      assert.equal(m420Seen, true, "M420 S1 must execute without fatal abort");
      assert.equal(m486Seen, true, "Long M486 must be truncated and streamed cleanly");
      assert.equal(m117Seen, true, "M117 with '*' must be sanitized and streamed cleanly");
      assert.equal(excludeSeen, false, "Klipper EXCLUDE_OBJECT_* must be stripped for Marlin");
      assert.equal(
        transport.sentFrames.some((f) => f.truncated),
        false,
        "Zero frames may exceed Marlin 95B MAX_CMD_SIZE buffer",
      );
      const cmds = transport.sentFrames.map((f) => f.command);
      assert.ok(cmds.includes("M84 S0"), "Pause macro must disable stepper timeout (M84 S0)");
      assert.ok(cmds.includes("M84 S120"), "Resume macro must restore stepper timeout (M84 S120)");
    } finally {
      await session.dispose();
    }
  });

  it("T02-03: sets thermalAlert and HEATERS_MAY_BE_ON when watchdog timeout during heating fails M105 zero-target check after orphan ok", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "M109 S210",
      "G1 X20 Y20 Z0.2 F1500",
    ]);

    let m105Probes = 0;
    let m109Seen = false;
    let failedReason: string | null = null;

    const session = new MarlinPrinterSession(
      "ender-t02-03",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 180,
        cancelMacroTimeoutMs: 1200,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28") {
            t.emitLine("T:180.0 /210.0 B:60.0 /60.0");
            t.emitLine("ok");
            return;
          }
          if (frame.command === "M109 S210") {
            m109Seen = true;
            // Wedged inside M109: no ok/busy -> triggers MARLIN_WATCHDOG_TIMEOUT
            return;
          }
          if (frame.command === "M105") {
            m105Probes += 1;
            // Heaters are STILL energized (orphan ok tricked M104/M140)
            t.emitLine("ok T:195.0 /210.0 B:60.0 /60.0");
            return;
          }
          // Orphan/spurious ok responses to M110/M104/M140/M106
          t.emitLine("ok");
        }),
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-t02-03",
        filename: "heat-timeout.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => m109Seen);
      await waitFor(() => failedReason !== null, 3000);

      assert.ok(m105Probes >= 1, "Must probe M105 after watchdog preempts energized heating command");
      assert.match(failedReason!, /^MARLIN_WATCHDOG_TIMEOUT/);
      assert.ok(
        failedReason!.endsWith(" | HEATERS_MAY_BE_ON"),
        `Expected HEATERS_MAY_BE_ON suffix, got: ${failedReason}`,
      );
      assert.ok(failedReason!.length <= 160);

      const snap = session.getSnapshot();
      assert.equal(snap.status.state, "error");
      assert.match(snap.status.message ?? "", /HEATERS_MAY_BE_ON/);
      assert.ok(
        snap.status.temperatures.nozzleTarget > 0,
        "Unconfirmed heater-off must NOT zero nozzleTarget",
      );
    } finally {
      await session.dispose();
    }
  });

  it("T02-02: preserves thermalAlert across failed ensureConnected and targetless T: lines on energized USB disconnect, clearing only on resetError or idle 0/0 telemetry", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "M140 S60",
      "M104 S210",
      "G1 X20 Y20 Z0.2 F1500",
      "G1 X50 Y50 F1500",
    ]);

    let transportIndex = 0;
    let firstTransport!: FakeMarlinTransport;
    let reconnectedTransport!: FakeMarlinTransport;
    let heldMove = false;
    let failedReason: string | null = null;
    const statusSnapshots: Array<{ state: string; message: string | null }> = [];

    const session = new MarlinPrinterSession(
      "ender-t02-02",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) => {
        transportIndex += 1;
        if (transportIndex === 1) {
          firstTransport = new FakeMarlinTransport(dev, baud, (frame, t) => {
            if (frame.command === "M104 S210") {
              t.emitLine("T:205.0 /210.0 B:60.0 /60.0");
              t.emitLine("ok");
              return;
            }
            if (frame.command === "G1 X20 Y20 Z0.2 F1500") {
              heldMove = true;
              return;
            }
            t.emitLine("ok");
          });
          return firstTransport;
        }
        if (transportIndex === 2) {
          // Simulate reconnect failure while cable is still unplugged
          const failing = new FakeMarlinTransport(dev, baud);
          failing.open = async () => {
            throw new Error("ENOENT: /dev/lapin-ender-1");
          };
          return failing;
        }
        reconnectedTransport = new FakeMarlinTransport(dev, baud);
        return reconnectedTransport;
      },
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason = reason;
        },
        onStatusChange: (snap) => {
          statusSnapshots.push({
            state: snap.status.state,
            message: snap.status.message,
          });
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-t02-02",
        filename: "energized-unplug.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => heldMove);

      // Unplug USB while nozzle=210 and bed=60 are energized
      firstTransport.simulateUsbUnplug(new Error("EIO: cable pulled"));
      await waitFor(() => failedReason !== null);

      assert.match(failedReason!, /^SERIAL_IO_ERROR:/);
      assert.ok(failedReason!.endsWith(" | HEATERS_MAY_BE_ON"));
      assert.equal(session.getSnapshot().status.state, "offline");
      assert.match(session.getSnapshot().status.message ?? "", /HEATERS_MAY_BE_ON/);

      // Failed auto-reconnect ensureConnected() MUST NOT erase thermalAlert
      await assert.rejects(() => session.ensureConnected(), /ENOENT/);
      assert.equal(session.getSnapshot().status.state, "offline");
      assert.match(
        session.getSnapshot().status.message ?? "",
        /HEATERS_MAY_BE_ON/,
        "Failed ensureConnected() must not wipe thermalAlert",
      );

      // Successful reconnect without 0/0 telemetry yet MUST hold `error` + thermalAlert
      // so backend print-guard and UI never hide the alert or allow starting a print.
      await session.ensureConnected();
      assert.equal(session.getSnapshot().status.state, "error");
      assert.match(
        session.getSnapshot().status.message ?? "",
        /HEATERS_MAY_BE_ON/,
        "Reconnecting without 0/0 target telemetry must hold error + thermalAlert",
      );

      // Targetless heating report `T:180.50 E:0 W:?` MUST NOT clear thermalAlert
      reconnectedTransport.emitLine("T:180.50 E:0 W:?");
      assert.equal(session.getSnapshot().status.state, "error");
      assert.match(
        session.getSnapshot().status.message ?? "",
        /HEATERS_MAY_BE_ON/,
        "Targetless T: report must NEVER clear thermalAlert",
      );

      // Nozzle 0/0 alone while bedTarget is still 60 MUST NOT clear thermalAlert
      reconnectedTransport.emitLine("T:180.0 /0.0");
      assert.equal(session.getSnapshot().status.state, "error");
      assert.match(
        session.getSnapshot().status.message ?? "",
        /HEATERS_MAY_BE_ON/,
        "Nozzle-only /0 report while bedTarget > 0 must not clear thermalAlert",
      );

      // Explicit 0/0 telemetry for nozzle and bed MUST clear thermalAlert, return to idle, and emit status
      const countBeforeClear = statusSnapshots.length;
      reconnectedTransport.emitLine("T:170.0 /0.0 B:50.0 /0.0");
      assert.equal(session.getSnapshot().status.state, "idle");
      assert.equal(session.getSnapshot().status.message, null);
      assert.ok(statusSnapshots.length > countBeforeClear);
      assert.equal(statusSnapshots.at(-1)?.state, "idle");
      assert.equal(statusSnapshots.at(-1)?.message, null);

      // Idle disconnect while heaters energized MUST set thermalAlert, and resetError() MUST clear it
      reconnectedTransport.emitLine("T:195.0 /200.0 B:55.0 /60.0");
      reconnectedTransport.simulateUsbUnplug();
      assert.equal(session.getSnapshot().status.state, "offline");
      assert.match(session.getSnapshot().status.message ?? "", /HEATERS_MAY_BE_ON/);

      await session.resetError();
      assert.equal(session.getSnapshot().status.state, "idle");
      assert.equal(session.getSnapshot().status.message, null);
    } finally {
      await session.dispose();
    }
  });

  it("T23-03: reports MARLIN_CANCEL_UNCONFIRMED (never canceled) on EIO disconnect mid-cancel-macro after M110 N0 and M104 S0 before M140 S0", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "M140 S60",
      "M104 S210",
      "G1 X30 Y30 Z0.2 F1500",
      "G1 X60 Y60 F1500",
    ]);

    let inCancel = false;
    let releaseMove: (() => void) | null = null;
    let m110ConfirmedInCancel = false;
    let m104ConfirmedInCancel = false;
    let m140DispatchedInCancel = false;
    let canceledCalled = false;
    let failedReason: string | null = null;

    const session = new MarlinPrinterSession(
      "ender-t23-03",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M104 S210") {
            t.emitLine("T:205.0 /210.0 B:60.0 /60.0");
            t.emitLine("ok");
            return;
          }
          if (frame.command === "G1 X30 Y30 Z0.2 F1500") {
            releaseMove = () => t.emitLine("ok");
            return;
          }
          if (inCancel) {
            if (frame.command === "M110 N0") {
              m110ConfirmedInCancel = true;
              t.emitLine("ok");
              return;
            }
            if (frame.command === "M104 S0") {
              m104ConfirmedInCancel = true;
              t.emitLine("ok");
              return;
            }
            if (frame.command === "M140 S0") {
              m140DispatchedInCancel = true;
              t.simulateUsbUnplug(new Error("EIO: serial disconnect before M140 S0"));
              return;
            }
          }
          t.emitLine("ok");
        }),
      {
        onJobCanceled: () => {
          canceledCalled = true;
        },
        onJobFailed: (_p, _j, reason) => {
          failedReason = reason;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-t23-03",
        filename: "mid-cancel-eio.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => releaseMove !== null);

      inCancel = true;
      const cancelP = session.cancel();
      releaseMove!();
      await cancelP;

      assert.equal(m110ConfirmedInCancel, true);
      assert.equal(m104ConfirmedInCancel, true);
      assert.equal(m140DispatchedInCancel, true);
      assert.equal(canceledCalled, false, "Job must NEVER be finalized as canceled when M140 S0 fails");
      assert.match(failedReason ?? "", /MARLIN_CANCEL_UNCONFIRMED/);

      const snap = session.getSnapshot();
      assert.equal(snap.lastTerminalJob?.outcome, "failed");
      assert.equal(snap.status.state, "offline");
      assert.match(snap.status.message ?? "", /MARLIN_CANCEL_UNCONFIRMED/);
      assert.ok(snap.status.temperatures.bedTarget > 0);
    } finally {
      await session.dispose();
    }
  });

  for (const { timing, applyBedOff, expectedTarget } of [
    { timing: "before applying M140 S0", applyBedOff: false, expectedTarget: 60 },
    { timing: "after applying M140 S0 but before ok", applyBedOff: true, expectedTarget: 0 },
  ]) {
    it(`T23-03: keeps cancel unconfirmed across reconnect after EIO ${timing}`, async () => {
      const heldMove = "G1 X30 Y30 Z0.2 F1500";
      const prefix = ["G28", "M140 S60", "M104 S210", "G1 X15 Y15 Z0.2 F1500"];
      const { dir, filePath } = await writeTempGcode([...prefix, heldMove, "G1 X60 Y60 F1500"]);
      const jobId = "job-mid-cancel";
      const board = new SimulatedMarlinBoard();
      const cables: FakeMarlinTransport[] = [];
      const events: string[] = [];
      const terminalStates: string[] = [];
      let releaseMove: (() => void) | undefined;
      let bedTargetAtReceipt: number | undefined;

      const session = new MarlinPrinterSession(
        "ender-mid-cancel",
        VALID_DEVICE,
        115200,
        { bedX: 220, bedY: 220, bedZ: 250 },
        makeTestConfig({
          gcodeBaseDir: dir, dtrSettleMs: 0, commandTimeoutMs: 2000,
          cancelMacroTimeoutMs: 3000, tempPollIntervalMs: 0, statusEmitThrottleMs: 0,
        }),
        (dev, baud) => {
          const cable = new FakeMarlinTransport(dev, baud, (frame, link) => {
            const cmd = board.receive(frame.command, link);
            if (frame.command === heldMove) {
              releaseMove = () => {
                cmd.apply();
                cmd.deliverAck();
              };
              return;
            }
            if (frame.command === "M140 S0") {
              bedTargetAtReceipt = board.temperatures.bedTarget;
              if (applyBedOff) cmd.apply();
              link.simulateUsbUnplug(new Error("EIO: disconnected during bed shutdown"));
              if (applyBedOff) cmd.deliverAck();
              return;
            }
            cmd.apply();
            if (frame.command === "M104 S210") link.emitLine(board.formatTemperatureReport());
            cmd.deliverAck();
          }, /* emitBootOnOpen */ false);
          cables.push(cable);
          return cable;
        },
        {
          onJobFailed: (_printer, id, reason) => events.push(`failed ${id} ${reason}`),
          onJobCanceled: () => events.push("canceled"),
          onJobCompleted: () => events.push("completed"),
          onStatusChange: ({ status, lastTerminalJob }) => {
            if (lastTerminalJob && terminalStates.at(-1) !== status.state) {
              terminalStates.push(status.state);
            }
          },
        },
      );

      const handshake = ["M110 N0", "M115", "M155 S2"];
      const beforeHold = [...handshake, "M110 N0", ...prefix];
      const confirmed = [...beforeHold, heldMove, "M110 N0", "M104 S0"];
      const received = [...confirmed, "M140 S0"];
      const initial = { nozzleCurrent: 192.5, nozzleTarget: 210, bedCurrent: 48.5, bedTarget: 60 };
      const afterDrop = { ...initial, nozzleTarget: 0, bedTarget: expectedTarget };

      function checkBoardHistory(reconnect: string[]) {
        assert.deepEqual(board.received, [...received, ...reconnect]);
        assert.deepEqual(board.applied, [...(applyBedOff ? received : confirmed), ...reconnect]);
        assert.deepEqual(board.confirmed, [...confirmed, ...reconnect]);
        assert.deepEqual([...board.pending], applyBedOff ? [] : [{ command: "M140 S0" }]);
        assert.deepEqual(board.lostResponses, applyBedOff ? ["M140 S0"] : []);
        assert.deepEqual(board.processedMoves, ["G1 X15 Y15 Z0.2 F1500", heldMove]);
      }

      function checkTelemetry(expected: typeof initial, available: boolean) {
        const { status } = session.getSnapshot();
        assert.deepEqual(status.temperatures, expected);
        assert.equal(status.temperaturesAvailable, available);
        assert.equal(status.nozzleTempAvailable, available);
        assert.equal(status.bedTempAvailable, available);
        for (const timestamp of [status.nozzleTempUpdatedAt, status.bedTempUpdatedAt]) {
          if (available) assert.ok(timestamp);
          else assert.equal(timestamp, null);
        }
      }

      function checkFailure(state: "offline" | "error") {
        const { activeJobId, lastTerminalJob, status } = session.getSnapshot();
        assert.equal(activeJobId, null);
        assert.ok(lastTerminalJob);
        assert.equal(lastTerminalJob.jobId, jobId);
        assert.equal(lastTerminalJob.outcome, "failed");
        assert.match(lastTerminalJob.reason ?? "", /^MARLIN_CANCEL_UNCONFIRMED/);
        assert.deepEqual(events, [`failed ${jobId} ${lastTerminalJob.reason}`]);
        assert.equal(status.state, state);
        assert.equal(status.message, lastTerminalJob.reason);
      }

      try {
        await session.startPrint({
          jobId, filename: "mid-cancel.gcode", filePath, sha256: await sha256File(filePath),
        });
        await waitFor(() => releaseMove !== undefined);
        const before = session.getSnapshot();
        assert.equal(before.activeJobId, jobId);
        assert.equal(before.status.state, "printing");
        checkTelemetry(initial, true);
        assert.deepEqual(board.received, [...beforeHold, heldMove]);
        assert.deepEqual(board.applied, beforeHold);
        assert.deepEqual(board.confirmed, beforeHold);
        assert.deepEqual(board.lostResponses, []);
        assert.deepEqual(board.temperatures, initial);
        assert.deepEqual([...board.pending], [{ command: heldMove }]);
        assert.deepEqual(board.processedMoves, ["G1 X15 Y15 Z0.2 F1500"]);

        const cancel = session.cancel();
        releaseMove!();
        await cancel;
        const [dead] = cables;
        assert.ok(dead && !dead.isOpen());
        assert.equal(bedTargetAtReceipt, 60);
        checkBoardHistory([]);
        assert.deepEqual(board.temperatures, afterDrop);
        checkFailure("offline");
        // Without an acknowledgement the daemon still has the previous thermal report.
        checkTelemetry(initial, true);

        await session.ensureConnected();
        const live = cables[1];
        assert.ok(live && live !== dead && live.isOpen());
        checkBoardHistory(handshake);
        assert.deepEqual(board.temperatures, afterDrop);
        checkFailure("error");
        checkTelemetry(initial, false);

        // Split the last CRLF. Only a complete report from the new cable is current.
        board.temperatures.nozzleCurrent = 188.25;
        board.temperatures.bedCurrent = 51.75;
        const fresh = { ...afterDrop, nozzleCurrent: 188.25, bedCurrent: 51.75 };
        live.pushRawChunk(`${board.formatTemperatureReport()}\r`);
        checkTelemetry(initial, false);
        live.pushRawChunk("\n");
        checkTelemetry(fresh, true);
        checkFailure("error");

        // A buffered reply from the old cable must not overwrite the new readings.
        dead.emitLine("ok T:19 /0 B:18 /0");
        dead.simulateUsbUnplug(new Error("EIO: stale disconnect"));
        await assert.rejects(session.resume(), /PRINTER_NOT_PAUSED/);
        checkFailure("error");
        checkTelemetry(fresh, true);
        assert.deepEqual(terminalStates, ["offline", "error"]);
        assert.equal(cables.length, 2);
        assert.deepEqual(dead.sentFrames.map((f) => f.command), received);
        assert.deepEqual(live.sentFrames.map((f) => f.command), handshake);
        assert.ok(cables.every((c) => c.sentFrames.every((f) => f.checksumValid && !f.truncated)));
        checkBoardHistory(handshake);
        assert.deepEqual(board.temperatures, fresh);
      } finally {
        await session.dispose();
      }
    });
  }

  it("T23-04: rejects resume() cleanly on firmware reboot during M190/M109 reheat, clears resuming, and cancels without unhomed XY park", async () => {
    for (const rebootOnCmd of ["M190 S60", "M109 S210"] as const) {
      const { dir, filePath } = await writeTempGcode([
        "G28",
        "G90",
        "M82",
        "M140 S60",
        "M104 S210",
        "G1 X40 Y60 Z1.2 F1800",
        "G1 X80 Y80 F1800",
      ]);

      let transport!: FakeMarlinTransport;
      let releaseMove: (() => void) | null = null;
      let inResume = false;
      let rebooted = false;
      let countAtReboot = 0;
      const events: string[] = [];

      const session = new MarlinPrinterSession(
        `ender-t23-04-${rebootOnCmd.slice(0, 4).toLowerCase()}`,
        VALID_DEVICE,
        115200,
        { bedX: 220, bedY: 220, bedZ: 250 },
        makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 2000 }),
        (dev, baud) => {
          transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
            if (frame.command === "G28") {
              t.emitLine("T:210.0 /210.0 B:60.0 /60.0");
              t.emitLine("ok");
              return;
            }
            if (frame.command === "G1 X40 Y60 Z1.2 F1800") {
              releaseMove = () => t.emitLine("ok");
              return;
            }
            if (inResume && frame.command === rebootOnCmd && !rebooted) {
              rebooted = true;
              countAtReboot = t.sentFrames.length;
              t.emitLine("start");
              t.emitLine("echo:Marlin 2.1.2");
              return;
            }
            if (rebooted && frame.command === "M105") {
              t.emitLine("ok T:165.0 /0.0 B:50.0 /0.0");
              return;
            }
            t.emitLine("ok");
          });
          return transport;
        },
        {
          onJobCompleted: () => events.push("completed"),
          onJobFailed: (_p, _j, reason) => events.push(`failed:${reason}`),
        },
      );

      try {
        await session.startPrint({
          jobId: `job-t23-04-${rebootOnCmd.slice(0, 4).toLowerCase()}`,
          filename: "resume-reboot.gcode",
          filePath,
          sha256: await sha256File(filePath),
        });
        await waitFor(() => releaseMove !== null);

        const pauseP = session.pause();
        releaseMove!();
        await pauseP;
        assert.equal(session.getSnapshot().status.state, "paused");

        // Simulate HOTEND_IDLE_TIMEOUT cooling both bed and nozzle so resume() emits M190 S60 + M109 S210
        transport.emitLine("T:140.0 /0.0 B:42.0 /0.0");
        inResume = true;

        let resumeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await assert.rejects(
            () =>
              Promise.race([
                session.resume(),
                new Promise<never>((_r, reject) => {
                  resumeTimer = setTimeout(
                    () => reject(new Error(`resume() hung on reboot during ${rebootOnCmd}`)),
                    2000,
                  );
                }),
              ]),
            /MARLIN_UNEXPECTED_REBOOT/,
          );
        } finally {
          if (resumeTimer !== undefined) clearTimeout(resumeTimer);
        }

        await waitFor(() => events.length >= 1, 2000);
        assert.equal(rebooted, true);
        assert.equal(events.length, 1);
        assert.match(events[0]!, /^failed:MARLIN_FATAL_ERROR: MARLIN_UNEXPECTED_REBOOT/);
        assert.equal(session.hasActiveJob(), false);
        assert.equal(session.getSnapshot().status.state, "error");
        assert.equal(session.getSnapshot().lastTerminalJob?.outcome, "failed");

        // `resuming` flag must be cleared (no lingering PRINTER_RESUMING / hung state)
        await assert.rejects(() => session.pause(), /NO_ACTIVE_JOB/);
        await assert.rejects(() => session.resume(), /PRINTER_NOT_PAUSED/);

        const cmdsAfterReboot = transport.sentFrames
          .slice(countAtReboot)
          .map((f) => f.command);
        assert.ok(cmdsAfterReboot.includes("M104 S0"));
        assert.ok(cmdsAfterReboot.includes("M140 S0"));
        assert.ok(cmdsAfterReboot.includes("M106 S0"));
        assert.ok(cmdsAfterReboot.includes("M84"));
        assert.equal(
          cmdsAfterReboot.includes("G1 X0 Y200 F3000"),
          false,
          `Must NOT send unhomed XY park after reboot during ${rebootOnCmd}`,
        );
        assert.equal(
          cmdsAfterReboot.includes("G1 X40 Y60 F3000"),
          false,
          `Must NOT continue XY resume restore after reboot during ${rebootOnCmd}`,
        );
        assert.equal(
          cmdsAfterReboot.includes("G1 X80 Y80 F1800"),
          false,
          `Must NOT stream remaining G-code after reboot during ${rebootOnCmd}`,
        );
      } finally {
        await session.dispose();
      }
    }
  });

  it("C01: verifies M105 zero-targets right after M104/M140/M106 S0 before slow park/M84 and retries M105 timeouts while port stays open", async () => {
    // Case 1: Sequential Marlin transport with 210 C hotend + 60 C bed, Resend limit abort,
    // and M84 blocking longer than perCommandTimeoutMs (simulating planner.synchronize()).
    const { dir: dir1, filePath: filePath1 } = await writeTempGcode([
      "G28",
      "M140 S60",
      "M104 S210",
      "G1 X30 Y30 Z0.2 F1500",
      "G1 X60 Y60 F1500",
    ]);

    let nozzleTarget1 = 0;
    let bedTarget1 = 0;
    let resendAbortActive = false;
    const cancelCommands1: string[] = [];
    const pendingTimers: ReturnType<typeof setTimeout>[] = [];
    let failedReason1: string | null = null;

    // Strict FIFO queue modeling Marlin's sequential command planner (M84 blocks subsequent commands).
    let serialChain = Promise.resolve();
    const enqueueSequential = (fn: () => Promise<void> | void): void => {
      serialChain = serialChain.then(fn);
    };

    const session1 = new MarlinPrinterSession(
      "ender-c01-slow-m84",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir1,
        commandTimeoutMs: 1500,
        cancelMacroTimeoutMs: 1200,
        maxResendRetriesPerLine: 2,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          enqueueSequential(async () => {
            if (!t.isOpen()) return;
            if (frame.command === "M140 S60") {
              bedTarget1 = 60;
              t.emitLine("T:195.0 /0.0 B:58.0 /60.0");
              t.emitLine("ok");
              return;
            }
            if (frame.command === "M104 S210") {
              nozzleTarget1 = 210;
              t.emitLine("T:210.0 /210.0 B:60.0 /60.0");
              t.emitLine("ok");
              return;
            }
            if (frame.command === "G1 X30 Y30 Z0.2 F1500") {
              resendAbortActive = true;
              t.emitLine(
                `Error:checksum mismatch, Last Line: ${Math.max(0, (frame.lineNumber ?? 1) - 1)}`,
              );
              t.emitLine(`Resend: ${frame.lineNumber ?? 1}`);
              t.emitLine("ok");
              return;
            }

            if (resendAbortActive) {
              cancelCommands1.push(frame.command);
            }
            if (frame.command === "M104 S0") {
              nozzleTarget1 = 0;
              t.emitLine("ok");
              return;
            }
            if (frame.command === "M140 S0") {
              bedTarget1 = 0;
              t.emitLine("ok");
              return;
            }
            if (frame.command === "M105") {
              t.emitLine(
                `ok T:210.0 /${nozzleTarget1}.0 B:60.0 /${bedTarget1}.0`,
              );
              return;
            }
            if (frame.command === "M84") {
              // Simulate planner.synchronize() exceeding perCommandTimeoutMs (~109ms)
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 350);
                pendingTimers.push(timer);
              });
              if (t.isOpen()) {
                t.emitLine("ok");
              }
              return;
            }
            t.emitLine("ok");
          });
        }),
      {
        onJobFailed: (_p, _j, reason) => {
          failedReason1 = reason;
        },
      },
    );

    try {
      await session1.startPrint({
        jobId: "job-c01-slow-m84",
        filename: "slow-m84.gcode",
        filePath: filePath1,
        sha256: await sha256File(filePath1),
      });
      await waitFor(() => failedReason1 !== null, 4000);

      assert.match(failedReason1!, /^MARLIN_RESEND_LIMIT_EXCEEDED:/);
      assert.equal(
        failedReason1!.includes("HEATERS_MAY_BE_ON"),
        false,
        `Slow M84 must not trigger false HEATERS_MAY_BE_ON when M105 already confirmed 0/0: ${failedReason1}`,
      );

      const m106Idx = cancelCommands1.indexOf("M106 S0");
      const m105Idx = cancelCommands1.indexOf("M105");
      const g91Idx = cancelCommands1.indexOf("G91");
      const m84Idx = cancelCommands1.indexOf("M84");
      assert.ok(m106Idx >= 0, "Cancel macro must run M106 S0");
      assert.ok(m105Idx > m106Idx, "M105 check must run immediately after M104/M140/M106 S0");
      assert.ok(g91Idx > m105Idx, "G91/park must run AFTER M105 confirms 0/0");
      assert.ok(m84Idx > m105Idx, "M84 must run AFTER M105 confirms 0/0");

      const snap1 = session1.getSnapshot();
      assert.equal(snap1.status.temperatures.nozzleTarget, 0);
      assert.equal(snap1.status.temperatures.bedTarget, 0);
      assert.equal(
        (snap1.status.message ?? "").includes("HEATERS_MAY_BE_ON"),
        false,
      );
    } finally {
      for (const timer of pendingTimers) clearTimeout(timer);
      await session1.dispose();
    }

    // Case 2: First M105 probe times out transiently while port remains open;
    // second M105 probe confirms 0/0 instead of bailing out on first catch.
    const { dir: dir2, filePath: filePath2 } = await writeTempGcode([
      "G28",
      "M140 S60",
      "M109 S210",
      "G1 X20 Y20 Z0.2 F1500",
    ]);

    let reachedM109 = false;
    let m105Attempts = 0;
    let canceledJobId2: string | null = null;
    let failedReason2: string | null = null;

    const session2 = new MarlinPrinterSession(
      "ender-c01-m105-retry",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir2,
        commandTimeoutMs: 1500,
        cancelMacroTimeoutMs: 1500,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M108") return;
          if (frame.command === "M140 S60") {
            t.emitLine("T:195.0 /210.0 B:60.0 /60.0");
            t.emitLine("ok");
            return;
          }
          if (frame.command === "M109 S210") {
            reachedM109 = true;
            return; // wedged -> cancel() preempts
          }
          if (frame.command === "M105") {
            m105Attempts += 1;
            if (m105Attempts === 1) {
              // Drop 1st M105 response so probe #1 times out while port stays open
              return;
            }
            t.emitLine("ok T:205.0 /0.0 B:59.0 /0.0");
            return;
          }
          t.emitLine("ok");
        }),
      {
        onJobCanceled: (_p, jobId) => {
          canceledJobId2 = jobId;
        },
        onJobFailed: (_p, _j, reason) => {
          failedReason2 = reason;
        },
      },
    );

    try {
      await session2.startPrint({
        jobId: "job-c01-m105-retry",
        filename: "m105-retry.gcode",
        filePath: filePath2,
        sha256: await sha256File(filePath2),
      });
      await waitFor(() => reachedM109);
      await session2.cancel();

      assert.equal(m105Attempts, 2, "Must retry M105 after a single transient timeout");
      assert.equal(failedReason2, null, `Unexpected failure: ${failedReason2}`);
      assert.equal(canceledJobId2, "job-c01-m105-retry");
      assert.equal(session2.getSnapshot().status.state, "idle");
    } finally {
      await session2.dispose();
    }

    // Case 3: Strict LastN+1 firmware rejects 1st M105 with checksum mismatch (MARLIN_PROTOCOL_REJECTED);
    // probe loop must re-sync M110 N0 so the 2nd M105 succeeds instead of failing on LastN+1 mismatch.
    const { dir: dir3, filePath: filePath3 } = await writeTempGcode([
      "G28",
      "M140 S60",
      "M109 S210",
      "G1 X20 Y20 Z0.2 F1500",
    ]);

    let reachedM109Case3 = false;
    let strictLastN = 0;
    let m105ChecksumAttempts = 0;
    let canceledJobId3: string | null = null;
    let failedReason3: string | null = null;

    const session3 = new MarlinPrinterSession(
      "ender-c01-m105-lastn",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir3,
        commandTimeoutMs: 1500,
        cancelMacroTimeoutMs: 1500,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M108") return;
          if (frame.command === "M110 N0") {
            strictLastN = 0;
            t.emitLine("ok");
            return;
          }
          if (frame.lineNumber !== null && frame.lineNumber !== strictLastN + 1) {
            t.emitLine(
              `Error:Line Number is not Last Line Number+1, Last Line: ${strictLastN}`,
            );
            t.emitLine(`Resend: ${strictLastN + 1}`);
            t.emitLine("ok");
            return;
          }
          if (frame.command === "M105" && reachedM109Case3) {
            m105ChecksumAttempts += 1;
            if (m105ChecksumAttempts === 1) {
              // Simulate checksum corruption on 1st M105 without advancing firmware LastN
              t.emitLine(`Error:checksum mismatch, Last Line: ${strictLastN}`);
              t.emitLine(`Resend: ${strictLastN + 1}`);
              t.emitLine("ok");
              return;
            }
            if (frame.lineNumber !== null) strictLastN = frame.lineNumber;
            t.emitLine("ok T:205.0 /0.0 B:59.0 /0.0");
            return;
          }
          if (frame.lineNumber !== null) strictLastN = frame.lineNumber;
          if (frame.command === "M140 S60") {
            t.emitLine("T:195.0 /210.0 B:60.0 /60.0");
            t.emitLine("ok");
            return;
          }
          if (frame.command === "M109 S210") {
            reachedM109Case3 = true;
            return;
          }
          t.emitLine("ok");
        }),
      {
        onJobCanceled: (_p, jobId) => {
          canceledJobId3 = jobId;
        },
        onJobFailed: (_p, _j, reason) => {
          failedReason3 = reason;
        },
      },
    );

    try {
      await session3.startPrint({
        jobId: "job-c01-m105-lastn",
        filename: "m105-lastn.gcode",
        filePath: filePath3,
        sha256: await sha256File(filePath3),
      });
      await waitFor(() => reachedM109Case3);
      await session3.cancel();

      assert.equal(
        m105ChecksumAttempts,
        2,
        "Must re-sync M110 N0 after MARLIN_PROTOCOL_REJECTED on 1st M105 so 2nd probe passes LastN+1 check",
      );
      assert.equal(failedReason3, null, `Unexpected failure: ${failedReason3}`);
      assert.equal(canceledJobId3, "job-c01-m105-lastn");
      assert.equal(session3.getSnapshot().status.state, "idle");
    } finally {
      await session3.dispose();
    }
  });

  it("I02: tracks glued params (G1 X100Y100Z200, G1X..., M104S210, G001 X+100 Y.5) accurately across pause/resume and HOTEND_IDLE_TIMEOUT", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "M140S60",
      "M104S210",
      "G001 X+40 Y.5 Z20 F1800",
      "G1X100Y100Z200",
      "G1 X120 Y120 Z200",
      "M84",
    ]);

    let transport!: FakeMarlinTransport;
    let pauseRequested = false;
    let pausePromise: Promise<void> | null = null;
    let completedJobId: string | null = null;

    const session = new MarlinPrinterSession(
      "ender-i02",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28") {
            // Current nozzle temp only (no `/target`), so nozzleTarget=210 and bedTarget=60
            // MUST come from parsing `M104S210` and `M140S60` directly!
            t.emitLine("T:210.00 E:0 B:60.00");
          }
          if (frame.command === "G1X100Y100Z200" && !pauseRequested) {
            pauseRequested = true;
            // Emit ok and request pause immediately so pause runs right after G1X100Y100Z200
            pausePromise = session.pause();
          }
          t.emitLine("ok");
        });
        return transport;
      },
      {
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-i02",
        filename: "glued.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => pausePromise !== null);
      await pausePromise!;
      assert.equal(session.getSnapshot().status.state, "paused");

      // Simulate HOTEND_IDLE_TIMEOUT during pause to verify M104S210 / M140S60 targets were tracked!
      transport.simulateHotendIdleTimeout(55, 35);

      const countBeforeResume = transport.sentFrames.length;
      await session.resume();
      await waitFor(() => completedJobId === "job-i02");

      const resumeCmds = transport.sentFrames
        .slice(countBeforeResume)
        .map((f) => f.command);
      assert.ok(
        resumeCmds.includes("M190 S60"),
        `M140S60 target must trigger M190 S60 reheat on resume, got: ${JSON.stringify(resumeCmds)}`,
      );
      assert.ok(
        resumeCmds.includes("M109 S210"),
        `M104S210 target must trigger M109 S210 reheat on resume, got: ${JSON.stringify(resumeCmds)}`,
      );
      assert.ok(
        resumeCmds.includes("G1 X100 Y100 F3000"),
        `Resume must return to X100 Y100 (not Y0), got: ${JSON.stringify(resumeCmds)}`,
      );
      assert.ok(
        resumeCmds.includes("G1 Z200 F600"),
        `Resume must return to Z200 (not Z0), got: ${JSON.stringify(resumeCmds)}`,
      );
      assert.ok(
        resumeCmds.includes("G1 F1800"),
        `G001 X+40 Y.5 Z20 F1800 feedrate must be restored on resume, got: ${JSON.stringify(resumeCmds)}`,
      );
    } finally {
      await session.dispose();
    }

    // Subcase 2: Leading-zero + signed + leading-dot params (`G001 X+40 Y.5 Z12.5`) followed by pause/resume
    const { dir: dir1b, filePath: file1b } = await writeTempGcode([
      "G28",
      "G001 X+40 Y.5 Z12.5 F1500",
      "G1 X50 Y50 Z12.5",
      "M84",
    ]);

    let transport1b!: FakeMarlinTransport;
    let pause1b: Promise<void> | null = null;
    let completed1b: string | null = null;

    const session1b = new MarlinPrinterSession(
      "ender-i02-signed",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir1b, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport1b = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G001 X+40 Y.5 Z12.5 F1500" && !pause1b) {
            pause1b = session1b.pause();
          }
          t.emitLine("ok");
        });
        return transport1b;
      },
      { onJobCompleted: (_p, id) => { completed1b = id; } },
    );

    try {
      await session1b.startPrint({
        jobId: "job-i02-signed",
        filename: "signed.gcode",
        filePath: file1b,
        sha256: await sha256File(file1b),
      });
      await waitFor(() => pause1b !== null);
      await pause1b!;
      const beforeResume1b = transport1b.sentFrames.length;
      await session1b.resume();
      await waitFor(() => completed1b === "job-i02-signed");

      const resumeCmds1b = transport1b.sentFrames
        .slice(beforeResume1b)
        .map((f) => f.command);
      assert.ok(
        resumeCmds1b.includes("G1 X40 Y0.5 F3000"),
        `G001 X+40 Y.5 must resume at X40 Y0.5, got: ${JSON.stringify(resumeCmds1b)}`,
      );
      assert.ok(
        resumeCmds1b.includes("G1 Z12.5 F600"),
        `G001 X+40 Y.5 Z12.5 must resume at Z12.5, got: ${JSON.stringify(resumeCmds1b)}`,
      );
    } finally {
      await session1b.dispose();
    }
  });

  it("I03: preserves known coordinates on G28 O, zeros only X/Y on G28 XY, and fails closed on partial-trust G28 O", async () => {
    // Case 1: G28 -> G1 X100 Y100 Z200 -> G28 O -> pause/resume must keep (100, 100, 200)
    const { dir: dir1, filePath: file1 } = await writeTempGcode([
      "G28",
      "G1 X100 Y100 Z200 F1800",
      "G28 O",
      "G1 X120 Y120 Z200",
      "M84",
    ]);

    let transport1!: FakeMarlinTransport;
    let pausePromise1: Promise<void> | null = null;
    let completed1: string | null = null;

    const session1 = new MarlinPrinterSession(
      "ender-i03-o",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir1, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport1 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28 O" && !pausePromise1) {
            pausePromise1 = session1.pause();
          }
          t.emitLine("ok");
        });
        return transport1;
      },
      { onJobCompleted: (_p, id) => { completed1 = id; } },
    );

    try {
      await session1.startPrint({
        jobId: "job-i03-o",
        filename: "g28-o.gcode",
        filePath: file1,
        sha256: await sha256File(file1),
      });
      await waitFor(() => pausePromise1 !== null);
      await pausePromise1!;
      const beforeResume1 = transport1.sentFrames.length;
      await session1.resume();
      await waitFor(() => completed1 === "job-i03-o");

      const resumeCmds1 = transport1.sentFrames
        .slice(beforeResume1)
        .map((f) => f.command);
      assert.ok(
        resumeCmds1.includes("G1 X100 Y100 F3000"),
        `G28 O must preserve X100 Y100, got: ${JSON.stringify(resumeCmds1)}`,
      );
      assert.ok(
        resumeCmds1.includes("G1 Z200 F600"),
        `G28 O must preserve Z200, got: ${JSON.stringify(resumeCmds1)}`,
      );
    } finally {
      await session1.dispose();
    }

    // Case 2: G28 -> G1 X100 Y100 Z245 -> G28 XY -> pause/resume zeroes X/Y but preserves Z245 (lift clamped to 5mm)
    const { dir: dir2, filePath: file2 } = await writeTempGcode([
      "G28",
      "G1 X100 Y100 Z245 F1800",
      "G28 XY",
      "G1 X50 Y50 Z245",
      "M84",
    ]);

    let transport2!: FakeMarlinTransport;
    let pausePromise2: Promise<void> | null = null;
    let completed2: string | null = null;
    let countAtG28Xy = 0;

    const session2 = new MarlinPrinterSession(
      "ender-i03-xy",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir2, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport2 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28 XY" && !pausePromise2) {
            countAtG28Xy = t.sentFrames.length;
            pausePromise2 = session2.pause();
          }
          t.emitLine("ok");
        });
        return transport2;
      },
      { onJobCompleted: (_p, id) => { completed2 = id; } },
    );

    try {
      await session2.startPrint({
        jobId: "job-i03-xy",
        filename: "g28-xy.gcode",
        filePath: file2,
        sha256: await sha256File(file2),
      });
      await waitFor(() => pausePromise2 !== null);
      await pausePromise2!;
      const pauseCmds2 = transport2.sentFrames
        .slice(countAtG28Xy)
        .map((f) => f.command);
      assert.ok(
        pauseCmds2.includes("G1 Z5 F600"),
        `G28 XY must preserve Z245 so pause lift clamps to 5mm, got: ${JSON.stringify(pauseCmds2)}`,
      );

      const beforeResume2 = transport2.sentFrames.length;
      await session2.resume();
      await waitFor(() => completed2 === "job-i03-xy");

      const resumeCmds2 = transport2.sentFrames
        .slice(beforeResume2)
        .map((f) => f.command);
      assert.ok(
        resumeCmds2.includes("G1 X0 Y0 F3000"),
        `G28 XY must zero X/Y to 0,0, got: ${JSON.stringify(resumeCmds2)}`,
      );
      assert.ok(
        resumeCmds2.includes("G1 Z245 F600"),
        `G28 XY must preserve Z245 on resume, got: ${JSON.stringify(resumeCmds2)}`,
      );
    } finally {
      await session2.dispose();
    }

    // Case 3: Partial trust (G28 XY -> G1 X100 Y100 -> G28 O while Z is unhomed) -> must invalidate ambiguous XY
    const { dir: dir3, filePath: file3 } = await writeTempGcode([
      "G28 XY",
      "G1 X100 Y100 F1800",
      "G28 O",
      "G1 X50 Y50 Z10",
      "M84",
    ]);

    let transport3!: FakeMarlinTransport;
    let pausePromise3: Promise<void> | null = null;
    let completed3: string | null = null;
    let countAtPartialG28O = 0;

    const session3 = new MarlinPrinterSession(
      "ender-i03-partial",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir3, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport3 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28 O" && !pausePromise3) {
            countAtPartialG28O = t.sentFrames.length;
            pausePromise3 = session3.pause();
          }
          t.emitLine("ok");
        });
        return transport3;
      },
      { onJobCompleted: (_p, id) => { completed3 = id; } },
    );

    try {
      await session3.startPrint({
        jobId: "job-i03-partial",
        filename: "g28-o-partial.gcode",
        filePath: file3,
        sha256: await sha256File(file3),
      });
      await waitFor(() => pausePromise3 !== null);
      await pausePromise3!;
      const pauseCmds3 = transport3.sentFrames
        .slice(countAtPartialG28O)
        .map((f) => f.command);
      assert.equal(
        pauseCmds3.includes("G1 X0 Y0 F3000"),
        false,
        `Partial-trust G28 O must not park XY when post-home XY position is ambiguous, got: ${JSON.stringify(pauseCmds3)}`,
      );
      const beforeResume3 = transport3.sentFrames.length;
      await session3.resume();
      await waitFor(() => completed3 === "job-i03-partial");

      const resumeCmds3 = transport3.sentFrames
        .slice(beforeResume3)
        .map((f) => f.command);
      assert.equal(
        resumeCmds3.includes("G1 X100 Y100 F3000"),
        false,
        `Partial-trust G28 O must not blindly return to stale X100 Y100, got: ${JSON.stringify(resumeCmds3)}`,
      );
    } finally {
      await session3.dispose();
    }

    // Case 4: Partial trust followed by second G28 O (G28 XY -> G1 X100 Y100 -> G28 O -> G28 O)
    // Must keep homedX/homedY = true so 2nd G28 O is no-op and does NOT fabricate lastX=0/lastY=0!
    const { dir: dir4, filePath: file4 } = await writeTempGcode([
      "G28 XY",
      "G1 X100 Y100 F1800",
      "G28 O",
      "G28 O",
      "G1 X50 Y50 Z10",
      "M84",
    ]);

    let transport4!: FakeMarlinTransport;
    let g28OCount4 = 0;
    let pausePromise4: Promise<void> | null = null;
    let completed4: string | null = null;
    let countAtSecondG28O = 0;

    const session4 = new MarlinPrinterSession(
      "ender-i03-double-o",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir4, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport4 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28 O") {
            g28OCount4 += 1;
            if (g28OCount4 === 2 && !pausePromise4) {
              countAtSecondG28O = t.sentFrames.length;
              pausePromise4 = session4.pause();
            }
          }
          t.emitLine("ok");
        });
        return transport4;
      },
      { onJobCompleted: (_p, id) => { completed4 = id; } },
    );

    try {
      await session4.startPrint({
        jobId: "job-i03-double-o",
        filename: "g28-o-double.gcode",
        filePath: file4,
        sha256: await sha256File(file4),
      });
      await waitFor(() => pausePromise4 !== null);
      await pausePromise4!;
      const pauseCmds4 = transport4.sentFrames
        .slice(countAtSecondG28O)
        .map((f) => f.command);
      assert.equal(
        pauseCmds4.includes("G1 X0 Y0 F3000"),
        false,
        `2nd G28 O must NOT fabricate X0 Y0 and park XY, got: ${JSON.stringify(pauseCmds4)}`,
      );
      await session4.resume();
      await waitFor(() => completed4 === "job-i03-double-o");
    } finally {
      await session4.dispose();
    }

    // Case 5: Partial trust G28 O over homed Z with live G92 Z offset (G28 Z -> G1 Z245 -> G92 Z5 -> G28 O -> G1 X50 Y50 Z6)
    // Must NEVER silently clear offsetZ to 0 (which would think Z=6 instead of 246 and crash top-stop on pause)!
    const { dir: dir5, filePath: file5 } = await writeTempGcode([
      "G28 Z",
      "G1 Z245 F600",
      "G92 Z5",
      "G28 O",
      "G1 X50 Y50 Z6 F1800",
      "G1 X60 Y60 Z6",
      "M84",
    ]);

    let transport5!: FakeMarlinTransport;
    let pausePromise5: Promise<void> | null = null;
    let completed5: string | null = null;
    let countAtMove5 = 0;

    const session5 = new MarlinPrinterSession(
      "ender-i03-z-offset",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir5, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport5 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X50 Y50 Z6 F1800" && !pausePromise5) {
            countAtMove5 = t.sentFrames.length;
            pausePromise5 = session5.pause();
          }
          t.emitLine("ok");
        });
        return transport5;
      },
      { onJobCompleted: (_p, id) => { completed5 = id; } },
    );

    try {
      await session5.startPrint({
        jobId: "job-i03-z-offset",
        filename: "g28-o-z-offset.gcode",
        filePath: file5,
        sha256: await sha256File(file5),
      });
      await waitFor(() => pausePromise5 !== null);
      await pausePromise5!;
      const pauseCmds5 = transport5.sentFrames
        .slice(countAtMove5)
        .map((f) => f.command);
      assert.equal(
        pauseCmds5.some((c) => c.startsWith("G1 Z")),
        false,
        `Partial-trust G28 O over G92 Z offset must keep offsetZ unknown (no blind Z10 top crash), got: ${JSON.stringify(pauseCmds5)}`,
      );
      await session5.resume();
      await waitFor(() => completed5 === "job-i03-z-offset");
    } finally {
      await session5.dispose();
    }

    // Case 6 (Lote A5 I03): Job starts directly with `G28 O` without prior homing seen by daemon
    // (simulating a printer already physically homed at Z=248 from a prior job/LCD).
    // Daemon MUST NOT fabricate homedZ=true / lastZ=0 — pause/resume/cancel must NEVER send G1 Z10 or G1 Z0!
    const { dir: dir6, filePath: file6 } = await writeTempGcode([
      "G28 O",
      "G1 X50 Y50 F1800",
      "M84",
    ]);

    let transport6!: FakeMarlinTransport;
    let pausePromise6: Promise<void> | null = null;
    let completed6: string | null = null;
    let countAtG28O6 = 0;

    const session6 = new MarlinPrinterSession(
      "ender-i03-untrusted-first-o",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir6, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport6 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28 O" && !pausePromise6) {
            countAtG28O6 = t.sentFrames.length;
            pausePromise6 = session6.pause();
          }
          t.emitLine("ok");
        });
        return transport6;
      },
      { onJobCompleted: (_p, id) => { completed6 = id; } },
    );

    try {
      await session6.startPrint({
        jobId: "job-i03-untrusted-first-o",
        filename: "g28-o-first.gcode",
        filePath: file6,
        sha256: await sha256File(file6),
      });
      await waitFor(() => pausePromise6 !== null);
      await pausePromise6!;

      const pauseCmds6 = transport6.sentFrames
        .slice(countAtG28O6)
        .map((f) => f.command);
      assert.equal(
        pauseCmds6.some((c) => /^G1\s+Z/i.test(c)),
        false,
        `Initial untrusted G28 O must NOT fabricate Z=0 or send blind Z-lift (e.g. G1 Z10), got: ${JSON.stringify(pauseCmds6)}`,
      );
      assert.equal(
        pauseCmds6.includes("G1 X0 Y0 F3000"),
        false,
        `Initial untrusted G28 O must NOT fabricate X/Y=0 and park XY, got: ${JSON.stringify(pauseCmds6)}`,
      );

      const beforeResume6 = transport6.sentFrames.length;
      await session6.resume();
      await waitFor(() => completed6 === "job-i03-untrusted-first-o");

      const resumeCmds6 = transport6.sentFrames
        .slice(beforeResume6)
        .map((f) => f.command);
      assert.equal(
        resumeCmds6.some((c) => /^G1\s+Z/i.test(c)),
        false,
        `Resume after initial untrusted G28 O must NEVER send G1 Z0 through the part, got: ${JSON.stringify(resumeCmds6)}`,
      );
    } finally {
      await session6.dispose();
    }
  });

  it("R04: tracks G92 X/Y/Z and bare G92 physical offsets across pause, resume, and cancel", async () => {
    // Case 1: G1 X100 Y100 Z20 -> G92 X-50 Y-50 -> G92 Z5 -> pause/resume returns to exact physical (100, 100, 20)
    const { dir: dir1, filePath: file1 } = await writeTempGcode([
      "G28",
      "G1 X100 Y100 Z20 F1800",
      "G92 X-50 Y-50",
      "G92 Z5",
      "G1 X-40 Y-40 Z5",
      "M84",
    ]);

    let transport1!: FakeMarlinTransport;
    let pausePromise1: Promise<void> | null = null;
    let completed1: string | null = null;
    let countAtG92Z = 0;

    const session1 = new MarlinPrinterSession(
      "ender-r04-pos",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir1, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport1 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G92 Z5" && !pausePromise1) {
            countAtG92Z = t.sentFrames.length;
            pausePromise1 = session1.pause();
          }
          t.emitLine("ok");
        });
        return transport1;
      },
      { onJobCompleted: (_p, id) => { completed1 = id; } },
    );

    try {
      await session1.startPrint({
        jobId: "job-r04-pos",
        filename: "g92-offset.gcode",
        filePath: file1,
        sha256: await sha256File(file1),
      });
      await waitFor(() => pausePromise1 !== null);
      await pausePromise1!;

      const pauseCmds1 = transport1.sentFrames
        .slice(countAtG92Z)
        .map((f) => f.command);
      // Physical origin (0,0) under offset (+150,+150) is logical (-150,-150)
      assert.ok(
        pauseCmds1.includes("G1 X-150 Y-150 F3000"),
        `Pause park under G92 X-50 Y-50 must target logical X-150 Y-150 (physical 0,0), got: ${JSON.stringify(pauseCmds1)}`,
      );

      const beforeResume1 = transport1.sentFrames.length;
      await session1.resume();
      await waitFor(() => completed1 === "job-r04-pos");

      const resumeCmds1 = transport1.sentFrames
        .slice(beforeResume1)
        .map((f) => f.command);
      // Physical (100,100,20) under offset (+150,+150,+15) is logical (-50,-50,5)
      assert.ok(
        resumeCmds1.includes("G1 X-50 Y-50 F3000"),
        `Resume must return to logical X-50 Y-50 (physical 100,100), got: ${JSON.stringify(resumeCmds1)}`,
      );
      assert.ok(
        resumeCmds1.includes("G1 Z5 F600"),
        `Resume must return to logical Z5 (physical 20), got: ${JSON.stringify(resumeCmds1)}`,
      );
    } finally {
      await session1.dispose();
    }

    // Case 2: Explicit G92 X0 Y0 Z0 near Z top (physical 100,100,245 -> logical 0,0,0, offset 100,100,245)
    const { dir: dir2, filePath: file2 } = await writeTempGcode([
      "G28",
      "G1 X100 Y100 Z245 F1800",
      "G92 X0 Y0 Z0",
      "G1 X5 Y5 Z0",
      "M84",
    ]);

    let transport2!: FakeMarlinTransport;
    let pausePromise2: Promise<void> | null = null;
    let completed2: string | null = null;
    let countAtZeroG92 = 0;

    const session2 = new MarlinPrinterSession(
      "ender-r04-zero",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir2, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport2 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G92 X0 Y0 Z0" && !pausePromise2) {
            countAtZeroG92 = t.sentFrames.length;
            pausePromise2 = session2.pause();
          }
          t.emitLine("ok");
        });
        return transport2;
      },
      { onJobCompleted: (_p, id) => { completed2 = id; } },
    );

    try {
      await session2.startPrint({
        jobId: "job-r04-zero",
        filename: "g92-zero.gcode",
        filePath: file2,
        sha256: await sha256File(file2),
      });
      await waitFor(() => pausePromise2 !== null);
      await pausePromise2!;

      const pauseCmds2 = transport2.sentFrames
        .slice(countAtZeroG92)
        .map((f) => f.command);
      assert.ok(
        pauseCmds2.includes("G1 Z5 F600"),
        `G92 X0 Y0 Z0 at physical Z245 must clamp pause Z-lift to 5mm, got: ${JSON.stringify(pauseCmds2)}`,
      );
      assert.ok(
        pauseCmds2.includes("G1 X-100 Y-100 F3000"),
        `G92 X0 Y0 Z0 at physical X100 Y100 must park at logical X-100 Y-100, got: ${JSON.stringify(pauseCmds2)}`,
      );

      const beforeResume2 = transport2.sentFrames.length;
      await session2.resume();
      await waitFor(() => completed2 === "job-r04-zero");

      const resumeCmds2 = transport2.sentFrames
        .slice(beforeResume2)
        .map((f) => f.command);
      assert.ok(
        resumeCmds2.includes("G1 X0 Y0 F3000"),
        `Resume after G92 X0 Y0 Z0 must return to logical X0 Y0 (physical 100,100), got: ${JSON.stringify(resumeCmds2)}`,
      );
      assert.ok(
        resumeCmds2.includes("G1 Z0 F600"),
        `Resume after G92 X0 Y0 Z0 must return to logical Z0 (physical 245), got: ${JSON.stringify(resumeCmds2)}`,
      );
    } finally {
      await session2.dispose();
    }

    // Case 2b: Bare G92 (Marlin 2.x no-op vs Klipper reset differential) fails closed:
    // pause/resume MUST NOT plunge Z from 250 to 0 or park XY assuming false offsets.
    const { dir: dir2b, filePath: file2b } = await writeTempGcode([
      "G28",
      "G1 X100 Y100 Z245 F1800",
      "G92",
      "G1 X105 Y105 Z245",
      "M84",
    ]);

    let transport2b!: FakeMarlinTransport;
    let pausePromise2b: Promise<void> | null = null;
    let completed2b: string | null = null;
    let countAtBareG92 = 0;

    const session2b = new MarlinPrinterSession(
      "ender-r04-bare-failclosed",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir2b, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport2b = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G92" && !pausePromise2b) {
            countAtBareG92 = t.sentFrames.length;
            pausePromise2b = session2b.pause();
          }
          t.emitLine("ok");
        });
        return transport2b;
      },
      { onJobCompleted: (_p, id) => { completed2b = id; } },
    );

    try {
      await session2b.startPrint({
        jobId: "job-r04-bare-failclosed",
        filename: "g92-bare-failclosed.gcode",
        filePath: file2b,
        sha256: await sha256File(file2b),
      });
      await waitFor(() => pausePromise2b !== null);
      await pausePromise2b!;

      const pauseCmds2b = transport2b.sentFrames
        .slice(countAtBareG92)
        .map((f) => f.command);
      assert.equal(
        pauseCmds2b.some((c) => c.startsWith("G1 X") || c.startsWith("G1 Z")),
        false,
        `Bare G92 must fail closed without blind XY park or Z lift, got: ${JSON.stringify(pauseCmds2b)}`,
      );

      const beforeResume2b = transport2b.sentFrames.length;
      await session2b.resume();
      await waitFor(() => completed2b === "job-r04-bare-failclosed");

      const resumeCmds2b = transport2b.sentFrames
        .slice(beforeResume2b)
        .map((f) => f.command);
      assert.equal(
        resumeCmds2b.includes("G1 Z0 F600"),
        false,
        `Bare G92 resume must NEVER plunge Z to 0, got: ${JSON.stringify(resumeCmds2b)}`,
      );
    } finally {
      await session2b.dispose();
    }

    // Case 2c: G92 on an axis whose physical coordinate is unknown (e.g. after partial G28 O or before G28)
    // must keep offset unknown even after subsequent G1 moves so pause does not park/lift blindly.
    const { dir: dir2c, filePath: file2c } = await writeTempGcode([
      "G92 Z5",
      "G28 XY",
      "G1 X100 Y100 F1800",
      "G28 O",
      "G92 X-50 Y-50",
      "G1 X-40 Y-40 Z6",
      "G1 X-30 Y-30 Z6",
      "M84",
    ]);

    let transport2c!: FakeMarlinTransport;
    let pausePromise2c: Promise<void> | null = null;
    let completed2c: string | null = null;
    let countAtMove2c = 0;

    const session2c = new MarlinPrinterSession(
      "ender-r04-unknown-base",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir2c, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport2c = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X-40 Y-40 Z6" && !pausePromise2c) {
            countAtMove2c = t.sentFrames.length;
            pausePromise2c = session2c.pause();
          }
          t.emitLine("ok");
        });
        return transport2c;
      },
      { onJobCompleted: (_p, id) => { completed2c = id; } },
    );

    try {
      await session2c.startPrint({
        jobId: "job-r04-unknown-base",
        filename: "g92-unknown-base.gcode",
        filePath: file2c,
        sha256: await sha256File(file2c),
      });
      await waitFor(() => pausePromise2c !== null);
      await pausePromise2c!;

      const pauseCmds2c = transport2c.sentFrames
        .slice(countAtMove2c)
        .map((f) => f.command);
      assert.equal(
        pauseCmds2c.some((c) => c.startsWith("G1 X")),
        false,
        `G92 X/Y after unknown XY position must keep XY offset unknown (no G1 X0 Y0 park), got: ${JSON.stringify(pauseCmds2c)}`,
      );
      await session2c.resume();
      await waitFor(() => completed2c === "job-r04-unknown-base");
    } finally {
      await session2c.dispose();
    }

    // Case 2d: G92 Z5 before any G28 followed by G1 Z6 must keep Z offset unknown (canLiftZ = false on pause)
    const { dir: dir2d, filePath: file2d } = await writeTempGcode([
      "G92 Z5",
      "G1 Z6 F600",
      "G1 Z7 F600",
      "M84",
    ]);

    let transport2d!: FakeMarlinTransport;
    let pausePromise2d: Promise<void> | null = null;
    let completed2d: string | null = null;
    let countAtMove2d = 0;

    const session2d = new MarlinPrinterSession(
      "ender-r04-unhomed-g92z",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir2d, commandTimeoutMs: 1000 }),
      (dev, baud) => {
        transport2d = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 Z6 F600" && !pausePromise2d) {
            countAtMove2d = t.sentFrames.length;
            pausePromise2d = session2d.pause();
          }
          t.emitLine("ok");
        });
        return transport2d;
      },
      { onJobCompleted: (_p, id) => { completed2d = id; } },
    );

    try {
      await session2d.startPrint({
        jobId: "job-r04-unhomed-g92z",
        filename: "g92-unhomed-z.gcode",
        filePath: file2d,
        sha256: await sha256File(file2d),
      });
      await waitFor(() => pausePromise2d !== null);
      await pausePromise2d!;

      const pauseCmds2d = transport2d.sentFrames
        .slice(countAtMove2d)
        .map((f) => f.command);
      assert.equal(
        pauseCmds2d.some((c) => c.startsWith("G1 Z")),
        false,
        `G92 Z5 before G28 + G1 Z6 must keep physical Z unknown (no blind Z lift), got: ${JSON.stringify(pauseCmds2d)}`,
      );
      await session2d.resume();
      await waitFor(() => completed2d === "job-r04-unhomed-g92z");
    } finally {
      await session2d.dispose();
    }

    // Case 3: Negative G92 offset + cancel under G92 offset (parks at physical X0 Y200 = logical X-150 Y50)
    const { dir: dir3, filePath: file3 } = await writeTempGcode([
      "G28",
      "G1 X100 Y100 Z245 F1800",
      "G92 X-50 Y-50 Z5",
      "G1 X-40 Y-40 Z5",
      "M84",
    ]);

    let transport3!: FakeMarlinTransport;
    let reachedOffsetMove3 = false;
    let canceled3: string | null = null;
    let countBeforeCancel3 = 0;

    const session3 = new MarlinPrinterSession(
      "ender-r04-cancel",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir3,
        commandTimeoutMs: 1000,
        cancelMacroTimeoutMs: 600,
      }),
      (dev, baud) => {
        transport3 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X-40 Y-40 Z5" && !reachedOffsetMove3) {
            reachedOffsetMove3 = true;
            return; // hold to allow cancel() right after G92 X-50 Y-50 Z5
          }
          t.emitLine("ok");
        });
        return transport3;
      },
      { onJobCanceled: (_p, id) => { canceled3 = id; } },
    );

    try {
      await session3.startPrint({
        jobId: "job-r04-cancel",
        filename: "g92-cancel.gcode",
        filePath: file3,
        sha256: await sha256File(file3),
      });
      await waitFor(() => reachedOffsetMove3);
      countBeforeCancel3 = transport3.sentFrames.length;
      await session3.cancel();
      assert.equal(canceled3, "job-r04-cancel");

      const cancelCmds3 = transport3.sentFrames
        .slice(countBeforeCancel3)
        .map((f) => f.command);
      assert.ok(
        cancelCmds3.includes("G1 Z5 F600"),
        `Cancel under G92 Z5 at physical Z245 must clamp Z-lift to 5mm, got: ${JSON.stringify(cancelCmds3)}`,
      );
      assert.ok(
        cancelCmds3.includes("G1 X-150 Y50 F3000"),
        `Cancel under G92 X-50 Y-50 (offset +150,+150) must park at logical X-150 Y50 (physical 0,200), got: ${JSON.stringify(cancelCmds3)}`,
      );
    } finally {
      await session3.dispose();
    }
  });

  it("R01: sends M400 at EOF before completing, keeps hasActiveJob true until M400 ok, and supports safe cancel without M108 during M400", async () => {
    // Case 1: File ending in slow G1 without M84; hold M400 ok longer than commandTimeoutMs to verify longCommandTimeoutMs
    const { dir: dir1, filePath: file1 } = await writeTempGcode([
      "G28",
      "G1 X10 Y10 Z1 F1800",
      "M104 S0",
      "M140 S0",
      "G1 X200 Y10 F60",
    ]);

    let transport1!: FakeMarlinTransport;
    let m400Received = false;
    let completed1: string | null = null;
    let failed1: string | null = null;

    const session1 = new MarlinPrinterSession(
      "ender-r01-eof",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir1,
        commandTimeoutMs: 120,
        longCommandTimeoutMs: 1500,
      }),
      (dev, baud) => {
        transport1 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M400") {
            m400Received = true;
            // Hold ok intentionally until test releases it
            return;
          }
          t.emitLine("ok");
        });
        return transport1;
      },
      {
        onJobCompleted: (_p, id) => { completed1 = id; },
        onJobFailed: (_p, _id, reason) => { failed1 = reason; },
      },
    );

    try {
      await session1.startPrint({
        jobId: "job-r01-eof",
        filename: "slow-end.gcode",
        filePath: file1,
        sha256: await sha256File(file1),
      });

      await waitFor(() => m400Received, 2000);
      // Wait past commandTimeoutMs (120ms) to confirm M400 uses longCommandTimeoutMs and stays active
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(session1.hasActiveJob(), true, "hasActiveJob must remain true while M400 waits for planner drain");
      assert.equal(completed1, null, "Job must not complete before M400 ok");
      assert.equal(failed1, null, `M400 must not timeout under commandTimeoutMs: ${failed1}`);

      transport1.emitLine("ok");
      await waitFor(() => completed1 === "job-r01-eof", 2000);
      assert.equal(session1.hasActiveJob(), false);
      assert.equal(session1.getSnapshot().lastTerminalJob?.outcome, "completed");
    } finally {
      await session1.dispose();
    }

    // Case 2: cancel() while M400 is pending at EOF cancels safely without sending M108
    const { dir: dir2, filePath: file2 } = await writeTempGcode([
      "G28",
      "G1 X10 Y10 Z1 F1800",
      "G1 X200 Y10 F60",
    ]);

    let transport2!: FakeMarlinTransport;
    let m400Held2 = false;
    let canceled2: string | null = null;
    let completed2: string | null = null;

    const session2 = new MarlinPrinterSession(
      "ender-r01-cancel",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir2,
        commandTimeoutMs: 250,
        longCommandTimeoutMs: 2000,
        cancelMacroTimeoutMs: 400,
      }),
      (dev, baud) => {
        transport2 = new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M400" && !m400Held2) {
            m400Held2 = true;
            // Hold M400 until cancel preempts or finishes
            return;
          }
          t.emitLine("ok");
        });
        return transport2;
      },
      {
        onJobCanceled: (_p, id) => { canceled2 = id; },
        onJobCompleted: (_p, id) => { completed2 = id; },
      },
    );

    try {
      await session2.startPrint({
        jobId: "job-r01-cancel",
        filename: "slow-end-cancel.gcode",
        filePath: file2,
        sha256: await sha256File(file2),
      });

      await waitFor(() => m400Held2, 2000);
      assert.equal(session2.hasActiveJob(), true);

      await session2.cancel();
      assert.equal(canceled2, "job-r01-cancel");
      assert.equal(completed2, null, "Canceled job during M400 must never complete");
      assert.equal(session2.hasActiveJob(), false);

      const cmds2 = transport2.sentFrames.map((f) => f.command);
      assert.equal(
        cmds2.includes("M108"),
        false,
        `cancel() during M400 must NOT send M108, got: ${JSON.stringify(cmds2)}`,
      );
      assert.ok(cmds2.includes("M104 S0"));
      assert.ok(cmds2.includes("M140 S0"));
      assert.ok(cmds2.includes("M84"));
    } finally {
      await session2.dispose();
    }

    // Case 3: dispose() while M400 is pending at EOF aborts cleanly without completing or throwing
    const { dir: dir3, filePath: file3 } = await writeTempGcode([
      "G28",
      "G1 X10 Y10 Z1 F1800",
      "G1 X200 Y10 F60",
    ]);

    let m400Held3 = false;
    let completed3: string | null = null;
    let failed3: string | null = null;

    const session3 = new MarlinPrinterSession(
      "ender-r01-dispose",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({
        gcodeBaseDir: dir3,
        commandTimeoutMs: 250,
        longCommandTimeoutMs: 5000,
      }),
      (dev, baud) =>
        new FakeMarlinTransport(dev, baud, (frame, t) => {
          if (frame.command === "M400") {
            m400Held3 = true;
            return;
          }
          t.emitLine("ok");
        }),
      {
        onJobCompleted: (_p, id) => { completed3 = id; },
        onJobFailed: (_p, _id, reason) => { failed3 = reason; },
      },
    );

    await session3.startPrint({
      jobId: "job-r01-dispose",
      filename: "slow-end-dispose.gcode",
      filePath: file3,
      sha256: await sha256File(file3),
    });
    await waitFor(() => m400Held3, 2000);
    await session3.dispose();
    assert.equal(completed3, null, "Disposed session during M400 must not emit completed");
    assert.equal(failed3, null, "Disposed session during M400 must not emit failed");
    assert.equal(session3.getSnapshot().status.state, "offline");
  });

  it("A02: keeps thermal availability false/null after handshake without samples and freezes temperaturesUpdatedAt across polls without new readings", async () => {
    let activeTransport!: FakeMarlinTransport;
    const session = new MarlinPrinterSession(
      "ender-a02-temp-avail",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ tempPollIntervalMs: 60_000 }),
      (dev, baud) => {
        activeTransport = new FakeMarlinTransport(dev, baud, (frame, t) => {
          // Respond to handshake (M110/M115/M155) with plain `ok` and NO temperature report.
          void frame;
          t.emitLine("ok");
        });
        return activeTransport;
      },
    );

    try {
      await session.ensureConnected();
      const snapAfterHandshake = session.getSnapshot().status as Record<string, unknown>;
      assert.equal(snapAfterHandshake["state"], "idle");
      assert.equal(
        snapAfterHandshake["temperaturesAvailable"],
        false,
        "Post-handshake snapshot without thermal sample must report temperaturesAvailable=false",
      );
      assert.equal(snapAfterHandshake["nozzleTempAvailable"], false);
      assert.equal(snapAfterHandshake["bedTempAvailable"], false);
      assert.equal(snapAfterHandshake["temperaturesUpdatedAt"], null);

      await new Promise((r) => setTimeout(r, 25));
      const snapSecondPoll = session.getSnapshot().status as Record<string, unknown>;
      assert.equal(snapSecondPoll["temperaturesAvailable"], false);
      assert.equal(snapSecondPoll["temperaturesUpdatedAt"], null);

      // Partial reading (nozzle only) must NOT validate bed sensor
      activeTransport.emitLine("T:26.5 /0.0");
      const snapPartial = session.getSnapshot().status as Record<string, unknown>;
      assert.equal(snapPartial["nozzleTempAvailable"], true);
      assert.equal(snapPartial["bedTempAvailable"], false);
      assert.equal(snapPartial["temperaturesAvailable"], false);
      assert.equal(typeof snapPartial["nozzleTempUpdatedAt"], "string");
      assert.equal(snapPartial["bedTempUpdatedAt"], null);

      // Complete reading (nozzle + bed) validates both and stamps real sample time
      activeTransport.emitLine("T:26.0 /0.0 B:24.0 /0.0");
      const snapWithSample = session.getSnapshot().status as Record<string, unknown>;
      assert.equal(snapWithSample["temperaturesAvailable"], true);
      assert.equal(snapWithSample["nozzleTempAvailable"], true);
      assert.equal(snapWithSample["bedTempAvailable"], true);
      const sampleTs = snapWithSample["temperaturesUpdatedAt"];
      assert.equal(typeof sampleTs, "string");

      // Subsequent poll with NO new sample must NOT advance temperaturesUpdatedAt to updatedAt
      await new Promise((r) => setTimeout(r, 30));
      const snapLaterNoSample = session.getSnapshot().status as Record<string, unknown>;
      assert.equal(snapLaterNoSample["temperaturesAvailable"], true);
      assert.equal(
        snapLaterNoSample["temperaturesUpdatedAt"],
        sampleTs,
        "temperaturesUpdatedAt must stay anchored to the last real received sample",
      );
      assert.notEqual(snapLaterNoSample["updatedAt"], sampleTs);
    } finally {
      await session.dispose();
    }
  });

  it("A02 reconnect (same port): preserves offline historical readings across failed reconnect open() and invalidates thermal availability on ok-only reconnect", async () => {
    const transports: FakeMarlinTransport[] = [];
    let failNextOpen = false;

    const manager = new SerialDaemonManager(
      makeTestConfig({ tempPollIntervalMs: 60_000 }),
      (dev, baud) => {
        const t = new FakeMarlinTransport(dev, baud, (_frame, tr) => {
          // Handshake replies with plain `ok` only (no T:/B: temperature telemetry)
          tr.emitLine("ok");
        });
        if (failNextOpen) {
          failNextOpen = false;
          t.open = async () => {
            throw new Error(`ENOENT: ${dev}`);
          };
        }
        transports.push(t);
        return t;
      },
    );

    try {
      const printerParams = {
        printerId: "ender-a02-reconnect-same",
        devicePath: VALID_DEVICE,
        baudRate: 115200,
        limits: { bedX: 220, bedY: 220, bedZ: 250 },
      };

      const initialSnap = await manager.ensurePrinter(printerParams);
      assert.equal(initialSnap.status.state, "idle");
      assert.equal(initialSnap.status.nozzleTempAvailable, false);
      assert.equal(initialSnap.status.bedTempAvailable, false);
      assert.equal(initialSnap.status.temperaturesAvailable, false);
      assert.equal(initialSnap.status.nozzleTempUpdatedAt, null);
      assert.equal(initialSnap.status.bedTempUpdatedAt, null);
      assert.equal(initialSnap.status.temperaturesUpdatedAt, null);

      // Receive real readings on connection 1
      transports[0]!.emitLine("T:29.0 /0.0 B:27.0 /0.0");
      const onlineSnap = manager.getPrinterStatus(printerParams.printerId);
      assert.equal(onlineSnap.status.state, "idle");
      assert.equal(onlineSnap.status.temperatures.nozzleCurrent, 29);
      assert.equal(onlineSnap.status.temperatures.bedCurrent, 27);
      assert.equal(onlineSnap.status.nozzleTempAvailable, true);
      assert.equal(onlineSnap.status.bedTempAvailable, true);
      assert.equal(onlineSnap.status.temperaturesAvailable, true);
      assert.equal(typeof onlineSnap.status.nozzleTempUpdatedAt, "string");
      assert.equal(typeof onlineSnap.status.bedTempUpdatedAt, "string");
      assert.equal(typeof onlineSnap.status.temperaturesUpdatedAt, "string");
      const historicalNozzleTs = onlineSnap.status.nozzleTempUpdatedAt;
      const historicalBedTs = onlineSnap.status.bedTempUpdatedAt;
      const historicalTempsTs = onlineSnap.status.temperaturesUpdatedAt;

      // Simulate USB disconnect: offline must preserve historical readings and timestamps
      transports[0]!.simulateUsbUnplug(new Error("EIO: cable unplugged"));
      const offlineSnap = manager.getPrinterStatus(printerParams.printerId);
      assert.equal(offlineSnap.status.state, "offline");
      assert.equal(offlineSnap.status.temperatures.nozzleCurrent, 29);
      assert.equal(offlineSnap.status.temperatures.bedCurrent, 27);
      assert.equal(offlineSnap.status.nozzleTempAvailable, true);
      assert.equal(offlineSnap.status.bedTempAvailable, true);
      assert.equal(offlineSnap.status.temperaturesAvailable, true);
      assert.equal(offlineSnap.status.nozzleTempUpdatedAt, historicalNozzleTs);
      assert.equal(offlineSnap.status.bedTempUpdatedAt, historicalBedTs);
      assert.equal(offlineSnap.status.temperaturesUpdatedAt, historicalTempsTs);

      // Failed reconnect poll while unplugged (open() throws): MUST preserve historical offline readings
      failNextOpen = true;
      const failedReconnectSnap = await manager.ensurePrinter(printerParams);
      assert.equal(failedReconnectSnap.status.state, "offline");
      assert.equal(failedReconnectSnap.status.temperatures.nozzleCurrent, 29);
      assert.equal(failedReconnectSnap.status.temperatures.bedCurrent, 27);
      assert.equal(failedReconnectSnap.status.nozzleTempAvailable, true);
      assert.equal(failedReconnectSnap.status.bedTempAvailable, true);
      assert.equal(failedReconnectSnap.status.temperaturesAvailable, true);
      assert.equal(failedReconnectSnap.status.nozzleTempUpdatedAt, historicalNozzleTs);
      assert.equal(failedReconnectSnap.status.bedTempUpdatedAt, historicalBedTs);
      assert.equal(failedReconnectSnap.status.temperaturesUpdatedAt, historicalTempsTs);

      // Reconnect on the SAME port with ok-only handshake (no T:/B: lines):
      // MUST NOT present old 29 C / 27 C sensors as currently available!
      const reconnectedSnap = await manager.ensurePrinter(printerParams);
      assert.equal(reconnectedSnap.status.state, "idle");
      assert.equal(
        reconnectedSnap.status.nozzleTempAvailable,
        false,
        "Same-port ok-only reconnect must invalidate prior nozzleTempAvailable",
      );
      assert.equal(
        reconnectedSnap.status.bedTempAvailable,
        false,
        "Same-port ok-only reconnect must invalidate prior bedTempAvailable",
      );
      assert.equal(reconnectedSnap.status.temperaturesAvailable, false);
      assert.equal(reconnectedSnap.status.nozzleTempUpdatedAt, null);
      assert.equal(reconnectedSnap.status.bedTempUpdatedAt, null);
      assert.equal(reconnectedSnap.status.temperaturesUpdatedAt, null);

      // Wait briefly so a fresh sample has a distinct timestamp, then confirm fresh sample works
      await new Promise((r) => setTimeout(r, 15));
      transports.at(-1)!.emitLine("T:30.5 /0.0 B:28.0 /0.0");
      const freshSnap = manager.getPrinterStatus(printerParams.printerId);
      assert.equal(freshSnap.status.nozzleTempAvailable, true);
      assert.equal(freshSnap.status.bedTempAvailable, true);
      assert.equal(freshSnap.status.temperaturesAvailable, true);
      assert.equal(freshSnap.status.temperatures.nozzleCurrent, 30.5);
      assert.equal(freshSnap.status.temperatures.bedCurrent, 28);
      assert.notEqual(freshSnap.status.nozzleTempUpdatedAt, historicalNozzleTs);
      assert.notEqual(freshSnap.status.bedTempUpdatedAt, historicalBedTs);
    } finally {
      await manager.disposeAll();
    }
  });

  it("A02 reconnect (port change after disconnect): clears thermal availability when devicePath changes while transport is null and tracks partial first samples independently", async () => {
    const transports: FakeMarlinTransport[] = [];
    let failNextOpen = false;

    const manager = new SerialDaemonManager(
      makeTestConfig({ tempPollIntervalMs: 60_000 }),
      (dev, baud) => {
        const t = new FakeMarlinTransport(dev, baud, (_frame, tr) => {
          tr.emitLine("ok");
        });
        if (failNextOpen) {
          failNextOpen = false;
          t.open = async () => {
            throw new Error(`ENOENT: ${dev}`);
          };
        }
        transports.push(t);
        return t;
      },
    );

    try {
      const printerId = "ender-a02-port-change";
      const limits = { bedX: 220, bedY: 220, bedZ: 250 };

      await manager.ensurePrinter({
        printerId,
        devicePath: "/dev/lapin-ender-1",
        baudRate: 115200,
        limits,
      });
      transports[0]!.emitLine("T:29.0 /0.0 B:27.0 /0.0");
      const port1Snap = manager.getPrinterStatus(printerId);
      assert.equal(port1Snap.status.temperaturesAvailable, true);

      // Disconnect so transport becomes null
      transports[0]!.simulateUsbUnplug();
      const offlinePort1 = manager.getPrinterStatus(printerId);
      assert.equal(offlinePort1.status.state, "offline");
      assert.equal(offlinePort1.status.nozzleTempAvailable, true);
      assert.equal(offlinePort1.status.bedTempAvailable, true);

      // Switch to a DIFFERENT port while disconnected (transport === null) and reconnect with ok-only
      const port2Snap = await manager.ensurePrinter({
        printerId,
        devicePath: "/dev/lapin-ender-2",
        baudRate: 115200,
        limits,
      });
      assert.equal(port2Snap.devicePath, "/dev/lapin-ender-2");
      assert.equal(port2Snap.status.state, "idle");
      assert.equal(
        port2Snap.status.nozzleTempAvailable,
        false,
        "Port change after disconnect must not inherit prior port's nozzle reading",
      );
      assert.equal(
        port2Snap.status.bedTempAvailable,
        false,
        "Port change after disconnect must not inherit prior port's bed reading",
      );
      assert.equal(port2Snap.status.temperaturesAvailable, false);
      assert.equal(port2Snap.status.nozzleTempUpdatedAt, null);
      assert.equal(port2Snap.status.bedTempUpdatedAt, null);
      assert.equal(port2Snap.status.temperaturesUpdatedAt, null);

      // Partial nozzle-only first sample MUST only validate nozzle, never bed
      const port2Transport = transports.at(-1)!;
      port2Transport.emitLine("T:31.5 /0.0");
      const partialSnap = manager.getPrinterStatus(printerId);
      assert.equal(partialSnap.status.temperatures.nozzleCurrent, 31.5);
      assert.equal(partialSnap.status.nozzleTempAvailable, true);
      assert.equal(typeof partialSnap.status.nozzleTempUpdatedAt, "string");
      assert.equal(partialSnap.status.bedTempAvailable, false);
      assert.equal(partialSnap.status.bedTempUpdatedAt, null);
      assert.equal(partialSnap.status.temperaturesAvailable, false);

      // Subsequent bed sample validates bed too
      port2Transport.emitLine("B:26.0 /0.0");
      const bothSnap = manager.getPrinterStatus(printerId);
      assert.equal(bothSnap.status.temperatures.bedCurrent, 26);
      assert.equal(bothSnap.status.nozzleTempAvailable, true);
      assert.equal(bothSnap.status.bedTempAvailable, true);
      assert.equal(bothSnap.status.temperaturesAvailable, true);
      assert.equal(typeof bothSnap.status.nozzleTempUpdatedAt, "string");
      assert.equal(typeof bothSnap.status.bedTempUpdatedAt, "string");
      assert.equal(typeof bothSnap.status.temperaturesUpdatedAt, "string");

      // Port change after disconnect where new port fails to open MUST stay unavailable (not inherit port 2)
      port2Transport.simulateUsbUnplug();
      failNextOpen = true;
      const port3FailedSnap = await manager.ensurePrinter({
        printerId,
        devicePath: "/dev/lapin-ender-3",
        baudRate: 115200,
        limits,
      });
      assert.equal(port3FailedSnap.devicePath, "/dev/lapin-ender-3");
      assert.equal(port3FailedSnap.status.state, "offline");
      assert.equal(port3FailedSnap.status.nozzleTempAvailable, false);
      assert.equal(port3FailedSnap.status.bedTempAvailable, false);
      assert.equal(port3FailedSnap.status.temperaturesAvailable, false);
      assert.equal(port3FailedSnap.status.nozzleTempUpdatedAt, null);
      assert.equal(port3FailedSnap.status.bedTempUpdatedAt, null);
      assert.equal(port3FailedSnap.status.temperaturesUpdatedAt, null);
    } finally {
      await manager.disposeAll();
    }
  });

  it("A02 reconnect (thermal alert safety): energized disconnect preserves thermalAlert and error state across reconnect while invalidating stale thermal availability until explicit 0/0 telemetry", async () => {
    const transports: FakeMarlinTransport[] = [];
    const manager = new SerialDaemonManager(
      makeTestConfig({ tempPollIntervalMs: 60_000 }),
      (dev, baud) => {
        const t = new FakeMarlinTransport(dev, baud, (_frame, tr) => {
          tr.emitLine("ok");
        });
        transports.push(t);
        return t;
      },
    );

    try {
      const printerParams = {
        printerId: "ender-a02-thermal-alert",
        devicePath: VALID_DEVICE,
        baudRate: 115200,
        limits: { bedX: 220, bedY: 220, bedZ: 250 },
      };

      await manager.ensurePrinter(printerParams);
      // Energized heaters before USB disconnect
      transports[0]!.emitLine("T:205.0 /210.0 B:60.0 /60.0");
      const energizedSnap = manager.getPrinterStatus(printerParams.printerId);
      assert.equal(energizedSnap.status.temperaturesAvailable, true);
      assert.equal(energizedSnap.status.temperatures.nozzleTarget, 210);
      assert.equal(energizedSnap.status.temperatures.bedTarget, 60);

      // Energized USB disconnect sets thermalAlert + HEATERS_MAY_BE_ON
      transports[0]!.simulateUsbUnplug(new Error("EIO: cable pulled"));
      const offlineSnap = manager.getPrinterStatus(printerParams.printerId);
      assert.equal(offlineSnap.status.state, "offline");
      assert.match(offlineSnap.status.message ?? "", /HEATERS_MAY_BE_ON/);
      assert.equal(offlineSnap.status.temperaturesAvailable, true);

      // Reconnect on same port with ok-only handshake:
      // MUST preserve state="error" + thermalAlert AND invalidate stale thermal availability
      const reconnectedSnap = await manager.ensurePrinter(printerParams);
      assert.equal(reconnectedSnap.status.state, "error");
      assert.match(reconnectedSnap.status.message ?? "", /HEATERS_MAY_BE_ON/);
      assert.equal(reconnectedSnap.status.temperatures.nozzleTarget, 210);
      assert.equal(reconnectedSnap.status.temperatures.bedTarget, 60);
      assert.equal(reconnectedSnap.status.nozzleTempAvailable, false);
      assert.equal(reconnectedSnap.status.bedTempAvailable, false);
      assert.equal(reconnectedSnap.status.temperaturesAvailable, false);
      assert.equal(reconnectedSnap.status.nozzleTempUpdatedAt, null);
      assert.equal(reconnectedSnap.status.bedTempUpdatedAt, null);
      assert.equal(reconnectedSnap.status.temperaturesUpdatedAt, null);

      // Nozzle-only `T:25.0 /0.0` while bedTarget > 0 MUST NOT clear thermalAlert
      const reconnectedTransport = transports.at(-1)!;
      reconnectedTransport.emitLine("T:25.0 /0.0");
      const partialSnap = manager.getPrinterStatus(printerParams.printerId);
      assert.equal(partialSnap.status.state, "error");
      assert.match(partialSnap.status.message ?? "", /HEATERS_MAY_BE_ON/);
      assert.equal(partialSnap.status.nozzleTempAvailable, true);
      assert.equal(typeof partialSnap.status.nozzleTempUpdatedAt, "string");
      assert.equal(partialSnap.status.bedTempAvailable, false);
      assert.equal(partialSnap.status.bedTempUpdatedAt, null);
      assert.equal(partialSnap.status.temperaturesAvailable, false);

      // Explicit `T:25.0 /0.0 B:24.0 /0.0` clears thermalAlert and restores idle with both sensors available
      reconnectedTransport.emitLine("T:25.0 /0.0 B:24.0 /0.0");
      const clearedSnap = manager.getPrinterStatus(printerParams.printerId);
      assert.equal(clearedSnap.status.state, "idle");
      assert.equal(clearedSnap.status.message, null);
      assert.equal(clearedSnap.status.temperatures.nozzleCurrent, 25);
      assert.equal(clearedSnap.status.temperatures.nozzleTarget, 0);
      assert.equal(clearedSnap.status.temperatures.bedCurrent, 24);
      assert.equal(clearedSnap.status.temperatures.bedTarget, 0);
      assert.equal(clearedSnap.status.nozzleTempAvailable, true);
      assert.equal(clearedSnap.status.bedTempAvailable, true);
      assert.equal(clearedSnap.status.temperaturesAvailable, true);
      assert.equal(typeof clearedSnap.status.nozzleTempUpdatedAt, "string");
      assert.equal(typeof clearedSnap.status.bedTempUpdatedAt, "string");
      assert.equal(typeof clearedSnap.status.temperaturesUpdatedAt, "string");
    } finally {
      await manager.disposeAll();
    }
  });
});
