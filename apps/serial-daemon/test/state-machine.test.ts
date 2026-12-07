import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  computeMarlinChecksum,
  MarlinPrinterSession,
  SerialDaemonConfigSchema,
  type SerialDaemonConfig,
  type SerialTransport,
} from "../dist/index.js";

const VALID_DEVICE = "/dev/lapin-ender-1";

async function sha256File(filePath: string): Promise<string> {
  const data = await fsp.readFile(filePath);
  return crypto.createHash("sha256").update(data).digest("hex");
}

interface FakeFrame {
  raw: string;
  lineNumber: number | null;
  command: string;
  checksumValid: boolean;
}

class FakeMarlinTransport implements SerialTransport {
  public readonly sentFrames: FakeFrame[] = [];
  private openFlag = false;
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
  ) {
    this.onWriteBehavior =
      onWriteBehavior ??
      ((frame, transport) => {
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
    queueMicrotask(() => {
      if (this.openFlag) {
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
    queueMicrotask(() => {
      if (this.openFlag) {
        this.onWriteBehavior(parsed, this);
      }
    });
  }

  async close(): Promise<void> {
    if (!this.openFlag) return;
    this.openFlag = false;
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  simulateUsbUnplug(err?: Error): void {
    this.openFlag = false;
    if (err) {
      for (const listener of this.errorListeners) {
        listener(err);
      }
    }
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  emitLine(line: string): void {
    for (const listener of this.lineListeners) {
      listener(line);
    }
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
  const starIdx = trimmed.lastIndexOf("*");
  if (starIdx > 0 && trimmed.startsWith("N")) {
    const payload = trimmed.slice(0, starIdx);
    const csStr = trimmed.slice(starIdx + 1);
    const expectedCs = computeMarlinChecksum(payload);
    const spaceIdx = payload.indexOf(" ");
    const lineNum = Number.parseInt(payload.slice(1, spaceIdx), 10);
    const command = payload.slice(spaceIdx + 1);
    return {
      raw: trimmed,
      lineNumber: Number.isInteger(lineNum) ? lineNum : null,
      command,
      checksumValid: Number.parseInt(csStr, 10) === expectedCs,
    };
  }
  return {
    raw: trimmed,
    lineNumber: null,
    command: trimmed,
    checksumValid: true,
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

  it("recovers from checksum corruption via Resend: N (with and without trailing ok)", async () => {
    const { dir, filePath } = await writeTempGcode([
      "G28",
      "G1 X10 Y10 F1200",
      "G1 X20 Y20 F1200",
      "G1 X30 Y30 F1200",
    ]);

    let injectedLine2Once = false;
    let injectedLine3NoOkOnce = false;
    let completedJobId: string | null = null;
    let transport!: FakeMarlinTransport;

    const session = new MarlinPrinterSession(
      "ender-resend",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeTestConfig({ gcodeBaseDir: dir }),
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
          if (frame.command === "G1 X20 Y20 F1200" && !injectedLine3NoOkOnce) {
            injectedLine3NoOkOnce = true;
            // Variant without trailing ok (must recover via resendFlushGraceMs)
            t.emitLine(`Resend: ${frame.lineNumber}`);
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
      // Axes were NOT homed yet (preheat before G28): MUST skip X0 Y200 park to prevent endstop crash!
      assert.equal(cmds.includes("G1 X0 Y200 F3000"), false);
      const cancelTail = cmds.slice(-6);
      assert.deepEqual(cancelTail, [
        "M104 S0",
        "M140 S0",
        "M106 S0",
        "G91",
        "G1 Z10 F600",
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
});
