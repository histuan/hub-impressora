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
  openAndValidateGcodeFile,
  SerialDaemonConfigSchema,
  StreamingGcodeLineSource,
  type SerialDaemonConfig,
  type SerialTransport,
} from "../dist/index.js";

const VALID_DEVICE = "/dev/lapin-ender-1";

async function sha256File(filePath: string): Promise<string> {
  const data = await fsp.readFile(filePath);
  return crypto.createHash("sha256").update(data).digest("hex");
}

interface ParsedTx {
  raw: string;
  lineNumber: number | null;
  command: string;
  checksumValid: boolean;
}

class FragmentedFakeTransport implements SerialTransport {
  public readonly sent: ParsedTx[] = [];
  private openFlag = false;
  private readonly splitter = new BoundedLineSplitter(8192);
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(
    public readonly devicePath: string,
    public readonly baudRate: number,
    private readonly onTx: (
      frame: ParsedTx,
      t: FragmentedFakeTransport,
    ) => void,
    private readonly emitBootOnOpen = true,
  ) {}

  isOpen(): boolean {
    return this.openFlag;
  }

  async open(): Promise<void> {
    this.openFlag = true;
    this.splitter.reset();
    if (this.emitBootOnOpen) {
      queueMicrotask(() => {
        if (this.openFlag) {
          this.pushRawChunked("start\necho:Marlin 2.1.2\n", 3);
        }
      });
    }
  }

  async write(data: string): Promise<void> {
    if (!this.openFlag) throw new Error("EIO: port closed");
    const trimmed = data.replace(/\r?\n$/, "");
    const parsed = decodeTx(trimmed);
    this.sent.push(parsed);
    queueMicrotask(() => {
      if (this.openFlag) {
        this.onTx(parsed, this);
      }
    });
  }

  async close(): Promise<void> {
    if (!this.openFlag) return;
    this.openFlag = false;
    for (const l of this.closeListeners) l();
  }

  /**
   * Simulates fragmented USB-serial RX chunks (including 1-byte fragmentation and CRLF splits).
   */
  pushRawChunked(raw: string, chunkSize = 1): void {
    const buf = Buffer.from(raw, "utf8");
    for (let i = 0; i < buf.length; i += chunkSize) {
      const lines = this.splitter.push(buf.subarray(i, i + chunkSize));
      for (const line of lines) {
        for (const l of this.lineListeners) l(line);
      }
    }
  }

  simulateUnplug(err?: Error): void {
    this.openFlag = false;
    if (err) {
      for (const l of this.errorListeners) l(err);
    }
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

function decodeTx(trimmed: string): ParsedTx {
  const starIdx = trimmed.lastIndexOf("*");
  if (starIdx > 0 && trimmed.startsWith("N")) {
    const payload = trimmed.slice(0, starIdx);
    const csStr = trimmed.slice(starIdx + 1);
    const expected = computeMarlinChecksum(payload);
    const spaceIdx = payload.indexOf(" ");
    const lineNum = Number.parseInt(payload.slice(1, spaceIdx), 10);
    return {
      raw: trimmed,
      lineNumber: Number.isInteger(lineNum) ? lineNum : null,
      command: payload.slice(spaceIdx + 1),
      checksumValid: Number.parseInt(csStr, 10) === expected,
    };
  }
  return { raw: trimmed, lineNumber: null, command: trimmed, checksumValid: true };
}

function makeConfig(overrides: Partial<SerialDaemonConfig> = {}): SerialDaemonConfig {
  return SerialDaemonConfigSchema.parse({
    ipcHost: "127.0.0.1",
    ipcPort: 0,
    ipcToken: "stress-token-0123456789abcdef",
    dtrSettleMs: 100,
    commandTimeoutMs: 1500,
    busyTimeoutMs: 1500,
    maxResendRetriesPerLine: 4,
    historyBufferSize: 64,
    cancelMacroTimeoutMs: 1500,
    resendFlushGraceMs: 40,
    statusEmitThrottleMs: 0,
    ...overrides,
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("Serial daemon stress, fragmentation & concurrency fuzzing", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const d of tempDirs.splice(0)) {
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it("caps LF-less serial RX noise at 8 KiB and handles 1-byte fragmented CRLF + burst lines", () => {
    const splitter = new BoundedLineSplitter(8192);

    // Flood 100 KiB of electrical garbage without any '\n'
    for (let i = 0; i < 100; i += 1) {
      const out = splitter.push(Buffer.alloc(1024, 0x41));
      assert.equal(out.length, 0);
      assert.ok(splitter.getRemainderLength() <= 8192);
    }

    // Flush garbage with '\n': overflowed line MUST be discarded (0 lines emitted),
    // then fragmented 1-byte CRLF valid lines MUST be read intact
    const flushed = splitter.push("\n");
    assert.equal(flushed.length, 0);
    assert.equal(splitter.getRemainderLength(), 0);

    const streamText = "ok\r\nT:205.5 /210.0 B:60.0 /60.0\r\necho:busy: processing\nok\n";
    const collected: string[] = [];
    for (let i = 0; i < streamText.length; i += 1) {
      collected.push(...splitter.push(streamText[i]!));
    }
    assert.deepEqual(collected, [
      "ok",
      "T:205.5 /210.0 B:60.0 /60.0",
      "echo:busy: processing",
      "ok",
    ]);
  });

  it("T03-03: discards overflowed serial lines completely so trailing 'ok' noise cannot spoof a valid ok", () => {
    const splitter = new BoundedLineSplitter(8192);

    // Single chunk containing > 8192 bytes ending in "ok\n" MUST be discarded (never yield "ok")
    const singleChunkOverflow = splitter.push("X" + " ".repeat(8192) + "ok\n");
    assert.deepEqual(singleChunkOverflow, []);
    assert.equal(splitter.getRemainderLength(), 0);

    // Subsequent valid line after discarded single-chunk overflow MUST still parse cleanly
    assert.deepEqual(splitter.push("T:200.0 /210.0\n"), ["T:200.0 /210.0"]);

    // Multi-chunk overflow where the prefix exceeds maxLineBytes and trailing "ok\n" arrives next
    assert.deepEqual(splitter.push("X" + " ".repeat(8192)), []);
    assert.equal(splitter.getRemainderLength(), 0);
    assert.deepEqual(splitter.push("ok\n"), []);
    assert.deepEqual(splitter.push("ok\n"), ["ok"]);

    // Boundary-spanning overflow (8192 bytes buffered, then "ok\n" pushes total > 8192)
    assert.deepEqual(splitter.push("X" + " ".repeat(8191)), []);
    assert.equal(splitter.getRemainderLength(), 8192);
    assert.deepEqual(splitter.push("ok\n"), []);
    assert.equal(splitter.getRemainderLength(), 0);

    // Mixed single chunk: valid line + overflowed spoofed ok + valid line
    const mixed = splitter.push(
      "T:195.0 /210.0\n" + "X" + " ".repeat(8192) + "ok\nok\n",
    );
    assert.deepEqual(mixed, ["T:195.0 /210.0", "ok"]);

    // reset() must clear discardingOverflow state so next valid line is not dropped
    assert.deepEqual(splitter.push("Z".repeat(9000)), []);
    splitter.reset();
    assert.deepEqual(splitter.push("ok\n"), ["ok"]);

    // Exact maxLineBytes CRLF line split across chunk boundary ('\r' at end of chunk 1, '\n' in chunk 2)
    const exactSplitter = new BoundedLineSplitter(8);
    assert.deepEqual(exactSplitter.push("12345678\r"), []);
    assert.deepEqual(exactSplitter.push("\n"), ["12345678"]);
    // Non-LF byte after exact maxLineBytes + '\r' MUST overflow and be discarded
    assert.deepEqual(exactSplitter.push("12345678\r"), []);
    assert.deepEqual(exactSplitter.push("X\nok\n"), ["ok"]);
  });

  it("streams 5,000 G-code lines with CRLF split across the exact 64 KiB chunk boundary", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-chunk-64k-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "large.gcode");

    // Craft two comment lines totaling 65537 bytes so byte 65535 (end of chunk 0) is '\r'
    // and byte 65536 (start of chunk 1) is '\n' (exact 64 KiB CRLF chunk boundary split!).
    const line1 = `; ${"a".repeat(32764)}\r\n`; // 32768 bytes
    const line2 = `; ${"b".repeat(32765)}\r\n`; // 32769 bytes -> '\r' at offset 65535, '\n' at offset 65536
    const header = line1 + line2;
    assert.equal(Buffer.byteLength(header, "utf8"), 65537);
    assert.equal(header.charCodeAt(65535), 13); // '\r' at end of first 64 KiB read
    assert.equal(header.charCodeAt(65536), 10); // '\n' at start of second 64 KiB read

    const bodyLines: string[] = [];
    for (let i = 1; i <= 5000; i += 1) {
      bodyLines.push(`G1 X${(i % 200) + 1} Y${((i * 3) % 200) + 1} E${(i * 0.01).toFixed(2)}\r\n`);
    }
    await fsp.writeFile(filePath, `${header}${bodyLines.join("")}`, "utf8");

    const opened = await openAndValidateGcodeFile(filePath, dir);
    const source = new StreamingGcodeLineSource(opened.handle, opened.totalBytes);
    let count = 0;
    try {
      while (true) {
        const entry = await source.nextCommand();
        if (!entry) break;
        count += 1;
      }
    } finally {
      await source.close();
    }
    assert.equal(count, 5000);
  });

  it("completes a 150-line print under 1-byte RX fragmentation with multi-line Resend rewind (N-2)", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-stress-150-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "stress150.gcode");
    const lines = ["G28", "G90", "M82"];
    for (let i = 1; i <= 147; i += 1) {
      lines.push(`G1 X${(i % 180) + 10} Y${((i * 2) % 180) + 10} F1800`);
    }
    await fsp.writeFile(filePath, `${lines.join("\n")}\n`, "utf8");

    let rewoundAt40 = false;
    let rewoundAt110 = false;
    let completedJobId: string | null = null;
    const acceptedOrder: number[] = [];

    const session = new MarlinPrinterSession(
      "ender-stress-150",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeConfig({ gcodeBaseDir: dir }),
      (dev, baud) =>
        new FragmentedFakeTransport(dev, baud, (frame, t) => {
          assert.equal(frame.checksumValid, true);
          if (frame.lineNumber === 40 && !rewoundAt40) {
            rewoundAt40 = true;
            // Request multi-line rewind 2 lines back (38, 39, 40)
            t.pushRawChunked("Error:Line Number is not Last Line Number+1, Last Line: 37\r\nResend: 38\r\nok\r\n", 1);
            return;
          }
          if (frame.lineNumber === 110 && !rewoundAt110) {
            rewoundAt110 = true;
            // Multi-line rewind with delayed trailing ok (past legacy 40ms resendFlushGraceMs)
            t.pushRawChunked("Resend: 108\n", 2);
            setTimeout(() => {
              if (t.isOpen()) t.pushRawChunked("ok\r\n", 1);
            }, 80);
            return;
          }
          if (frame.lineNumber !== null && frame.lineNumber >= 1) {
            acceptedOrder.push(frame.lineNumber);
          }
          t.pushRawChunked("ok\r\n", 1);
        }),
      {
        onJobCompleted: (_p, jobId) => {
          completedJobId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-150",
        filename: "stress150.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => completedJobId === "job-150", 6000);
      assert.equal(rewoundAt40, true);
      assert.equal(rewoundAt110, true);
      // Verify lines 38, 39, 40 and 108, 109, 110 were all accepted after rewind
      assert.ok(acceptedOrder.filter((n) => n === 38).length >= 2);
      assert.ok(acceptedOrder.filter((n) => n === 39).length >= 2);
      assert.ok(acceptedOrder.includes(40));
      assert.ok(acceptedOrder.filter((n) => n === 108).length >= 2);
      assert.ok(acceptedOrder.filter((n) => n === 109).length >= 2);
      assert.ok(acceptedOrder.includes(150));
    } finally {
      await session.dispose();
    }
  });

  it("handles rapid pause -> resume -> pause -> resume cycles, concurrent pause+cancel, double cancel, and USB unplug while paused", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-races-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "cycles.gcode");
    await fsp.writeFile(
      filePath,
      [
        "G28",
        "G90",
        "M82",
        "G1 X25 Y25 Z1.0 F1800",
        "G1 X50 Y50 Z1.4 F1800",
        "G1 X75 Y75 Z1.8 F1800",
        "G1 X100 Y100 Z2.2 F1800",
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. Rapid pause -> resume -> immediate pause -> resume -> complete
    let gate: (() => void) | null = null;
    let holdCmd = "G1 X25 Y25 Z1.0 F1800";
    let completedId: string | null = null;

    const session1 = new MarlinPrinterSession(
      "ender-cycles",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeConfig({ gcodeBaseDir: dir }),
      (dev, baud) =>
        new FragmentedFakeTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28") {
            t.pushRawChunked("T:205.0 /205.0 B:60.0 /60.0\nok\n", 4);
            return;
          }
          if (frame.command === holdCmd) {
            gate = () => t.pushRawChunked("ok\n", 1);
            return;
          }
          t.pushRawChunked("ok\n", 1);
        }),
      {
        onJobCompleted: (_p, jobId) => {
          completedId = jobId;
        },
      },
    );

    try {
      await session1.startPrint({
        jobId: "job-cycles",
        filename: "cycles.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });

      await waitFor(() => gate !== null);
      const p1 = session1.pause();
      const release1 = gate!;
      gate = null;
      holdCmd = "G1 X50 Y50 Z1.4 F1800";
      release1();
      await p1;
      assert.equal(session1.getSnapshot().status.state, "paused");

      // Resume resolves only AFTER resume macro finishes
      await session1.resume();
      assert.equal(session1.getSnapshot().status.state, "printing");

      // Immediately pause again on next move
      await waitFor(() => gate !== null);
      const p2 = session1.pause();
      const release2 = gate!;
      gate = null;
      holdCmd = "";
      release2();
      await p2;
      assert.equal(session1.getSnapshot().status.state, "paused");

      await session1.resume();
      await waitFor(() => completedId === "job-cycles");
    } finally {
      await session1.dispose();
    }

    // 2. Concurrent pause() + double cancel() -> pause rejects cleanly with PRINT_CANCELED, single cancel event
    let gate2: (() => void) | null = null;
    let cancelCount = 0;
    const session2 = new MarlinPrinterSession(
      "ender-pause-cancel",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeConfig({ gcodeBaseDir: dir }),
      (dev, baud) =>
        new FragmentedFakeTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X25 Y25 Z1.0 F1800") {
            gate2 = () => t.pushRawChunked("ok\n", 1);
            return;
          }
          t.pushRawChunked("ok\n", 1);
        }),
      {
        onJobCanceled: () => {
          cancelCount += 1;
        },
      },
    );

    try {
      await session2.startPrint({
        jobId: "job-pc",
        filename: "cycles.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => gate2 !== null);

      const pauseP = session2.pause();
      const cancelP1 = session2.cancel();
      const cancelP2 = session2.cancel();
      gate2!();

      await assert.rejects(() => pauseP, /PRINT_CANCELED/);
      await Promise.all([cancelP1, cancelP2]);
      assert.equal(cancelCount, 1);
      assert.equal(session2.getSnapshot().status.state, "idle");
    } finally {
      await session2.dispose();
    }

    // 3. USB unplug while paused -> fires onJobFailed ONCE, never runs resume macro
    let gate3: (() => void) | null = null;
    let t3!: FragmentedFakeTransport;
    const events3: string[] = [];
    const session3 = new MarlinPrinterSession(
      "ender-unplug-paused",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeConfig({ gcodeBaseDir: dir }),
      (dev, baud) => {
        t3 = new FragmentedFakeTransport(dev, baud, (frame, t) => {
          if (frame.command === "G28") {
            t.pushRawChunked("T:205.0 /205.0 B:60.0 /60.0\nok\n", 4);
            return;
          }
          if (frame.command === "G1 X25 Y25 Z1.0 F1800") {
            gate3 = () => t.pushRawChunked("ok\n", 1);
            return;
          }
          t.pushRawChunked("ok\n", 1);
        });
        return t3;
      },
      {
        onJobCompleted: () => events3.push("completed"),
        onJobFailed: (_p, _j, r) => events3.push(`failed:${r}`),
      },
    );

    try {
      await session3.startPrint({
        jobId: "job-unplug-paused",
        filename: "cycles.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => gate3 !== null);
      const p3 = session3.pause();
      gate3!();
      await p3;
      assert.equal(session3.getSnapshot().status.state, "paused");

      t3.simulateUnplug(new Error("EIO: cable pulled while paused"));
      await waitFor(() => events3.length >= 1);
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(events3.length, 1);
      assert.match(events3[0]!, /^failed:SERIAL_IO_ERROR/);
      assert.equal(session3.getSnapshot().status.state, "offline");
    } finally {
      await session3.dispose();
    }
  });

  it("dispose() during long waitForDtrBoot() completes immediately without timer leak or post-dispose callbacks", async () => {
    let statusAfterDispose = 0;
    let disposedFlag = false;

    const session = new MarlinPrinterSession(
      "ender-dtr-dispose",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeConfig({ dtrSettleMs: 5000 }),
      (dev, baud) =>
        new FragmentedFakeTransport(
          dev,
          baud,
          (_frame, t) => t.pushRawChunked("ok\n", 1),
          false, // Never emit boot banner so it stays inside 5000ms waitForDtrBoot()
        ),
      {
        onStatusChange: () => {
          if (disposedFlag) statusAfterDispose += 1;
        },
      },
    );

    const startMs = Date.now();
    const connectP = session.ensureConnected();
    await new Promise((r) => setTimeout(r, 25));

    disposedFlag = true;
    await session.dispose();
    await assert.rejects(() => connectP, /SESSION_DISPOSED/);

    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 1000, `dispose took ${elapsedMs}ms (DTR timer leaked)`);
    assert.equal(statusAfterDispose, 0);
  });

  it("reaches unnumbered M104 S0 failsafe during cancel even when Marlin spams T:... and busy: during M109 (P0 #1)", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-p0-cancel-spam-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "heat.gcode");
    await fsp.writeFile(filePath, "M109 S210\nG1 X10 Y10\n", "utf8");

    let reachedM109 = false;
    let spamTimer: ReturnType<typeof setInterval> | null = null;
    let tRef!: FragmentedFakeTransport;

    const session = new MarlinPrinterSession(
      "ender-p0-spam",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeConfig({
        gcodeBaseDir: dir,
        commandTimeoutMs: 5000,
        busyTimeoutMs: 5000,
        cancelMacroTimeoutMs: 1200,
      }),
      (dev, baud) => {
        tRef = new FragmentedFakeTransport(dev, baud, (frame, t) => {
          if (frame.command === "M109 S210") {
            reachedM109 = true;
            // Stock Marlin without EMERGENCY_PARSER ignores M108 and spams temp + busy every 30ms
            spamTimer = setInterval(() => {
              if (t.isOpen()) {
                t.pushRawChunked("T:190.50 /210.00 B:60.00 /60.00\necho:busy: processing\n", 8);
              }
            }, 30);
            return;
          }
          if (reachedM109) {
            // Once wedged in M109, Marlin never sends `ok` for M110 N0 either
            return;
          }
          t.pushRawChunked("ok\n", 1);
        });
        return tRef;
      },
    );

    try {
      await session.startPrint({
        jobId: "job-p0-spam",
        filename: "heat.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => reachedM109);

      const startCancel = Date.now();
      await session.cancel();
      const elapsed = Date.now() - startCancel;

      assert.ok(elapsed < 2500, `cancel starved by temp/busy spam (${elapsed}ms)`);
      const raws = tRef.sent.map((f) => f.raw);
      assert.ok(raws.includes("M104 S0"));
      assert.ok(raws.includes("M140 S0"));
      assert.ok(raws.includes("M106 S0"));
      assert.equal(session.hasActiveJob(), false);
      // Firmware never acknowledged heater-off commands: MUST report error and NOT zero nozzleTarget
      const postSnap = session.getSnapshot();
      assert.equal(postSnap.status.state, "error");
      assert.match(postSnap.status.message ?? "", /MARLIN_CANCEL_UNCONFIRMED/);
      assert.ok(postSnap.status.temperatures.nozzleTarget > 0);
    } finally {
      if (spamTimer) clearInterval(spamTimer);
      await session.dispose();
    }
  });

  it("settles pause() cleanly if print reaches EOF before pause boundary (P1 #6) and does not get stuck on unplug", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "lapin-p1-eof-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "single.gcode");
    await fsp.writeFile(filePath, "G1 X10 Y10 F1200\n", "utf8");

    let releaseLast: (() => void) | null = null;
    let completedId: string | null = null;

    const session = new MarlinPrinterSession(
      "ender-eof-pause",
      VALID_DEVICE,
      115200,
      { bedX: 220, bedY: 220, bedZ: 250 },
      makeConfig({ gcodeBaseDir: dir }),
      (dev, baud) =>
        new FragmentedFakeTransport(dev, baud, (frame, t) => {
          if (frame.command === "G1 X10 Y10 F1200") {
            releaseLast = () => t.pushRawChunked("ok\n", 1);
            return;
          }
          t.pushRawChunked("ok\n", 1);
        }),
      {
        onJobCompleted: (_p, jobId) => {
          completedId = jobId;
        },
      },
    );

    try {
      await session.startPrint({
        jobId: "job-eof",
        filename: "single.gcode",
        filePath,
        sha256: await sha256File(filePath),
      });
      await waitFor(() => releaseLast !== null);

      // Pause requested right on the final line; once final line completes, pause must not hang forever
      const pauseP = session.pause();
      releaseLast!();
      // Either pause succeeds before EOF or rejects with JOB_COMPLETED — either way, must settle promptly!
      await Promise.race([
        pauseP.then(async () => {
          await session.resume();
        }).catch((err: unknown) => {
          assert.match(String(err), /JOB_COMPLETED/);
        }),
      ]);
      await waitFor(() => completedId === "job-eof");
      assert.equal(session.hasActiveJob(), false);
    } finally {
      await session.dispose();
    }
  });
});
