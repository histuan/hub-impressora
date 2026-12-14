import {
  parseG28Flags,
  parseGcodeParams,
  parseStandardGcodeCommand,
} from "@lapin/gcode";
import type {
  PrinterOperationalState,
  PrinterStatus,
  PrinterTemperatures,
} from "@lapin/shared";
import type { SerialDaemonConfig } from "./config.js";
import {
  openAndValidateGcodeFile,
  StreamingGcodeLineSource,
} from "./gcode-line-source.js";
import {
  formatMarlinFrame,
  parseMarlinResponse,
  type MarlinParsedLine,
} from "./protocol.js";
import {
  buildSafeCancelMacro,
  buildSafePauseMacro,
  buildSafeResumeMacro,
  SAFE_CANCEL_HEATER_OFF_COMMANDS,
  type MotionLimits,
  type SavedMotionState,
} from "./safety-macros.js";
import type {
  SerialTransport,
  SerialTransportFactory,
} from "./serial-transport.js";

export interface MarlinSessionCallbacks {
  onStatusChange?: (snapshot: MarlinPrinterSnapshot) => void;
  onJobCompleted?: (printerId: string, jobId: string) => void;
  onJobFailed?: (printerId: string, jobId: string, reason: string) => void;
  onJobCanceled?: (printerId: string, jobId: string) => void;
}

export interface TerminalJobRecord {
  jobId: string;
  outcome: "completed" | "failed" | "canceled";
  reason: string | null;
  finishedAt: string;
}

export interface MarlinPrinterSnapshot {
  printerId: string;
  devicePath: string;
  baudRate: number;
  firmwareName: string | null;
  activeJobId: string | null;
  lastTerminalJob: TerminalJobRecord | null;
  status: PrinterStatus;
}

export interface StartSerialPrintParams {
  jobId: string;
  filename: string;
  filePath: string;
  sha256: string;
}

interface SentFrameEntry {
  lineNumber: number;
  command: string;
  frame: string;
}

type InFlightOutcome = "ok" | "resend_triggered";

interface InFlightCommand {
  lineNumber: number | null;
  command: string;
  allowResend: boolean;
  extendWatchdogOnBusy: boolean;
  pendingResendLine: number | null;
  rejectedByProtocol: string | null;
  ackedOk?: boolean;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
  resolve: (outcome: InFlightOutcome) => void;
  reject: (err: Error) => void;
}

interface DeferredWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

const HEAT_WAIT_CMDS = new Set(["M109", "M190"]);
const INTERRUPTIBLE_WAIT_CMDS = new Set(["M109", "M190", "M0", "M1", "G4"]);
const LONG_MOTION_CMDS = new Set(["G28", "G29", "G34", "M48", "M400"]);
const MOVE_CMDS = new Set(["G0", "G1", "G2", "G3"]);
const HEATERS_UNCONFIRMED_SUFFIX = " | HEATERS_MAY_BE_ON";

function getCanonicalBaseCmd(command: string): string | null {
  const parsed = parseStandardGcodeCommand(command);
  if (parsed === null || parsed.isOpcodeOutOfRange || parsed.hasDecimalSubcode) {
    return null;
  }
  return parsed.baseCmd;
}

function isHeatWaitCommand(command: string): boolean {
  const base = getCanonicalBaseCmd(command);
  return base !== null && HEAT_WAIT_CMDS.has(base);
}

function isInterruptibleWaitCommand(command: string): boolean {
  const base = getCanonicalBaseCmd(command);
  return base !== null && INTERRUPTIBLE_WAIT_CMDS.has(base);
}

function isLongMotionCommand(command: string): boolean {
  const base = getCanonicalBaseCmd(command);
  return base !== null && LONG_MOTION_CMDS.has(base);
}

export class MarlinPrinterSession {
  public readonly printerId: string;
  private devicePath: string;
  private baudRate: number;
  private limits: MotionLimits;
  private readonly config: SerialDaemonConfig;
  private readonly transportFactory: SerialTransportFactory;
  private readonly callbacks: MarlinSessionCallbacks;

  private transport: SerialTransport | null = null;
  private pendingTransportClose: Promise<void> | null = null;
  private unbindTransport: Array<() => void> = [];
  private connectPromise: Promise<void> | null = null;
  private bootWaitResolve: (() => void) | null = null;

  private state: PrinterOperationalState = "offline";
  private firmwareName: string | null = null;
  private temperatures: PrinterTemperatures = {
    nozzleCurrent: 0,
    nozzleTarget: 0,
    bedCurrent: 0,
    bedTarget: 0,
  };
  private nozzleTempAvailable = false;
  private bedTempAvailable = false;
  private nozzleTempUpdatedAt: string | null = null;
  private bedTempUpdatedAt: string | null = null;
  private temperaturesUpdatedAt: string | null = null;
  private progress = 0;
  private currentFilename: string | null = null;
  private activeJobId: string | null = null;
  private jobStartedAtMs: number | null = null;
  private message: string | null = null;
  private thermalAlert: string | null = null;
  private lastTerminalJob: TerminalJobRecord | null = null;
  private lastStatusEmitMs = 0;

  private lineSource: StreamingGcodeLineSource | null = null;
  private nextLineNumber = 1;
  private lastSentLineNumber = 0;
  private readonly history = new Map<number, SentFrameEntry>();
  private readonly historyOrder: number[] = [];
  private readonly resendCounts = new Map<number, number>();
  private resendQueue: SentFrameEntry[] = [];

  private inFlight: InFlightCommand | null = null;
  private startingPrint = false;
  private printLoopPromise: Promise<void> | null = null;
  private pauseRequested = false;
  private resuming = false;
  private pauseWaiters: DeferredWaiter[] = [];
  private resumeWaiter: DeferredWaiter | null = null;
  private resumeDoneWaiters: DeferredWaiter[] = [];
  private cancelRequested = false;
  private cancelPromise: Promise<void> | null = null;
  private cancelMacroPromise: Promise<{ heaterOffConfirmed: boolean }> | null = null;
  private preemptedDuringCancel = false;
  private cancelHadEnergizedHeaters = false;
  private inFlightAbortedByError = false;
  private lastOkTemperatures: Partial<PrinterTemperatures> | null = null;
  private needsIdleResync = false;
  private fatalErrorReason: string | null = null;
  private disposed = false;
  private lastTempReportMs = 0;
  private lastTempPollAttemptMs = 0;
  private idleTempPollTimer: ReturnType<typeof setInterval> | null = null;
  private idleTempPollPromise: Promise<void> | null = null;

  private motionState: SavedMotionState = createInitialMotionState();

  constructor(
    printerId: string,
    devicePath: string,
    baudRate: number,
    limits: MotionLimits,
    config: SerialDaemonConfig,
    transportFactory: SerialTransportFactory,
    callbacks: MarlinSessionCallbacks = {},
  ) {
    this.printerId = printerId;
    this.devicePath = devicePath;
    this.baudRate = baudRate;
    this.limits = { ...limits };
    this.config = config;
    this.transportFactory = transportFactory;
    this.callbacks = callbacks;
  }

  getDevicePath(): string {
    return this.devicePath;
  }

  getBaudRate(): number {
    return this.baudRate;
  }

  hasActiveJob(): boolean {
    return (
      this.startingPrint ||
      this.activeJobId !== null ||
      this.printLoopPromise !== null ||
      this.cancelPromise !== null ||
      this.cancelMacroPromise !== null ||
      this.state === "heating" ||
      this.state === "printing" ||
      this.state === "paused"
    );
  }

  updateConfig(devicePath: string, baudRate: number, limits: MotionLimits): void {
    if (this.hasActiveJob()) {
      throw new Error("PRINTER_BUSY");
    }
    const connectionChanged =
      this.devicePath !== devicePath || this.baudRate !== baudRate;
    this.devicePath = devicePath;
    this.baudRate = baudRate;
    this.limits = { ...limits };
    if (connectionChanged) {
      const hadTransport = this.transport !== null;
      const hadThermalData =
        this.nozzleTempAvailable ||
        this.bedTempAvailable ||
        this.nozzleTempUpdatedAt !== null ||
        this.bedTempUpdatedAt !== null ||
        this.temperaturesUpdatedAt !== null;
      if (hadTransport) {
        void this.closeTransportQuietly();
        this.state = "offline";
      }
      // Always invalidate prior connection's thermal availability/timestamps on port/baud change
      // (even when transport is already null after disconnect), without clearing thermalAlert or
      // zeroing energized heater targets (preserves T02-02 safety protection).
      this.nozzleTempAvailable = false;
      this.bedTempAvailable = false;
      this.nozzleTempUpdatedAt = null;
      this.bedTempUpdatedAt = null;
      this.temperaturesUpdatedAt = null;
      if (hadTransport || hadThermalData) {
        this.emitStatus(true);
      }
    }
  }

  getSnapshot(): MarlinPrinterSnapshot {
    const durationSec =
      this.jobStartedAtMs !== null
        ? Math.max(0, Math.round((Date.now() - this.jobStartedAtMs) / 1000))
        : 0;
    const estimatedTotalSec =
      durationSec > 5 && this.progress > 0.02
        ? Math.round(durationSec / this.progress)
        : null;

    return {
      printerId: this.printerId,
      devicePath: this.devicePath,
      baudRate: this.baudRate,
      firmwareName: this.firmwareName,
      activeJobId: this.activeJobId,
      lastTerminalJob: this.lastTerminalJob,
      status: {
        printerId: this.printerId,
        state: this.state,
        temperatures: { ...this.temperatures },
        temperaturesAvailable: this.nozzleTempAvailable && this.bedTempAvailable,
        temperaturesUpdatedAt: this.temperaturesUpdatedAt,
        nozzleTempAvailable: this.nozzleTempAvailable,
        bedTempAvailable: this.bedTempAvailable,
        nozzleTempUpdatedAt: this.nozzleTempUpdatedAt,
        bedTempUpdatedAt: this.bedTempUpdatedAt,
        progress: Number(this.progress.toFixed(4)),
        currentFilename: this.currentFilename,
        printDurationSec: durationSec,
        estimatedTotalSec,
        message: this.thermalAlert ?? this.message,
        updatedAt: new Date().toISOString(),
      },
    };
  }

  async ensureConnected(): Promise<void> {
    if (this.disposed) {
      throw new Error("SESSION_DISPOSED");
    }
    if (
      this.transport?.isOpen() &&
      this.state !== "offline" &&
      this.state !== "error"
    ) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this.performConnectAndHandshake().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async startPrint(params: StartSerialPrintParams): Promise<void> {
    if (this.disposed) {
      throw new Error("SESSION_DISPOSED");
    }
    if (this.hasActiveJob()) {
      throw new Error("PRINTER_BUSY");
    }

    // Reserve synchronously BEFORE any await so shutdown, updateConfig, and concurrent
    // startPrint calls immediately see hasActiveJob() === true (AGENTS.md Rule 3).
    this.startingPrint = true;
    try {
      // Open, verify SHA-256, and hold an immutable FileHandle BEFORE async connect/handshake (eliminates TOCTOU).
      const opened = await openAndValidateGcodeFile(
        params.filePath,
        this.config.gcodeBaseDir,
        params.sha256,
      );

      try {
        await this.ensureConnected();
        if (this.idleTempPollPromise) {
          await this.idleTempPollPromise.catch(() => {});
        }
        if (this.disposed) {
          throw new Error("SESSION_DISPOSED");
        }
        if (
          this.activeJobId !== null ||
          this.printLoopPromise !== null ||
          this.cancelPromise !== null ||
          this.cancelMacroPromise !== null
        ) {
          throw new Error("PRINTER_BUSY");
        }
        if (!this.transport?.isOpen() || this.state !== "idle") {
          throw new Error("PRINTER_OFFLINE");
        }
      } catch (err) {
        await opened.handle.close().catch(() => {});
        throw err;
      }

      this.resetJobBuffers();
      this.lineSource = new StreamingGcodeLineSource(
        opened.handle,
        opened.totalBytes,
      );
      const previousThermalAlert = this.thermalAlert;
      this.activeJobId = params.jobId;
      this.currentFilename = params.filename;
      this.progress = 0;
      this.jobStartedAtMs = Date.now();
      this.message = null;
      this.thermalAlert = null;
      this.pauseRequested = false;
      this.resuming = false;
      this.cancelRequested = false;
      this.inFlightAbortedByError = false;
      this.fatalErrorReason = null;
      this.state = "printing";
      this.emitStatus(true);

      try {
        await this.sendM110Sync(this.config.commandTimeoutMs);
        if (this.cancelRequested || this.disposed) {
          // cancel() arrived concurrently during M110 N0 and owns finalization.
          return;
        }
        if (this.fatalErrorReason !== null) {
          throw new Error(this.fatalErrorReason);
        }
        this.nextLineNumber = 1;
        this.lastSentLineNumber = 0;
        this.history.clear();
        this.historyOrder.length = 0;
        this.resendCounts.clear();
        this.resendQueue = [];
      } catch (err) {
        if (this.cancelRequested || this.disposed) {
          // cancel() preempted M110 N0 and owns cleanup/finalization; never leave state stuck in "error".
          return;
        }
        const reason = sanitizeReason(err, "handshake_m110_failed");
        await this.cleanupLineSource();
        this.rejectWaiters(this.pauseWaiters, new Error(reason));
        this.rejectWaiters(this.resumeDoneWaiters, new Error(reason));
        this.activeJobId = null;
        this.currentFilename = null;
        this.jobStartedAtMs = null;
        this.state = this.transport?.isOpen() ? "error" : "offline";
        this.message = reason;
        if (this.thermalAlert === null && previousThermalAlert !== null) {
          this.thermalAlert = previousThermalAlert;
        }
        this.emitStatus(true);
        throw err;
      }

      this.printLoopPromise = this.runPrintLoop(params.jobId).finally(() => {
        this.printLoopPromise = null;
      });
    } finally {
      this.startingPrint = false;
    }
  }

  async pause(): Promise<void> {
    if (!this.activeJobId) {
      throw new Error("NO_ACTIVE_JOB");
    }
    if (this.fatalErrorReason !== null) {
      throw new Error(this.fatalErrorReason);
    }
    if (this.state === "paused" && !this.resuming) {
      return;
    }
    if (this.resuming) {
      throw new Error("PRINTER_RESUMING");
    }
    if (this.state === "heating") {
      throw new Error("CANNOT_PAUSE_WHILE_HEATING");
    }
    if (this.cancelRequested) {
      throw new Error("PRINT_CANCELING");
    }

    this.pauseRequested = true;
    return new Promise<void>((resolve, reject) => {
      this.pauseWaiters.push({ resolve, reject });
    });
  }

  async resume(): Promise<void> {
    if (!this.activeJobId || this.state !== "paused") {
      throw new Error("PRINTER_NOT_PAUSED");
    }
    if (this.fatalErrorReason !== null) {
      throw new Error(this.fatalErrorReason);
    }
    if (this.cancelRequested) {
      throw new Error("PRINT_CANCELING");
    }

    this.pauseRequested = false;
    this.resuming = true;

    const donePromise = new Promise<void>((resolve, reject) => {
      this.resumeDoneWaiters.push({ resolve, reject });
    });

    if (this.resumeWaiter) {
      const waiter = this.resumeWaiter;
      this.resumeWaiter = null;
      waiter.resolve();
    }

    return donePromise;
  }

  async cancel(): Promise<void> {
    if (!this.activeJobId) {
      return;
    }
    if (this.cancelPromise) {
      return this.cancelPromise;
    }

    const cancelingJobId = this.activeJobId;
    this.cancelRequested = true;
    this.pauseRequested = false;
    this.resuming = false;
    this.rejectWaiters(this.pauseWaiters, new Error("PRINT_CANCELED"));
    this.rejectWaiters(this.resumeDoneWaiters, new Error("PRINT_CANCELED"));

    // Assign cancelPromise SYNCHRONOUSLY before any await so concurrent cancel() calls
    // share one serialized teardown and never run two safe-cancel macros simultaneously.
    this.cancelPromise = (async () => {
      await this.cleanupLineSource();

      if (this.resumeWaiter) {
        const waiter = this.resumeWaiter;
        this.resumeWaiter = null;
        waiter.resolve();
      }

      // If error-recovery safe cancel macro is already running, NEVER clobber its preemption/energized flags
      // or preempt its own in-flight commands.
      if (!this.cancelMacroPromise) {
        this.preemptedDuringCancel = this.inFlightAbortedByError;
        this.cancelHadEnergizedHeaters =
          this.state === "heating" ||
          this.temperatures.nozzleTarget > 0 ||
          this.temperatures.bedTarget > 0 ||
          (this.inFlight !== null &&
            isInterruptibleWaitCommand(this.inFlight.command));
        if (this.inFlight && this.transport?.isOpen()) {
          // Send M108 ONLY for interruptible wait/heating commands (M109/M190/M0/G4/etc.),
          // NEVER for motion commands (G28/G29/G1/M400) just because Marlin emitted `busy: processing`.
          const shouldSendM108 =
            isInterruptibleWaitCommand(this.inFlight.command) ||
            this.state === "heating";

          if (shouldSendM108) {
            const m108WriteTimeoutMs = Math.min(
              2_000,
              Math.max(100, Math.floor(this.config.cancelMacroTimeoutMs / 4)),
            );
            await this.writeRawWithTimeout(
              this.transport,
              "M108\n",
              m108WriteTimeoutMs,
            );
          }

          // For motion commands (G28/G29/long G1), wait generously so Marlin's legitimate `ok`
          // arrives cleanly without leaving an orphan `ok` on the serial wire.
          const abortGraceMs = shouldSendM108
            ? Math.min(
                500,
                Math.max(50, Math.floor(this.config.cancelMacroTimeoutMs / 4)),
              )
            : Math.min(
                15_000,
                Math.max(100, Math.floor(this.config.cancelMacroTimeoutMs * 0.6)),
              );
          const preempted = await this.waitForInFlightOrPreempt(abortGraceMs);
          this.preemptedDuringCancel = this.preemptedDuringCancel || preempted;
        }
      }

      if (this.printLoopPromise) {
        await this.printLoopPromise.catch(() => {});
      }

      let heaterOffConfirmed = true;
      if (!this.disposed && this.activeJobId === cancelingJobId) {
        const res = await this.executeSafeCancelMacro();
        heaterOffConfirmed = res.heaterOffConfirmed;
      }

      // If the transport died during cancel/failsafe (e.g. internal write timeout), wait for
      // clean FD/flock teardown and unbind listeners BEFORE finalizing so late close/error
      // events can never overwrite MARLIN_CANCEL_UNCONFIRMED.
      if (
        !this.disposed &&
        ((this.transport && !this.transport.isOpen()) ||
          this.pendingTransportClose !== null)
      ) {
        await this.closeTransportQuietly();
      }

      if (!this.disposed && this.activeJobId === cancelingJobId) {
        if (heaterOffConfirmed) {
          this.finalizeTerminalJob(cancelingJobId, "canceled", null);
        } else {
          // Firmware never acknowledged M104/M140 S0 (e.g. wedged in M109/M190 without EMERGENCY_PARSER).
          // Never lie with "idle" / 0 C targets; surface explicit error requiring physical verification.
          const unconfirmedReason =
            "MARLIN_CANCEL_UNCONFIRMED: heaters may still be energized; verify printer physically";
          this.thermalAlert = unconfirmedReason;
          this.finalizeTerminalJob(cancelingJobId, "failed", unconfirmedReason);
        }
      }
    })().finally(() => {
      this.cancelPromise = null;
    });

    return this.cancelPromise;
  }

  async resetError(): Promise<void> {
    if (this.disposed) {
      throw new Error("SESSION_DISPOSED");
    }
    if (this.hasActiveJob()) {
      throw new Error("PRINTER_BUSY");
    }
    this.fatalErrorReason = null;
    this.message = null;
    this.thermalAlert = null;
    await this.closeTransportQuietly();
    this.state = "offline";
    await this.ensureConnected();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.bootWaitResolve) {
      this.bootWaitResolve();
    }
    await this.cleanupLineSource();
    this.rejectWaiters(this.pauseWaiters, new Error("SESSION_DISPOSED"));
    this.rejectWaiters(this.resumeDoneWaiters, new Error("SESSION_DISPOSED"));
    if (this.resumeWaiter) {
      const waiter = this.resumeWaiter;
      this.resumeWaiter = null;
      waiter.reject(new Error("SESSION_DISPOSED"));
    }
    this.abortInFlight(new Error("SESSION_DISPOSED"));
    await this.closeTransportQuietly();
    this.state = "offline";
  }

  private async performConnectAndHandshake(): Promise<void> {
    await this.closeTransportQuietly();
    this.fatalErrorReason = null;
    this.inFlightAbortedByError = false;
    this.needsIdleResync = false;

    const connectDevicePath = this.devicePath;
    const connectBaudRate = this.baudRate;
    const transport = this.transportFactory(connectDevicePath, connectBaudRate);
    this.transport = transport;
    this.unbindTransport = [
      transport.onLine((line) => this.handleIncomingLine(line)),
      transport.onError((err) => this.handleTransportFailure(err)),
      transport.onClose(() => this.handleTransportClose()),
    ];

    this.state = "offline";
    this.message = "connecting";

    // Short dedicated handshake timeout so unresponsive MCUs / unpowered boards fail fast
    // (< 15s) instead of exceeding Hub's 45s IPC timeout and risking phantom prints.
    const handshakeTimeoutMs = Math.min(this.config.commandTimeoutMs, 5_000);

    // Snapshot offline historical readings before invalidating for the new connection so
    // failed open() retries while unplugged preserve historical offline readings, whereas
    // any newly opened connection starts with clean thermal availability (A02).
    const prevThermal = {
      nozzleTempAvailable: this.nozzleTempAvailable,
      bedTempAvailable: this.bedTempAvailable,
      nozzleTempUpdatedAt: this.nozzleTempUpdatedAt,
      bedTempUpdatedAt: this.bedTempUpdatedAt,
      temperaturesUpdatedAt: this.temperaturesUpdatedAt,
    };
    this.nozzleTempAvailable = false;
    this.bedTempAvailable = false;
    this.nozzleTempUpdatedAt = null;
    this.bedTempUpdatedAt = null;
    this.temperaturesUpdatedAt = null;

    let openedNewConnection = false;

    try {
      await transport.open();
      openedNewConnection = true;
      await this.waitForDtrBoot();
      if (this.disposed) {
        throw new Error("SESSION_DISPOSED");
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }

      this.resetJobBuffers();
      await this.sendM110Sync(handshakeTimeoutMs);

      this.nextLineNumber = 1;
      await this.sendSingleCommand(this.allocateLineNumber(), "M115", {
        timeoutMs: handshakeTimeoutMs,
        allowResend: false,
      });
      // M155 S2 enables auto-temperature reporting on Marlin 2.x; tolerate stock builds without it
      // and fall back to periodic M105 polling if no temperature report arrives.
      try {
        await this.sendSingleCommand(this.allocateLineNumber(), "M155 S2", {
          timeoutMs: handshakeTimeoutMs,
          allowResend: false,
        });
      } catch {
        // Non-fatal: fallback M105 polling handles stock firmware without AUTO_REPORT_TEMPERATURES.
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }

      if (!this.disposed && this.transport === transport && transport.isOpen()) {
        this.lastTempReportMs = Date.now();
        this.lastTempPollAttemptMs = Date.now();
        this.startIdleTempPollTimer();
        // Keep printer in `error` while an unconfirmed thermal alert is active so both
        // backend print-guard and the UI surface the alert and allow explicit resetError().
        this.state = this.thermalAlert !== null ? "error" : "idle";
        this.message = null;
        this.emitStatus(true);
      }
    } catch (err) {
      const fatalReason = this.fatalErrorReason;
      await this.closeTransportQuietly();
      if (
        !openedNewConnection &&
        this.devicePath === connectDevicePath &&
        this.baudRate === connectBaudRate &&
        !this.nozzleTempAvailable &&
        !this.bedTempAvailable
      ) {
        this.nozzleTempAvailable = prevThermal.nozzleTempAvailable;
        this.bedTempAvailable = prevThermal.bedTempAvailable;
        this.nozzleTempUpdatedAt = prevThermal.nozzleTempUpdatedAt;
        this.bedTempUpdatedAt = prevThermal.bedTempUpdatedAt;
        this.temperaturesUpdatedAt = prevThermal.temperaturesUpdatedAt;
      }
      if (!this.disposed) {
        if (fatalReason !== null) {
          this.state = "error";
          this.message = fatalReason;
        } else {
          this.state = "offline";
          this.message = sanitizeReason(err, "serial_connect_failed");
        }
        this.emitStatus(true);
      }
      throw err;
    }
  }

  private async sendM110Sync(timeoutMs: number): Promise<void> {
    const maxAttempts = 2;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }
      if (this.disposed || !this.transport?.isOpen()) {
        throw new Error("USB_DISCONNECTED");
      }
      try {
        await this.sendSingleCommand(0, "M110 N0", {
          timeoutMs,
          allowResend: false,
        });
        return;
      } catch (err) {
        lastErr = err;
        if (this.cancelRequested || this.disposed || this.fatalErrorReason !== null) {
          throw this.fatalErrorReason !== null ? new Error(this.fatalErrorReason) : err;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("M110_SYNC_FAILED");
  }

  private waitForDtrBoot(): Promise<void> {
    if (this.config.dtrSettleMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let postBootTimer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (postBootTimer !== null) {
          clearTimeout(postBootTimer);
          postBootTimer = null;
        }
        this.bootWaitResolve = null;
        resolve();
      };
      const timer = setTimeout(done, this.config.dtrSettleMs);
      // On real Marlin 2.x boards (dtrSettleMs >= 500), `start` arrives early in setup()
      // before DWIN LCD / EEPROM init completes; wait briefly to absorb boot banner / MINTEMP.
      const postBootSettleMs =
        this.config.dtrSettleMs >= 500
          ? Math.min(600, Math.floor(this.config.dtrSettleMs / 3))
          : 0;
      this.bootWaitResolve = () => {
        if (
          settled ||
          this.disposed ||
          this.fatalErrorReason !== null ||
          !this.transport?.isOpen() ||
          postBootSettleMs <= 0
        ) {
          done();
          return;
        }
        if (postBootTimer === null) {
          postBootTimer = setTimeout(done, postBootSettleMs);
        }
      };
    });
  }

  /**
   * Sends a numbered command with full Resend rewind + retry draining.
   * Used identically by both the main print loop and safe pause/resume macros.
   */
  private async sendReliableCommand(
    command: string,
    timeoutMs: number,
  ): Promise<void> {
    const lineNumber = this.allocateLineNumber();
    const frame = formatMarlinFrame(lineNumber, command);
    const initialEntry: SentFrameEntry = { lineNumber, command, frame };
    this.recordHistory(initialEntry);
    this.lastSentLineNumber = Math.max(this.lastSentLineNumber, lineNumber);

    let pending: SentFrameEntry | undefined = initialEntry;

    while (pending) {
      if (this.cancelRequested || this.disposed) {
        return;
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }

      const outcome = await this.sendPreparedFrame(pending, {
        timeoutMs,
        allowResend: true,
        extendWatchdogOnBusy: true,
      });

      if (outcome === "ok") {
        this.resendCounts.delete(pending.lineNumber);
        if (this.message?.startsWith("busy:")) {
          this.message = null;
        }
        pending = this.resendQueue.shift();
      } else {
        // Resend rewound this.resendQueue starting at the requested line.
        pending = this.resendQueue.shift();
      }
    }
  }

  private async runPrintLoop(jobId: string): Promise<void> {
    try {
      while (
        !this.cancelRequested &&
        !this.disposed &&
        this.activeJobId === jobId
      ) {
        if (this.fatalErrorReason !== null) {
          throw new Error(this.fatalErrorReason);
        }
        if (this.pauseRequested) {
          await this.handlePauseBoundary(jobId);
          if (
            this.cancelRequested ||
            this.disposed ||
            this.activeJobId !== jobId
          ) {
            return;
          }
          if (this.fatalErrorReason !== null) {
            throw new Error(this.fatalErrorReason);
          }
        }

        const next = this.lineSource
          ? await this.lineSource.nextCommand()
          : null;
        // Re-check lifecycle immediately after disk await: USB disconnect, cancel, or dispose
        // may have terminated the job while nextCommand() was pending.
        if (
          this.cancelRequested ||
          this.disposed ||
          this.activeJobId !== jobId
        ) {
          return;
        }
        if (this.fatalErrorReason !== null) {
          throw new Error(this.fatalErrorReason);
        }
        if (!next) {
          break;
        }

        this.progress = this.lineSource
          ? this.lineSource.getProgress()
          : this.progress;

        const isHeatWait = isHeatWaitCommand(next.command);
        this.updatePreCommandTargets(next.command);
        if (isHeatWait && this.state !== "heating") {
          this.state = "heating";
          this.emitStatus(true);
        } else if (!isHeatWait && this.state !== "printing") {
          this.state = "printing";
          this.emitStatus(true);
        }

        await this.sendReliableCommand(
          next.command,
          this.getCommandTimeoutMs(next.command),
        );

        if (
          this.cancelRequested ||
          this.disposed ||
          this.activeJobId !== jobId
        ) {
          return;
        }

        this.updateMotionStateFromCommand(next.command);
        if (isHeatWait && this.state === "heating") {
          this.state = "printing";
          this.emitStatus(true);
        } else {
          this.emitStatus(false);
        }

        // Stock Marlin fallback: if firmware has no M155 auto-report, inject periodic M105 cleanly
        // between G-code commands so live nozzle/bed temperatures never stay stuck at 0 C.
        if (this.shouldPollFallbackTemp()) {
          this.lastTempPollAttemptMs = Date.now();
          await this.sendReliableCommand("M105", this.config.commandTimeoutMs);
        }
      }

      if (
        this.cancelRequested ||
        this.disposed ||
        this.activeJobId !== jobId
      ) {
        return;
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }

      await this.cleanupLineSource();

      // Wait for Marlin's motion planner to finish executing all queued moves before marking completed (R01).
      await this.sendReliableCommand("M400", this.getCommandTimeoutMs("M400"));

      if (
        this.cancelRequested ||
        this.disposed ||
        this.activeJobId !== jobId
      ) {
        return;
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }

      this.progress = 1;
      this.finalizeTerminalJob(jobId, "completed", null);
    } catch (err) {
      if (this.cancelRequested || this.disposed) {
        return;
      }

      const hadEnergizedHeaters =
        this.temperatures.nozzleTarget > 0 ||
        this.temperatures.bedTarget > 0 ||
        this.state === "heating";
      const inFlightPreempted =
        this.inFlightAbortedByError ||
        (err instanceof Error &&
          err.message.startsWith("MARLIN_WATCHDOG_TIMEOUT"));
      let reason = sanitizeReason(err, "serial_print_failed");
      await this.cleanupLineSource();
      this.resuming = false;
      this.rejectWaiters(this.pauseWaiters, new Error(reason));
      this.rejectWaiters(this.resumeDoneWaiters, new Error(reason));

      let heaterOffConfirmed = !hadEnergizedHeaters;
      if (this.transport?.isOpen()) {
        if (inFlightPreempted) {
          this.cancelHadEnergizedHeaters = hadEnergizedHeaters;
          this.preemptedDuringCancel = true;
        }
        const cancelResult = await this.executeSafeCancelMacro();
        heaterOffConfirmed = cancelResult.heaterOffConfirmed;
      } else {
        heaterOffConfirmed = !hadEnergizedHeaters;
      }

      if (
        !this.disposed &&
        ((this.transport && !this.transport.isOpen()) ||
          this.pendingTransportClose !== null)
      ) {
        await this.closeTransportQuietly();
      }

      if (!this.disposed && this.activeJobId === jobId) {
        if (!heaterOffConfirmed) {
          reason = appendHeatersUnconfirmedSuffix(reason);
          this.thermalAlert = reason;
        }
        this.finalizeTerminalJob(jobId, "failed", reason);
      }
    }
  }

  private async handlePauseBoundary(jobId: string): Promise<void> {
    const savedNozzleTarget = this.temperatures.nozzleTarget;
    const savedBedTarget = this.temperatures.bedTarget;
    const pausePlan = buildSafePauseMacro(
      this.limits,
      this.motionState,
      this.temperatures.nozzleCurrent,
    );
    const savedBeforePause: SavedMotionState = {
      ...this.motionState,
      zLiftApplied: pausePlan.zLiftApplied,
      retractedE: pausePlan.retractedE,
      parkedXY: pausePlan.parkedXY,
    };

    try {
      for (const cmd of pausePlan.commands) {
        if (
          this.cancelRequested ||
          this.disposed ||
          this.activeJobId !== jobId
        ) {
          return;
        }
        await this.sendReliableCommand(cmd, this.config.commandTimeoutMs);
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }
      if (
        this.cancelRequested ||
        this.disposed ||
        this.activeJobId !== jobId
      ) {
        return;
      }
      // Record active pause state so a subsequent cancel() clamps Z travel and restores M84 S120.
      this.motionState.zLiftApplied = pausePlan.zLiftApplied;
      this.motionState.parkedXY = pausePlan.parkedXY;
      this.state = "paused";
      this.message = "paused";
      this.emitStatus(true);
      this.resolveWaiters(this.pauseWaiters);
    } catch (err) {
      this.rejectWaiters(
        this.pauseWaiters,
        err instanceof Error ? err : new Error(String(err)),
      );
      throw err;
    }

    // Wait for resume(), cancel(), fatal firmware error, or USB disconnect.
    await new Promise<void>((resolve, reject) => {
      if (this.fatalErrorReason !== null) {
        reject(new Error(this.fatalErrorReason));
        return;
      }
      if (
        this.cancelRequested ||
        this.disposed ||
        this.activeJobId !== jobId ||
        !this.pauseRequested
      ) {
        resolve();
        return;
      }
      this.resumeWaiter = { resolve, reject };
    });

    if (this.fatalErrorReason !== null) {
      this.resuming = false;
      throw new Error(this.fatalErrorReason);
    }
    if (
      this.cancelRequested ||
      this.disposed ||
      this.activeJobId !== jobId
    ) {
      this.resuming = false;
      return;
    }

    try {
      // Refresh nozzle temp/target before building resume macro on firmware without M155 auto-report.
      if (this.shouldPollFallbackTemp()) {
        this.lastTempPollAttemptMs = Date.now();
        await this.sendReliableCommand("M105", this.config.commandTimeoutMs).catch(
          () => {},
        );
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }
      if (
        this.cancelRequested ||
        this.disposed ||
        this.activeJobId !== jobId
      ) {
        this.resuming = false;
        return;
      }
      const resumeCommands = buildSafeResumeMacro(savedBeforePause, this.limits, {
        currentNozzleTemp: this.temperatures.nozzleCurrent,
        currentNozzleTarget: this.temperatures.nozzleTarget,
        targetNozzleTemp: savedNozzleTarget,
        currentBedTemp: this.temperatures.bedCurrent,
        currentBedTarget: this.temperatures.bedTarget,
        targetBedTemp: savedBedTarget,
      });
      for (const cmd of resumeCommands) {
        if (this.fatalErrorReason !== null) {
          throw new Error(this.fatalErrorReason);
        }
        if (
          this.cancelRequested ||
          this.disposed ||
          this.activeJobId !== jobId
        ) {
          this.resuming = false;
          return;
        }
        if (isHeatWaitCommand(cmd)) {
          this.updatePreCommandTargets(cmd);
          this.state = "heating";
          this.emitStatus(true);
        }
        await this.sendReliableCommand(cmd, this.getCommandTimeoutMs(cmd));
      }
      if (this.fatalErrorReason !== null) {
        throw new Error(this.fatalErrorReason);
      }
      if (
        this.cancelRequested ||
        this.disposed ||
        this.activeJobId !== jobId
      ) {
        this.resuming = false;
        return;
      }

      this.motionState = {
        ...savedBeforePause,
        zLiftApplied: 0,
        retractedE: 0,
        parkedXY: false,
      };
      this.resuming = false;
      this.state = "printing";
      this.message = null;
      this.emitStatus(true);
      this.resolveWaiters(this.resumeDoneWaiters);
    } catch (err) {
      this.resuming = false;
      this.rejectWaiters(
        this.resumeDoneWaiters,
        err instanceof Error ? err : new Error(String(err)),
      );
      throw err;
    }
  }

  private async executeSafeCancelMacro(): Promise<{
    heaterOffConfirmed: boolean;
  }> {
    if (this.cancelMacroPromise) {
      return this.cancelMacroPromise;
    }

    this.cancelMacroPromise = this.runSafeCancelMacroOnce().finally(() => {
      this.cancelMacroPromise = null;
    });
    return this.cancelMacroPromise;
  }

  private async runSafeCancelMacroOnce(): Promise<{
    heaterOffConfirmed: boolean;
  }> {
    const transport = this.transport;
    if (!transport?.isOpen()) {
      return { heaterOffConfirmed: false };
    }

    const macro = buildSafeCancelMacro(this.limits, this.motionState);
    const heaterOffCommands = macro.slice(
      0,
      SAFE_CANCEL_HEATER_OFF_COMMANDS.length,
    );
    const postCooldownCommands = macro.slice(
      SAFE_CANCEL_HEATER_OFF_COMMANDS.length,
    );
    const perCommandTimeoutMs = Math.max(
      100,
      Math.floor(this.config.cancelMacroTimeoutMs / (macro.length + 3)),
    );

    this.resendQueue = [];
    this.nextLineNumber = 1;

    // 1. Re-synchronize line counter with M110 N0 (retried once on checksum/line error).
    // extendWatchdogOnBusy MUST be false so M109/M155 temp or busy spam can never starve heater-off failsafe!
    let synced = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (!transport.isOpen() || this.transport !== transport) {
        return { heaterOffConfirmed: false };
      }
      try {
        await this.sendSingleCommand(0, "M110 N0", {
          timeoutMs: perCommandTimeoutMs,
          allowResend: false,
          extendWatchdogOnBusy: false,
        });
        synced = true;
        break;
      } catch {
        // Retry once, then fall back to unnumbered heater-off commands below.
      }
    }

    let heaterOffFailure = !synced;

    if (synced) {
      // 1a. Heater and fan shutdown commands (M104 S0, M140 S0, M106 S0) ALWAYS run first.
      for (const cmd of heaterOffCommands) {
        if (!transport.isOpen() || this.transport !== transport) {
          heaterOffFailure = true;
          break;
        }
        let cmdOk = false;
        for (let t = 0; t < 2; t += 1) {
          if (!transport.isOpen() || this.transport !== transport) break;
          try {
            const lineNo = this.allocateLineNumber();
            await this.sendSingleCommand(lineNo, cmd, {
              timeoutMs: perCommandTimeoutMs,
              allowResend: false,
              extendWatchdogOnBusy: false,
            });
            cmdOk = true;
            break;
          } catch {
            // If a numbered heater-off line was rejected, try re-syncing M110 N0 once
            if (
              t + 1 < 2 &&
              transport.isOpen() &&
              this.transport === transport
            ) {
              try {
                await this.sendSingleCommand(0, "M110 N0", {
                  timeoutMs: perCommandTimeoutMs,
                  allowResend: false,
                  extendWatchdogOnBusy: false,
                });
                this.nextLineNumber = 1;
              } catch {
                // Fall through to unnumbered fallback below.
              }
            }
          }
        }
        if (!cmdOk) {
          heaterOffFailure = true;
        }
      }
    }

    // 1b. If an in-flight command was forcibly preempted/timed out before its `ok` arrived
    // while heaters were energized, an orphan `ok` from the preempted command or M108 can
    // falsely acknowledge M110/M104/M140. Verify explicit 0 C targets via M105 IMMEDIATELY
    // after M104/M140/M106 S0 and BEFORE park/M84 (Marlin M84 calls planner.synchronize()
    // and can block for ~5 s, which would otherwise starve M105 and raise false HEATERS_MAY_BE_ON).
    if (
      !heaterOffFailure &&
      this.preemptedDuringCancel &&
      this.cancelHadEnergizedHeaters
    ) {
      let verifiedZeroTargets = false;
      for (let probe = 0; probe < 3; probe += 1) {
        if (!transport.isOpen() || this.transport !== transport) break;
        this.lastOkTemperatures = null;
        try {
          const lineNo = this.allocateLineNumber();
          await this.sendSingleCommand(lineNo, "M105", {
            timeoutMs: perCommandTimeoutMs,
            allowResend: false,
            extendWatchdogOnBusy: false,
          });
          const reported = this.lastOkTemperatures as Partial<PrinterTemperatures> | null;
          if (
            reported !== null &&
            reported.nozzleTarget === 0 &&
            (reported.bedTarget === 0 ||
              (reported.bedTarget === undefined && this.temperatures.bedTarget === 0))
          ) {
            verifiedZeroTargets = true;
            break;
          }
        } catch (err) {
          if (!transport.isOpen() || this.transport !== transport) {
            break;
          }
          // If Marlin rejected the line number or checksum, re-sync M110 N0 before
          // the next M105 probe so subsequent attempts do not fail on LastN+1 mismatch.
          if (
            probe + 1 < 3 &&
            err instanceof Error &&
            err.message.startsWith("MARLIN_PROTOCOL_REJECTED")
          ) {
            try {
              await this.sendSingleCommand(0, "M110 N0", {
                timeoutMs: perCommandTimeoutMs,
                allowResend: false,
                extendWatchdogOnBusy: false,
              });
              this.nextLineNumber = 1;
            } catch {
              if (!transport.isOpen() || this.transport !== transport) {
                break;
              }
            }
          }
        }
      }
      if (!verifiedZeroTargets) {
        heaterOffFailure = true;
      }
    }

    // 1c. Lift Z, park XY, and disable steppers AFTER heater shutdown (and M105 check) succeeded.
    if (synced && !heaterOffFailure) {
      for (const cmd of postCooldownCommands) {
        if (!transport.isOpen() || this.transport !== transport) {
          break;
        }
        try {
          const lineNo = this.allocateLineNumber();
          await this.sendSingleCommand(lineNo, cmd, {
            timeoutMs: perCommandTimeoutMs,
            allowResend: false,
            extendWatchdogOnBusy: false,
          });
        } catch {
          // Non-heater motion/M84 timeout must not negate already-confirmed heater shutdown.
        }
      }
    }

    // 2. Unnumbered failsafe: if numbered M110/heater-off sync or M105 check failed,
    // send raw unnumbered heater-off commands which Marlin executes regardless of LastN.
    if (heaterOffFailure && transport.isOpen() && this.transport === transport) {
      for (const safeCmd of ["M104 S0\n", "M140 S0\n", "M106 S0\n"]) {
        if (!transport.isOpen() || this.transport !== transport) break;
        const wrote = await this.writeRawWithTimeout(
          transport,
          safeCmd,
          perCommandTimeoutMs,
        );
        if (!wrote) {
          break;
        }
      }
    }

    // Only zero reported heater targets when firmware actually acknowledged heater-off commands!
    if (!heaterOffFailure) {
      this.temperatures.nozzleTarget = 0;
      this.temperatures.bedTarget = 0;
    }

    return { heaterOffConfirmed: !heaterOffFailure };
  }

  private finalizeTerminalJob(
    jobId: string,
    outcome: "completed" | "failed" | "canceled",
    reason: string | null,
  ): void {
    if (this.disposed) {
      return;
    }
    const finishedAt = new Date().toISOString();
    this.lastTerminalJob = {
      jobId,
      outcome,
      reason,
      finishedAt,
    };
    this.activeJobId = null;
    this.currentFilename = null;
    this.jobStartedAtMs = null;
    this.pauseRequested = false;
    this.resuming = false;
    this.cancelRequested = false;
    this.preemptedDuringCancel = false;
    this.cancelHadEnergizedHeaters = false;
    this.inFlightAbortedByError = false;
    this.fatalErrorReason = null;
    this.resendQueue = [];

    const terminalWaiterErr = new Error(
      outcome === "canceled" ? "PRINT_CANCELED" : `JOB_${outcome.toUpperCase()}`,
    );
    this.rejectWaiters(this.pauseWaiters, terminalWaiterErr);
    this.rejectWaiters(this.resumeDoneWaiters, terminalWaiterErr);

    if (outcome === "failed") {
      this.state = this.transport?.isOpen() ? "error" : "offline";
      this.message = reason;
    } else {
      this.state = this.transport?.isOpen() ? "idle" : "offline";
      this.message = null;
    }

    this.emitStatus(true);

    if (outcome === "completed") {
      this.callbacks.onJobCompleted?.(this.printerId, jobId);
    } else if (outcome === "failed") {
      this.callbacks.onJobFailed?.(
        this.printerId,
        jobId,
        reason ?? "serial_print_failed",
      );
    } else {
      this.callbacks.onJobCanceled?.(this.printerId, jobId);
    }
  }

  private handleIncomingLine(rawLine: string): void {
    if (this.disposed) {
      return;
    }
    const parsed = parseMarlinResponse(rawLine);

    if (parsed.kind === "boot") {
      if (this.bootWaitResolve) {
        this.bootWaitResolve();
        return;
      }
      // MCU reboot / brownout immediately invalidates physical axis homing.
      this.motionState.homedX = false;
      this.motionState.homedY = false;
      this.motionState.homedZ = false;
      // Unexpected MCU reboot / brownout mid-print MUST abort immediately instead of letting
      // Marlin's `Resend: 1` rewind history and re-execute G28 over the in-progress part!
      if (
        (this.activeJobId || this.printLoopPromise) &&
        !this.cancelRequested &&
        !this.cancelMacroPromise &&
        this.fatalErrorReason === null
      ) {
        this.handleFatalFirmwareError({
          kind: "fatal_error",
          reason: "MARLIN_UNEXPECTED_REBOOT: printer restarted mid-print",
          raw: rawLine,
        });
      } else if (!this.activeJobId && !this.printLoopPromise) {
        // Idle MCU reboot resets Marlin's gcode_LastN and disables M155 auto-temp; resync on next poll.
        this.needsIdleResync = true;
      }
      return;
    }

    if (parsed.kind === "firmware") {
      this.firmwareName = parsed.firmwareName;
      return;
    }

    if (parsed.kind === "temperature") {
      this.applyTemperatures(parsed.temperatures);
      // During M109/M190 heating on Marlin builds without HOST_KEEPALIVE_FEATURE,
      // temperature reports prove the firmware is alive and heating — NEVER extend
      // watchdog for non-heat or cancel-macro commands.
      if (
        this.state === "heating" &&
        this.inFlight &&
        this.inFlight.extendWatchdogOnBusy &&
        isHeatWaitCommand(this.inFlight.command)
      ) {
        this.resetInFlightWatchdog(this.config.busyTimeoutMs);
      }
      this.emitStatus(true);
      return;
    }

    if (parsed.kind === "ok") {
      this.lastOkTemperatures = parsed.temperatures;
      if (parsed.temperatures) {
        this.applyTemperatures(parsed.temperatures);
        this.emitStatus(this.state === "idle");
      }
      this.handleOkResponse(parsed.lineNumber);
      return;
    }

    if (parsed.kind === "busy") {
      this.handleBusyResponse(parsed.detail);
      return;
    }

    if (parsed.kind === "protocol_error") {
      this.handleProtocolError(parsed.reason);
      return;
    }

    if (parsed.kind === "resend") {
      this.handleResendResponse(parsed.lineNumber);
      return;
    }

    if (parsed.kind === "fatal_error") {
      this.handleFatalFirmwareError(parsed);
      return;
    }
  }

  private handleOkResponse(okLineNumber: number | null): void {
    const current = this.inFlight;
    if (!current) {
      return;
    }
    // If firmware explicitly echoes `ok N<n>`, ignore stale acks for a previous line.
    if (
      okLineNumber !== null &&
      current.lineNumber !== null &&
      okLineNumber !== current.lineNumber &&
      current.pendingResendLine === null &&
      current.rejectedByProtocol === null
    ) {
      return;
    }
    this.clearInFlightTimers(current);
    this.inFlight = null;
    if (current.rejectedByProtocol !== null) {
      current.reject(new Error(current.rejectedByProtocol));
      return;
    }
    if (current.pendingResendLine !== null) {
      current.resolve("resend_triggered");
      return;
    }
    current.ackedOk = true;
    current.resolve("ok");
  }

  private handleProtocolError(reason: string): void {
    const current = this.inFlight;
    if (!current) return;
    if (!current.allowResend) {
      // Never allow a rejected non-resendable command (e.g. M110 N0 / cancel macro)
      // to resolve as "ok" when Marlin emits the trailing `ok` after `Resend:`.
      // Wait for Marlin's trailing `ok` (bounded by existing watchdogTimer) so no late `ok`
      // can shift lockstep into the next retry command.
      current.rejectedByProtocol = `MARLIN_PROTOCOL_REJECTED: ${reason}`;
      return;
    }
    this.resetInFlightWatchdog(this.config.commandTimeoutMs);
  }

  private handleBusyResponse(detail: string): void {
    if (this.inFlight?.extendWatchdogOnBusy) {
      this.resetInFlightWatchdog(this.config.busyTimeoutMs);
    }
    this.message = `busy: ${detail}`;
    this.emitStatus(true);
  }

  private handleResendResponse(requestedLine: number): void {
    const current = this.inFlight;
    if (!current) {
      return;
    }
    if (!current.allowResend) {
      current.rejectedByProtocol = `MARLIN_PROTOCOL_REJECTED: Resend ${requestedLine}`;
      return;
    }

    const retries = (this.resendCounts.get(requestedLine) ?? 0) + 1;
    this.resendCounts.set(requestedLine, retries);

    if (retries > this.config.maxResendRetriesPerLine) {
      this.inFlightAbortedByError = true;
      this.abortInFlight(
        new Error(
          `MARLIN_RESEND_LIMIT_EXCEEDED: line ${requestedLine} exceeded ${this.config.maxResendRetriesPerLine} retries`,
        ),
      );
      return;
    }

    if (!this.history.has(requestedLine)) {
      this.inFlightAbortedByError = true;
      this.abortInFlight(
        new Error(
          `MARLIN_RESEND_OUT_OF_WINDOW: line ${requestedLine} is not in history buffer`,
        ),
      );
      return;
    }

    const rewound: SentFrameEntry[] = [];
    const upperBound = Math.max(
      this.lastSentLineNumber,
      current.lineNumber ?? requestedLine,
    );
    for (let n = requestedLine; n <= upperBound; n += 1) {
      const entry = this.history.get(n);
      if (!entry) {
        this.inFlightAbortedByError = true;
        this.abortInFlight(
          new Error(
            `MARLIN_RESEND_OUT_OF_WINDOW: missing line ${n} during rewind from ${requestedLine}`,
          ),
        );
        return;
      }
      rewound.push(entry);
    }

    this.resendQueue = rewound;
    current.pendingResendLine = requestedLine;
    // Wait strictly for Marlin's trailing `ok` up to commandTimeoutMs (no premature short timer)
    // so a delayed trailing `ok` can never shift lockstep by +1 command.
    this.resetInFlightWatchdog(this.config.commandTimeoutMs);
  }

  private handleFatalFirmwareError(
    parsed: Extract<MarlinParsedLine, { kind: "fatal_error" }>,
  ): void {
    const err = new Error(`MARLIN_FATAL_ERROR: ${parsed.reason}`);
    if (this.fatalErrorReason === null) {
      this.fatalErrorReason = err.message;
    }

    // Never abort the active safe-cancel heater-off macro on trailing firmware kill/boot lines.
    if (this.cancelMacroPromise !== null) {
      return;
    }

    if (this.inFlight) {
      this.inFlightAbortedByError = true;
      this.abortInFlight(err);
      return;
    }

    // If paused inside runPrintLoop, reject resumeWaiter so runPrintLoop's catch block
    // runs executeSafeCancelMacro() and finalizes the job as "failed" ONCE (never running resume!).
    if (this.resumeWaiter) {
      const waiter = this.resumeWaiter;
      this.resumeWaiter = null;
      waiter.reject(err);
      return;
    }

    // If runPrintLoop (or startPrint) owns the active job, leave lineSource intact so
    // runPrintLoop's fatalErrorReason guard throws into its catch block (never hitting EOF/completed).
    if (this.printLoopPromise || this.activeJobId) {
      this.rejectWaiters(this.pauseWaiters, err);
      this.rejectWaiters(this.resumeDoneWaiters, err);
      return;
    }

    // Idle printer received asynchronous fatal error (e.g. sensor fault while idle)
    this.state = "error";
    this.message = err.message;
    this.emitStatus(true);
  }

  private handleTransportFailure(err: Error): void {
    const reason = sanitizeReason(err, "serial_io_error");
    this.handleTransportDisconnect(`SERIAL_IO_ERROR: ${reason}`);
  }

  private handleTransportClose(): void {
    if (this.disposed) {
      return;
    }
    if (
      !this.activeJobId &&
      this.state === "offline" &&
      (this.message?.startsWith("SERIAL_IO_ERROR:") ||
        this.message?.startsWith("MARLIN_CANCEL_UNCONFIRMED:"))
    ) {
      return;
    }
    this.handleTransportDisconnect("USB_DISCONNECTED");
  }

  private handleTransportDisconnect(reason: string): void {
    const err = new Error(reason);
    // Detach and drop the dead transport synchronously so isOpen() immediately becomes false,
    // preventing finalizeTerminalJob from reporting "error" or runPrintLoop from writing to a dead FD.
    this.stopIdleTempPollTimer();
    for (const unbind of this.unbindTransport.splice(0)) {
      unbind();
    }
    const deadTransport = this.transport;
    this.transport = null;
    if (deadTransport) {
      this.trackTransportClose(deadTransport);
    }
    if (this.bootWaitResolve) {
      this.bootWaitResolve();
    }
    void this.cleanupLineSource();
    this.rejectWaiters(this.pauseWaiters, err);
    this.rejectWaiters(this.resumeDoneWaiters, err);

    if (this.resumeWaiter) {
      const waiter = this.resumeWaiter;
      this.resumeWaiter = null;
      waiter.reject(err);
    }

    if (this.inFlight) {
      this.abortInFlight(err);
    }

    const energized =
      this.temperatures.nozzleTarget > 0 ||
      this.temperatures.bedTarget > 0 ||
      this.state === "heating";

    if (this.activeJobId && !this.cancelRequested) {
      const terminalReason = energized
        ? appendHeatersUnconfirmedSuffix(reason)
        : reason;
      if (energized) {
        this.thermalAlert = terminalReason;
      }
      this.finalizeTerminalJob(this.activeJobId, "failed", terminalReason);
    } else if (!this.activeJobId) {
      this.state = "offline";
      if (energized && this.thermalAlert === null) {
        this.thermalAlert = appendHeatersUnconfirmedSuffix(reason);
      }
      // Never let a late transport disconnect/error mask an unconfirmed heater-off safety alert.
      if (!this.message?.startsWith("MARLIN_CANCEL_UNCONFIRMED:")) {
        this.message = reason;
      }
      this.emitStatus(true);
    }
  }

  private async sendSingleCommand(
    lineNumber: number,
    command: string,
    options: {
      timeoutMs: number;
      allowResend: boolean;
      extendWatchdogOnBusy?: boolean;
    },
  ): Promise<InFlightOutcome> {
    const frame = formatMarlinFrame(lineNumber, command);
    const entry: SentFrameEntry = { lineNumber, command, frame };
    if (options.allowResend) {
      this.recordHistory(entry);
    }
    return this.sendPreparedFrame(entry, {
      timeoutMs: options.timeoutMs,
      allowResend: options.allowResend,
      extendWatchdogOnBusy: options.extendWatchdogOnBusy ?? true,
    });
  }

  private async sendPreparedFrame(
    entry: SentFrameEntry,
    options: {
      timeoutMs: number;
      allowResend: boolean;
      extendWatchdogOnBusy: boolean;
    },
  ): Promise<InFlightOutcome> {
    const transport = this.transport;
    if (!transport?.isOpen()) {
      throw new Error("USB_DISCONNECTED");
    }
    if (this.inFlight) {
      throw new Error("CONCURRENT_IN_FLIGHT_COMMAND");
    }

    return new Promise<InFlightOutcome>((resolve, reject) => {
      const cmd: InFlightCommand = {
        lineNumber: entry.lineNumber,
        command: entry.command,
        allowResend: options.allowResend,
        extendWatchdogOnBusy: options.extendWatchdogOnBusy,
        pendingResendLine: null,
        rejectedByProtocol: null,
        watchdogTimer: null,
        resolve,
        reject,
      };

      this.inFlight = cmd;
      this.resetInFlightWatchdog(options.timeoutMs);

      const writeTimeoutMs = Math.min(options.timeoutMs, 5_000);
      transport.write(entry.frame, writeTimeoutMs).catch((writeErr: unknown) => {
        if (this.inFlight === cmd) {
          this.clearInFlightTimers(cmd);
          this.inFlight = null;
          reject(
            writeErr instanceof Error
              ? writeErr
              : new Error(String(writeErr)),
          );
        }
      });
    });
  }

  private resetInFlightWatchdog(timeoutMs: number): void {
    const current = this.inFlight;
    if (!current) return;
    if (current.watchdogTimer) {
      clearTimeout(current.watchdogTimer);
    }
    current.watchdogTimer = setTimeout(() => {
      if (this.inFlight === current) {
        this.clearInFlightTimers(current);
        this.inFlight = null;
        this.inFlightAbortedByError = true;
        current.reject(
          new Error(
            `MARLIN_WATCHDOG_TIMEOUT: no ok/busy within ${timeoutMs}ms for '${current.command}'`,
          ),
        );
      }
    }, timeoutMs);
  }

  private clearInFlightTimers(cmd: InFlightCommand): void {
    if (cmd.watchdogTimer) {
      clearTimeout(cmd.watchdogTimer);
      cmd.watchdogTimer = null;
    }
  }

  private abortInFlight(err: Error): void {
    const current = this.inFlight;
    if (!current) return;
    this.clearInFlightTimers(current);
    this.inFlight = null;
    current.reject(err);
  }

  private waitForInFlightOrPreempt(graceMs: number): Promise<boolean> {
    if (!this.inFlight) {
      return Promise.resolve(false);
    }
    const target = this.inFlight;
    return new Promise<boolean>((resolve) => {
      const checkInterval = setInterval(() => {
        if (this.inFlight !== target) {
          clearInterval(checkInterval);
          clearTimeout(timer);
          resolve(target.ackedOk !== true);
        }
      }, 15);
      const timer = setTimeout(() => {
        clearInterval(checkInterval);
        if (this.inFlight === target) {
          this.abortInFlight(new Error("PRINT_CANCELED_PREEMPT"));
          resolve(true);
          return;
        }
        resolve(target.ackedOk !== true);
      }, graceMs);
    });
  }

  private allocateLineNumber(): number {
    const n = this.nextLineNumber;
    this.nextLineNumber += 1;
    return n;
  }

  private recordHistory(entry: SentFrameEntry): void {
    if (!this.history.has(entry.lineNumber)) {
      this.historyOrder.push(entry.lineNumber);
    }
    this.history.set(entry.lineNumber, entry);

    while (this.historyOrder.length > this.config.historyBufferSize) {
      const oldest = this.historyOrder.shift();
      if (oldest !== undefined) {
        this.history.delete(oldest);
        this.resendCounts.delete(oldest);
      }
    }
  }

  private resetJobBuffers(): void {
    this.nextLineNumber = 1;
    this.lastSentLineNumber = 0;
    this.history.clear();
    this.historyOrder.length = 0;
    this.resendCounts.clear();
    this.resendQueue = [];
    this.motionState = createInitialMotionState();
  }

  private updatePreCommandTargets(command: string): void {
    const parsed = parseStandardGcodeCommand(command);
    if (
      parsed === null ||
      parsed.isOpcodeOutOfRange ||
      parsed.hasDecimalSubcode
    ) {
      return;
    }
    if (parsed.baseCmd === "M104" || parsed.baseCmd === "M109") {
      for (const param of parseGcodeParams(parsed.rawArgs)) {
        if ((param.letter === "S" || param.letter === "R") && param.value >= 0) {
          this.temperatures.nozzleTarget = param.value;
        }
      }
      return;
    }
    if (parsed.baseCmd === "M140" || parsed.baseCmd === "M190") {
      for (const param of parseGcodeParams(parsed.rawArgs)) {
        if ((param.letter === "S" || param.letter === "R") && param.value >= 0) {
          this.temperatures.bedTarget = param.value;
        }
      }
    }
  }

  private updateMotionStateFromCommand(command: string): void {
    const parsed = parseStandardGcodeCommand(command);
    if (
      parsed === null ||
      parsed.isOpcodeOutOfRange ||
      parsed.hasDecimalSubcode
    ) {
      return;
    }

    const hasGluedSuffix =
      parsed.rawArgs.length > 0 && !/^\s/.test(parsed.rawArgs);

    // In Marlin, G90 sets all axes (including E) to absolute and G91 sets all axes (including E) to relative.
    if (parsed.baseCmd === "G90") {
      if (hasGluedSuffix) return;
      this.motionState.absolutePositioning = true;
      this.motionState.relativeExtrusion = false;
      return;
    }
    if (parsed.baseCmd === "G91") {
      if (hasGluedSuffix) return;
      this.motionState.absolutePositioning = false;
      this.motionState.relativeExtrusion = true;
      return;
    }
    if (parsed.baseCmd === "M82") {
      if (hasGluedSuffix) return;
      this.motionState.relativeExtrusion = false;
      return;
    }
    if (parsed.baseCmd === "M83") {
      if (hasGluedSuffix) return;
      this.motionState.relativeExtrusion = true;
      return;
    }
    if (parsed.baseCmd === "G28") {
      const flags = parseG28Flags(parsed.rawArgs);
      const targetX = !flags.hasExplicitAxis || flags.hasX;
      const targetY = !flags.hasExplicitAxis || flags.hasY;
      const targetZ = !flags.hasExplicitAxis || flags.hasZ;

      if (flags.skipIfTrusted) {
        // Track firmware axis trust (`homed*`) separately from whether the daemon knows the exact
        // coordinate (`last* !== null`) so `G28 O` never fabricates `0` for an axis whose physical
        // state the daemon does not know (e.g. a printer already homed at Z=248 from a prior job/LCD).
        const xHomed = this.motionState.homedX;
        const yHomed = this.motionState.homedY;
        const zHomed = this.motionState.homedZ;
        const allTargetsHomed =
          (!targetX || xHomed) &&
          (!targetY || yHomed) &&
          (!targetZ || zHomed);
        if (allTargetsHomed) {
          // All requested axes are already trusted by firmware: Marlin G28 O skips homing and preserves state (I03).
          return;
        }

        // At least one requested axis has unknown homing trust from the daemon's perspective.
        // Fail closed: NEVER fabricate `homed* = true`, `last* = 0`, or `offset* = 0` for any
        // untrusted axis, and invalidate uncertain coordinates / non-zero offsets on previously
        // homed axes affected by conditional homing or Z_SAFE_HOMING.
        if (targetX) {
          this.motionState.lastX = null;
          if (!xHomed) {
            this.motionState.homedX = false;
            this.motionState.offsetX = null;
          } else if (this.motionState.offsetX !== 0) {
            this.motionState.offsetX = null;
          }
        }
        if (targetY) {
          this.motionState.lastY = null;
          if (!yHomed) {
            this.motionState.homedY = false;
            this.motionState.offsetY = null;
          } else if (this.motionState.offsetY !== 0) {
            this.motionState.offsetY = null;
          }
        }
        if (targetZ) {
          this.motionState.lastZ = null;
          if (!zHomed) {
            this.motionState.homedZ = false;
            this.motionState.offsetZ = null;
            // Z_SAFE_HOMING may move X/Y to bed center while homing Z, leaving X/Y coordinates uncertain.
            this.motionState.lastX = null;
            this.motionState.lastY = null;
            if (this.motionState.offsetX !== 0) {
              this.motionState.offsetX = null;
            }
            if (this.motionState.offsetY !== 0) {
              this.motionState.offsetY = null;
            }
          } else if (this.motionState.offsetZ !== 0) {
            this.motionState.offsetZ = null;
          }
        }
        return;
      }

      if (targetX) {
        this.motionState.homedX = true;
        this.motionState.lastX = 0;
        this.motionState.offsetX = 0;
      }
      if (targetY) {
        this.motionState.homedY = true;
        this.motionState.lastY = 0;
        this.motionState.offsetY = 0;
      }
      if (targetZ) {
        this.motionState.homedZ = true;
        this.motionState.lastZ = 0;
        this.motionState.offsetZ = 0;
      }
      return;
    }
    if (parsed.baseCmd === "G92") {
      const params = parseGcodeParams(parsed.rawArgs);
      if (params.length === 0 && parsed.rawArgs.trim().length === 0) {
        // Bare G92 is a no-op in Marlin 2.x (G92.cpp checks parser.seenval per axis) but resets XYZE
        // in Klipper/older forks. Fail closed whenever any axis is non-zero or offset until G28.
        if (this.motionState.lastX !== 0 || this.motionState.offsetX !== 0) {
          this.motionState.lastX = null;
          this.motionState.offsetX = null;
        }
        if (this.motionState.lastY !== 0 || this.motionState.offsetY !== 0) {
          this.motionState.lastY = null;
          this.motionState.offsetY = null;
        }
        if (this.motionState.lastZ !== 0 || this.motionState.offsetZ !== 0) {
          this.motionState.lastZ = null;
          this.motionState.offsetZ = null;
        }
        return;
      }

      for (const param of params) {
        if (param.letter === "X") {
          if (
            this.motionState.lastX !== null &&
            this.motionState.offsetX !== null
          ) {
            const physX = this.motionState.lastX + this.motionState.offsetX;
            this.motionState.offsetX = physX - param.value;
            this.motionState.lastX = param.value;
          } else {
            // Physical X was unknown before G92: mark offset unknown until unconditional G28 X.
            this.motionState.offsetX = null;
            this.motionState.lastX = param.value;
          }
        } else if (param.letter === "Y") {
          if (
            this.motionState.lastY !== null &&
            this.motionState.offsetY !== null
          ) {
            const physY = this.motionState.lastY + this.motionState.offsetY;
            this.motionState.offsetY = physY - param.value;
            this.motionState.lastY = param.value;
          } else {
            this.motionState.offsetY = null;
            this.motionState.lastY = param.value;
          }
        } else if (param.letter === "Z") {
          if (
            this.motionState.lastZ !== null &&
            this.motionState.offsetZ !== null
          ) {
            const physZ = this.motionState.lastZ + this.motionState.offsetZ;
            this.motionState.offsetZ = physZ - param.value;
            this.motionState.lastZ = param.value;
          } else {
            this.motionState.offsetZ = null;
            this.motionState.lastZ = param.value;
          }
        }
      }
      return;
    }

    if (MOVE_CMDS.has(parsed.baseCmd)) {
      const params = parseGcodeParams(parsed.rawArgs);
      const startX = this.motionState.lastX;
      const startY = this.motionState.lastY;
      const startZ = this.motionState.lastZ;
      let nextX: number | null = null;
      let nextY: number | null = null;
      let nextZ: number | null = null;

      for (const param of params) {
        if (param.letter === "X") {
          if (this.motionState.absolutePositioning) {
            nextX = param.value;
          } else if (startX !== null) {
            nextX = startX + param.value;
          }
        } else if (param.letter === "Y") {
          if (this.motionState.absolutePositioning) {
            nextY = param.value;
          } else if (startY !== null) {
            nextY = startY + param.value;
          }
        } else if (param.letter === "Z") {
          // Never fabricate a known Z coordinate from a relative move (G91 G1 Z...) before G28:
          // keep lastZ = null so unhomed Z-lift protection stays fail-closed (liftZ = 0).
          if (this.motionState.absolutePositioning) {
            nextZ = param.value;
          } else if (startZ !== null) {
            nextZ = startZ + param.value;
          }
        } else if (param.letter === "F" && param.value > 0) {
          this.motionState.lastFeedrate = param.value;
        }
      }

      if (nextX !== null) this.motionState.lastX = nextX;
      if (nextY !== null) this.motionState.lastY = nextY;
      if (nextZ !== null) this.motionState.lastZ = nextZ;
    }
  }

  private applyTemperatures(partial: Partial<PrinterTemperatures>): void {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    this.lastTempReportMs = now;
    if (partial.nozzleCurrent !== undefined) {
      this.temperatures.nozzleCurrent = partial.nozzleCurrent;
      this.nozzleTempAvailable = true;
      this.nozzleTempUpdatedAt = nowIso;
      this.temperaturesUpdatedAt = nowIso;
    }
    if (partial.nozzleTarget !== undefined) {
      this.temperatures.nozzleTarget = partial.nozzleTarget;
    }
    if (partial.bedCurrent !== undefined) {
      this.temperatures.bedCurrent = partial.bedCurrent;
      this.bedTempAvailable = true;
      this.bedTempUpdatedAt = nowIso;
      this.temperaturesUpdatedAt = nowIso;
    }
    if (partial.bedTarget !== undefined) {
      this.temperatures.bedTarget = partial.bedTarget;
    }
    if (
      this.thermalAlert !== null &&
      !this.thermalAlert.startsWith("MARLIN_CANCEL_UNCONFIRMED:") &&
      (this.state === "idle" ||
        (this.state === "error" &&
          this.fatalErrorReason === null &&
          this.message === null)) &&
      partial.nozzleTarget === 0 &&
      (partial.bedTarget === 0 ||
        (partial.bedTarget === undefined && this.temperatures.bedTarget === 0))
    ) {
      this.thermalAlert = null;
      if (this.state === "error" && this.message === null) {
        this.state = "idle";
      }
      this.emitStatus(true);
    }
  }

  private getCommandTimeoutMs(command: string): number {
    if (isLongMotionCommand(command)) {
      const longDefault =
        this.config.longCommandTimeoutMs ??
        (this.config.commandTimeoutMs >= 5000
          ? 180_000
          : this.config.commandTimeoutMs);
      return Math.max(this.config.commandTimeoutMs, longDefault);
    }
    return this.config.commandTimeoutMs;
  }

  private shouldPollFallbackTemp(): boolean {
    const intervalMs = this.config.tempPollIntervalMs;
    if (intervalMs <= 0) return false;
    const now = Date.now();
    const staleWindowMs = Math.max(intervalMs * 2, 100);
    return (
      now - this.lastTempReportMs >= staleWindowMs &&
      now - this.lastTempPollAttemptMs >= intervalMs
    );
  }

  private startIdleTempPollTimer(): void {
    this.stopIdleTempPollTimer();
    const intervalMs = this.config.tempPollIntervalMs;
    if (intervalMs <= 0) return;

    this.idleTempPollTimer = setInterval(() => {
      const canPollThermalRecovery =
        this.state === "error" &&
        this.thermalAlert !== null &&
        this.fatalErrorReason === null &&
        this.message === null;
      if (
        this.disposed ||
        this.idleTempPollPromise !== null ||
        this.hasActiveJob() ||
        (this.state !== "idle" && !canPollThermalRecovery) ||
        !this.transport?.isOpen() ||
        this.inFlight !== null ||
        !this.shouldPollFallbackTemp()
      ) {
        return;
      }
      this.lastTempPollAttemptMs = Date.now();
      const pollTimeoutMs = Math.min(this.config.commandTimeoutMs, 5000);
      const p = (async () => {
        if (this.needsIdleResync) {
          await this.sendSingleCommand(0, "M110 N0", {
            timeoutMs: pollTimeoutMs,
            allowResend: false,
            extendWatchdogOnBusy: false,
          });
          this.nextLineNumber = 1;
          this.needsIdleResync = false;
          try {
            await this.sendSingleCommand(this.allocateLineNumber(), "M155 S2", {
              timeoutMs: pollTimeoutMs,
              allowResend: false,
              extendWatchdogOnBusy: false,
            });
          } catch {
            // Ignore on stock Marlin builds without M155
          }
          if (this.fatalErrorReason !== null) {
            throw new Error(this.fatalErrorReason);
          }
        }
        const lineNo = this.allocateLineNumber();
        await this.sendSingleCommand(lineNo, "M105", {
          timeoutMs: pollTimeoutMs,
          allowResend: false,
          extendWatchdogOnBusy: false,
        });
      })()
        .catch((err) => {
          if (
            this.fatalErrorReason !== null &&
            !this.hasActiveJob() &&
            !this.disposed
          ) {
            this.state = "error";
            this.message = this.fatalErrorReason;
            this.emitStatus(true);
            return;
          }
          if (
            err instanceof Error &&
            err.message.startsWith("MARLIN_PROTOCOL_REJECTED")
          ) {
            this.needsIdleResync = true;
          }
        })
        .finally(() => {
          if (this.idleTempPollPromise === p) {
            this.idleTempPollPromise = null;
          }
        });
      this.idleTempPollPromise = p;
    }, intervalMs);
    this.idleTempPollTimer.unref();
  }

  private stopIdleTempPollTimer(): void {
    if (this.idleTempPollTimer) {
      clearInterval(this.idleTempPollTimer);
      this.idleTempPollTimer = null;
    }
    this.idleTempPollPromise = null;
  }

  private resolveWaiters(waiters: DeferredWaiter[]): void {
    for (const w of waiters.splice(0)) {
      w.resolve();
    }
  }

  private rejectWaiters(waiters: DeferredWaiter[], err: Error): void {
    for (const w of waiters.splice(0)) {
      w.reject(err);
    }
  }

  private async cleanupLineSource(): Promise<void> {
    const src = this.lineSource;
    this.lineSource = null;
    if (src) {
      await src.close();
    }
  }

  private async writeRawWithTimeout(
    transport: SerialTransport,
    data: string,
    timeoutMs: number,
  ): Promise<boolean> {
    if (!transport.isOpen()) {
      return false;
    }
    const effectiveTimeoutMs = Math.max(50, Math.floor(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    try {
      let writePromise: Promise<void>;
      try {
        writePromise = transport.write(data, effectiveTimeoutMs);
      } catch (syncErr) {
        writePromise = Promise.reject(syncErr);
      }
      // Guard against late rejections if timeout wins the race and tears down the transport.
      writePromise.catch(() => {});

      await Promise.race([
        writePromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new Error(
                `SERIAL_WRITE_TIMEOUT: raw write stalled after ${effectiveTimeoutMs}ms`,
              ),
            );
          }, effectiveTimeoutMs);
        }),
      ]);
      return true;
    } catch {
      if (
        this.transport === transport &&
        (timedOut || !transport.isOpen())
      ) {
        await this.closeTransportQuietly();
      }
      return false;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private trackTransportClose(transport: SerialTransport): Promise<void> {
    let closeTimer: ReturnType<typeof setTimeout> | null = null;
    const p = (async () => {
      try {
        let closePromise: Promise<void>;
        try {
          closePromise = transport.close();
        } catch (syncErr) {
          closePromise = Promise.reject(syncErr);
        }
        closePromise.catch(() => {});
        // Exceed RealSerialPortTransport's 2000ms closeTimeoutMs so its port.destroy()
        // fallback always finishes before releasing the pending close promise.
        await Promise.race([
          closePromise,
          new Promise<void>((resolve) => {
            closeTimer = setTimeout(resolve, 2_500);
            closeTimer.unref();
          }),
        ]);
      } catch {
        // Ignore close errors during teardown
      } finally {
        if (closeTimer !== null) {
          clearTimeout(closeTimer);
        }
      }
    })().finally(() => {
      if (this.pendingTransportClose === p) {
        this.pendingTransportClose = null;
      }
    });
    this.pendingTransportClose = p;
    return p;
  }

  private async closeTransportQuietly(): Promise<void> {
    this.stopIdleTempPollTimer();
    if (this.bootWaitResolve) {
      this.bootWaitResolve();
    }
    if (this.inFlight) {
      this.abortInFlight(new Error("TRANSPORT_CLOSED"));
    }
    for (const unbind of this.unbindTransport.splice(0)) {
      unbind();
    }
    const transport = this.transport;
    this.transport = null;
    if (transport) {
      await this.trackTransportClose(transport);
    } else if (this.pendingTransportClose) {
      await this.pendingTransportClose;
    }
  }

  private emitStatus(immediate: boolean): void {
    if (this.disposed) {
      return;
    }
    const now = Date.now();
    if (
      !immediate &&
      this.config.statusEmitThrottleMs > 0 &&
      now - this.lastStatusEmitMs < this.config.statusEmitThrottleMs
    ) {
      return;
    }
    this.lastStatusEmitMs = now;
    this.callbacks.onStatusChange?.(this.getSnapshot());
  }
}

function createInitialMotionState(): SavedMotionState {
  return {
    absolutePositioning: true,
    relativeExtrusion: false,
    homedX: false,
    homedY: false,
    homedZ: false,
    lastX: null,
    lastY: null,
    lastZ: null,
    offsetX: 0,
    offsetY: 0,
    offsetZ: 0,
    lastFeedrate: null,
    zLiftApplied: 0,
    retractedE: 0,
    parkedXY: false,
  };
}

function sanitizeReason(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.replace(/[\r\n]+/g, " ").slice(0, 160);
  }
  return fallback;
}

function appendHeatersUnconfirmedSuffix(reason: string): string {
  if (reason.endsWith(HEATERS_UNCONFIRMED_SUFFIX)) {
    return reason.length <= 160
      ? reason
      : `${reason.slice(0, 160 - HEATERS_UNCONFIRMED_SUFFIX.length)}${HEATERS_UNCONFIRMED_SUFFIX}`;
  }
  return `${reason.slice(0, 160 - HEATERS_UNCONFIRMED_SUFFIX.length)}${HEATERS_UNCONFIRMED_SUFFIX}`;
}
