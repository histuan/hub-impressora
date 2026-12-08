import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import {
  assertValidMarlinDevicePath,
  type SerialDaemonConfig,
} from "./config.js";
import type { MotionLimits } from "./safety-macros.js";
import {
  defaultSerialTransportFactory,
  type SerialTransportFactory,
} from "./serial-transport.js";
import {
  MarlinPrinterSession,
  type MarlinPrinterSnapshot,
  type StartSerialPrintParams,
} from "./state-machine.js";

export type DaemonEvent =
  | { type: "printer.status"; snapshot: MarlinPrinterSnapshot }
  | { type: "job.completed"; printerId: string; jobId: string }
  | { type: "job.failed"; printerId: string; jobId: string; reason: string }
  | { type: "job.canceled"; printerId: string; jobId: string };

export interface EnsurePrinterParams {
  printerId: string;
  devicePath: string;
  baudRate: number;
  limits: MotionLimits;
}

export interface DaemonStatusSummary {
  ok: true;
  hasActiveJobs: boolean;
  activeJobCount: number;
  printers: MarlinPrinterSnapshot[];
}

export class DaemonHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "DaemonHttpError";
  }
}

async function resolveCanonicalDevicePath(
  devicePath: string,
): Promise<string | null> {
  try {
    return await fsp.realpath(devicePath);
  } catch {
    return null;
  }
}

export class SerialDaemonManager {
  private readonly sessions = new Map<string, MarlinPrinterSession>();
  private readonly canonicalDevices = new Map<string, string>();
  private readonly events = new EventEmitter();
  private readonly config: SerialDaemonConfig;
  private readonly transportFactory: SerialTransportFactory;
  private shuttingDown = false;

  constructor(
    config: SerialDaemonConfig,
    transportFactory: SerialTransportFactory = defaultSerialTransportFactory,
  ) {
    this.config = config;
    this.transportFactory = transportFactory;
    this.events.setMaxListeners(64);
  }

  subscribe(listener: (event: DaemonEvent) => void): () => void {
    this.events.on("event", listener);
    return () => {
      this.events.off("event", listener);
    };
  }

  getActiveJobCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.hasActiveJob()) {
        count += 1;
      }
    }
    return count;
  }

  hasActiveJobs(): boolean {
    return this.getActiveJobCount() > 0;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getDaemonStatus(): DaemonStatusSummary {
    const printers = Array.from(this.sessions.values()).map((s) =>
      s.getSnapshot(),
    );
    const activeJobCount = this.getActiveJobCount();
    return {
      ok: true,
      hasActiveJobs: activeJobCount > 0,
      activeJobCount,
      printers,
    };
  }

  async ensurePrinter(
    params: EnsurePrinterParams,
  ): Promise<MarlinPrinterSnapshot> {
    if (this.shuttingDown) {
      throw new DaemonHttpError(503, "DAEMON_SHUTTING_DOWN");
    }

    try {
      assertValidMarlinDevicePath(params.devicePath);
    } catch {
      throw new DaemonHttpError(400, "INVALID_DEVICE_PATH");
    }

    const canonical = await resolveCanonicalDevicePath(params.devicePath);

    // Enforce exclusive devicePath ownership across printers (re-resolving existing
    // symlinks dynamically so unplugging Printer A never leaves a stale /dev/ttyUSB0 lock).
    for (const [existingId, existingSession] of this.sessions.entries()) {
      if (existingId === params.printerId) continue;
      const existingPath = existingSession.getDevicePath();
      if (existingPath === params.devicePath) {
        throw new DaemonHttpError(409, "DEVICE_PATH_IN_USE");
      }
      const existingCanonical = await resolveCanonicalDevicePath(existingPath);
      if (existingCanonical !== null) {
        this.canonicalDevices.set(existingId, existingCanonical);
      } else {
        this.canonicalDevices.delete(existingId);
      }
      if (
        canonical !== null &&
        existingCanonical !== null &&
        existingCanonical === canonical
      ) {
        throw new DaemonHttpError(409, "DEVICE_PATH_IN_USE");
      }
    }

    let session = this.sessions.get(params.printerId);
    if (!session) {
      session = new MarlinPrinterSession(
        params.printerId,
        params.devicePath,
        params.baudRate,
        params.limits,
        this.config,
        this.transportFactory,
        {
          onStatusChange: (snapshot) => {
            this.emitEvent({ type: "printer.status", snapshot });
          },
          onJobCompleted: (printerId, jobId) => {
            this.emitEvent({ type: "job.completed", printerId, jobId });
          },
          onJobFailed: (printerId, jobId, reason) => {
            this.emitEvent({ type: "job.failed", printerId, jobId, reason });
          },
          onJobCanceled: (printerId, jobId) => {
            this.emitEvent({ type: "job.canceled", printerId, jobId });
          },
        },
      );
      this.sessions.set(params.printerId, session);
      if (canonical !== null) {
        this.canonicalDevices.set(params.printerId, canonical);
      } else {
        this.canonicalDevices.delete(params.printerId);
      }
    } else if (!session.hasActiveJob()) {
      session.updateConfig(params.devicePath, params.baudRate, params.limits);
      if (canonical !== null) {
        this.canonicalDevices.set(params.printerId, canonical);
      } else {
        this.canonicalDevices.delete(params.printerId);
      }
    }

    // Attempt connection ONLY when state is "offline" — NEVER auto-reset on "error"
    // so fatal firmware states (e.g. Thermal Runaway) are preserved until explicit new print/reset.
    const current = session.getSnapshot();
    if (!session.hasActiveJob() && current.status.state === "offline") {
      try {
        await session.ensureConnected();
      } catch {
        // Session already transitioned to offline with sanitized message.
      }
    }

    return session.getSnapshot();
  }

  getPrinterStatus(printerId: string): MarlinPrinterSnapshot {
    const session = this.requireSession(printerId);
    return session.getSnapshot();
  }

  async startPrint(
    printerId: string,
    params: StartSerialPrintParams,
  ): Promise<MarlinPrinterSnapshot> {
    if (this.shuttingDown) {
      throw new DaemonHttpError(503, "DAEMON_SHUTTING_DOWN");
    }
    const session = this.requireSession(printerId);
    if (session.hasActiveJob()) {
      throw new DaemonHttpError(409, "PRINTER_BUSY");
    }

    try {
      await session.startPrint(params);
    } catch (err) {
      throw mapSessionError(err);
    }

    return session.getSnapshot();
  }

  async pausePrint(printerId: string): Promise<MarlinPrinterSnapshot> {
    const session = this.requireSession(printerId);
    try {
      await session.pause();
    } catch (err) {
      throw mapSessionError(err);
    }
    return session.getSnapshot();
  }

  async resumePrint(printerId: string): Promise<MarlinPrinterSnapshot> {
    const session = this.requireSession(printerId);
    try {
      await session.resume();
    } catch (err) {
      throw mapSessionError(err);
    }
    return session.getSnapshot();
  }

  async cancelPrint(printerId: string): Promise<MarlinPrinterSnapshot> {
    const session = this.requireSession(printerId);
    try {
      await session.cancel();
    } catch (err) {
      throw mapSessionError(err);
    }
    return session.getSnapshot();
  }

  async resetPrinterError(printerId: string): Promise<MarlinPrinterSnapshot> {
    if (this.shuttingDown) {
      throw new DaemonHttpError(503, "DAEMON_SHUTTING_DOWN");
    }
    const session = this.requireSession(printerId);
    if (session.hasActiveJob()) {
      throw new DaemonHttpError(409, "PRINTER_BUSY");
    }
    try {
      await session.resetError();
    } catch (err) {
      throw mapSessionError(err);
    }
    return session.getSnapshot();
  }

  async removePrinter(printerId: string): Promise<void> {
    const session = this.sessions.get(printerId);
    if (!session) {
      return;
    }
    if (session.hasActiveJob()) {
      throw new DaemonHttpError(409, "PRINTER_BUSY");
    }
    this.sessions.delete(printerId);
    this.canonicalDevices.delete(printerId);
    await session.dispose();
  }

  /**
   * Atomically checks active USB jobs and locks out new print starts when approved (AGENTS.md Rule 3).
   */
  tryBeginGracefulShutdown(): { allowed: boolean; activeJobCount: number } {
    const activeJobCount = this.getActiveJobCount();
    if (activeJobCount > 0) {
      return { allowed: false, activeJobCount };
    }
    this.shuttingDown = true;
    return { allowed: true, activeJobCount: 0 };
  }

  canShutdownGracefully(): { allowed: boolean; activeJobCount: number } {
    const activeJobCount = this.getActiveJobCount();
    return {
      allowed: activeJobCount === 0,
      activeJobCount,
    };
  }

  async disposeAll(): Promise<void> {
    this.shuttingDown = true;
    const all = Array.from(this.sessions.values());
    this.sessions.clear();
    this.canonicalDevices.clear();
    await Promise.all(all.map((s) => s.dispose()));
  }

  private requireSession(printerId: string): MarlinPrinterSession {
    const session = this.sessions.get(printerId);
    if (!session) {
      throw new DaemonHttpError(404, "PRINTER_NOT_REGISTERED");
    }
    return session;
  }

  private emitEvent(event: DaemonEvent): void {
    this.events.emit("event", event);
  }
}

function mapSessionError(err: unknown): DaemonHttpError {
  if (err instanceof DaemonHttpError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : "";
  switch (msg) {
    case "PRINTER_BUSY":
      return new DaemonHttpError(409, "PRINTER_BUSY");
    case "PRINTER_OFFLINE":
      return new DaemonHttpError(503, "PRINTER_OFFLINE");
    case "NO_ACTIVE_JOB":
    case "PRINTER_NOT_PAUSED":
    case "PRINT_CANCELING":
    case "PRINT_CANCELED":
    case "CANNOT_PAUSE_WHILE_HEATING":
    case "PRINTER_RESUMING":
      return new DaemonHttpError(409, msg);
    case "GCODE_CHECKSUM_MISMATCH":
      return new DaemonHttpError(422, msg);
    case "INVALID_GCODE_PATH":
    case "GCODE_FILE_NOT_FOUND":
    case "GCODE_BASE_DIR_UNAVAILABLE":
    case "GCODE_PATH_OUTSIDE_ALLOWED_DIR":
    case "GCODE_NOT_A_VALID_FILE":
    case "GCODE_ILLEGAL_CR":
    case "GCODE_BINARY_NUL":
    case "GCODE_LINE_TOO_LONG":
      return new DaemonHttpError(400, msg);
    default:
      return new DaemonHttpError(502, "ADAPTER_ERROR");
  }
}
