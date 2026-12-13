import { SerialPort } from "serialport";
import { assertValidMarlinDevicePath } from "./config.js";

const MAX_INCOMING_LINE_BYTES = 8192;
const DEFAULT_SERIAL_WRITE_TIMEOUT_MS = 5_000;
const DEFAULT_SERIAL_CLOSE_TIMEOUT_MS = 2_000;

export interface SerialPortLike {
  readonly isOpen: boolean;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  open(callback: (err?: Error | null) => void): void;
  write(
    data: string,
    encoding: BufferEncoding,
    callback: (err?: Error | null) => void,
  ): unknown;
  drain(callback: (err?: Error | null) => void): void;
  close(callback: (err?: Error | null) => void): void;
  destroy(error?: Error): unknown;
}

export interface RealSerialPortTransportOptions {
  writeTimeoutMs?: number;
  closeTimeoutMs?: number;
  portFactory?: (devicePath: string, baudRate: number) => SerialPortLike;
}

/**
 * Bounded UTF-8 line splitter for serial streams.
 * Caps incomplete lines at `maxLineBytes` (default 8 KiB) so electrical noise lacking LF
 * can never grow memory unbounded on Raspberry Pi 4.
 */
export class BoundedLineSplitter {
  private remainder = "";
  private discardingOverflow = false;

  constructor(private readonly maxLineBytes = MAX_INCOMING_LINE_BYTES) {}

  push(chunk: Buffer | string): string[] {
    const incoming = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const lines: string[] = [];
    let start = 0;

    if (this.discardingOverflow) {
      const newlineIdx = incoming.indexOf("\n");
      if (newlineIdx === -1) {
        return lines;
      }
      this.discardingOverflow = false;
      start = newlineIdx + 1;
    }

    let newlineIdx = incoming.indexOf("\n", start);
    if (newlineIdx === -1) {
      const tailLen = this.remainder.length + (incoming.length - start);
      const endsWithCr =
        incoming.length > start
          ? incoming.charCodeAt(incoming.length - 1) === 13
          : this.remainder.endsWith("\r");
      const withinCap =
        tailLen <= this.maxLineBytes ||
        (tailLen === this.maxLineBytes + 1 && endsWithCr);
      if (!withinCap) {
        this.remainder = "";
        this.discardingOverflow = true;
      } else if (start === 0) {
        this.remainder += incoming;
      } else {
        this.remainder += incoming.slice(start);
      }
      return lines;
    }

    const firstSegment = incoming.slice(start, newlineIdx);
    const firstRawLen = this.remainder.length + firstSegment.length;
    if (firstRawLen <= this.maxLineBytes + 1) {
      const fullFirst = (this.remainder + firstSegment).replace(/\r$/, "");
      if (fullFirst.length <= this.maxLineBytes) {
        lines.push(fullFirst);
      }
    }
    this.remainder = "";
    start = newlineIdx + 1;

    newlineIdx = incoming.indexOf("\n", start);
    while (newlineIdx !== -1) {
      const segLen = newlineIdx - start;
      if (segLen <= this.maxLineBytes + 1) {
        const line = incoming.slice(start, newlineIdx).replace(/\r$/, "");
        if (line.length <= this.maxLineBytes) {
          lines.push(line);
        }
      }
      start = newlineIdx + 1;
      newlineIdx = incoming.indexOf("\n", start);
    }

    const tailLen = incoming.length - start;
    const tailEndsWithCr =
      tailLen > 0 && incoming.charCodeAt(incoming.length - 1) === 13;
    const tailWithinCap =
      tailLen <= this.maxLineBytes ||
      (tailLen === this.maxLineBytes + 1 && tailEndsWithCr);
    if (!tailWithinCap) {
      this.remainder = "";
      this.discardingOverflow = true;
    } else if (tailLen > 0) {
      this.remainder = incoming.slice(start);
    }

    return lines;
  }

  reset(): void {
    this.remainder = "";
    this.discardingOverflow = false;
  }

  getRemainderLength(): number {
    return this.remainder.length;
  }
}

export interface SerialTransport {
  readonly devicePath: string;
  readonly baudRate: number;
  open(): Promise<void>;
  write(data: string, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
  isOpen(): boolean;
  onLine(listener: (line: string) => void): () => void;
  onError(listener: (err: Error) => void): () => void;
  onClose(listener: () => void): () => void;
}

export type SerialTransportFactory = (
  devicePath: string,
  baudRate: number,
) => SerialTransport;

/**
 * Production USB-serial transport backed by `serialport` v13.
 * Uses a bounded line splitter (8 KiB cap) so electrical noise without LF cannot exhaust RAM on Pi 4,
 * and handles concurrent close() during pending open() without leaking the serial FD.
 */
export class RealSerialPortTransport implements SerialTransport {
  private port: SerialPortLike | null = null;
  private pendingTeardown: Promise<void> | null = null;
  private closeGeneration = 0;
  private openFlag = false;
  private closingFlag = false;
  private readonly writeTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly portFactory: (
    devicePath: string,
    baudRate: number,
  ) => SerialPortLike;
  private readonly splitter = new BoundedLineSplitter(MAX_INCOMING_LINE_BYTES);
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(
    public readonly devicePath: string,
    public readonly baudRate: number,
    options: RealSerialPortTransportOptions = {},
  ) {
    assertValidMarlinDevicePath(devicePath);
    if (!Number.isInteger(baudRate) || baudRate <= 0) {
      throw new Error("baudRate must be a positive integer");
    }
    this.writeTimeoutMs =
      options.writeTimeoutMs !== undefined &&
      Number.isFinite(options.writeTimeoutMs) &&
      options.writeTimeoutMs > 0
        ? options.writeTimeoutMs
        : DEFAULT_SERIAL_WRITE_TIMEOUT_MS;
    this.closeTimeoutMs =
      options.closeTimeoutMs !== undefined &&
      Number.isFinite(options.closeTimeoutMs) &&
      options.closeTimeoutMs > 0
        ? options.closeTimeoutMs
        : DEFAULT_SERIAL_CLOSE_TIMEOUT_MS;
    this.portFactory =
      options.portFactory ??
      ((path, baud) =>
        new SerialPort({
          path,
          baudRate: baud,
          autoOpen: false,
        }));
  }

  isOpen(): boolean {
    return this.openFlag && !this.closingFlag && this.port !== null && this.port.isOpen;
  }

  async open(): Promise<void> {
    if (this.isOpen()) {
      return;
    }
    const openGeneration = this.closeGeneration;
    if (this.pendingTeardown) {
      await this.pendingTeardown;
    }
    if (this.closeGeneration !== openGeneration) {
      throw new Error("Serial transport closed during open");
    }

    assertValidMarlinDevicePath(this.devicePath);
    this.closingFlag = false;

    return new Promise<void>((resolve, reject) => {
      const port = this.portFactory(this.devicePath, this.baudRate);

      this.port = port;
      this.splitter.reset();

      port.on("data", (chunk: Buffer) => {
        if (this.port !== port) return;
        this.handleChunk(chunk);
      });

      port.on("error", (err: Error) => {
        if (this.port !== port) return;
        this.openFlag = false;
        this.closingFlag = true;
        this.port = null;
        this.splitter.reset();
        void this.teardownPort(port, err);
        for (const listener of this.errorListeners) {
          listener(err);
        }
      });

      port.on("close", () => {
        if (this.port !== port) return;
        this.openFlag = false;
        this.splitter.reset();
        for (const listener of this.closeListeners) {
          listener();
        }
      });

      port.open((err) => {
        if (err) {
          if (this.port === port) {
            this.port = null;
          }
          this.openFlag = false;
          reject(err);
          return;
        }
        // If close() was called while open() was in-flight, close via teardownPort to avoid FD/flock leak.
        if (
          this.closingFlag ||
          this.port !== port ||
          this.closeGeneration !== openGeneration
        ) {
          if (this.port === port) {
            this.port = null;
          }
          this.openFlag = false;
          void this.teardownPort(port).then(() => {
            reject(new Error("Serial transport closed during open"));
          });
          return;
        }
        this.openFlag = true;
        resolve();
      });
    });
  }

  write(data: string, timeoutMs = this.writeTimeoutMs): Promise<void> {
    const port = this.port;
    if (!port || !this.isOpen()) {
      return Promise.reject(new Error("Serial transport is not open"));
    }

    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : this.writeTimeoutMs;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      timer = setTimeout(() => {
        const timeoutErr = new Error(
          `SERIAL_WRITE_TIMEOUT: serial write/drain stalled for ${effectiveTimeoutMs}ms`,
        );
        const wasActivePort = this.port === port;
        if (wasActivePort) {
          this.closingFlag = true;
          this.port = null;
          this.openFlag = false;
          this.splitter.reset();
          // Call port.close() first so @serialport releases the native FD and Linux flock;
          // only fall back to port.destroy() if close() itself stalls past closeTimeoutMs.
          void this.teardownPort(port, timeoutErr);
        }
        finish(timeoutErr);
        if (wasActivePort) {
          for (const listener of this.errorListeners) {
            listener(timeoutErr);
          }
        }
      }, effectiveTimeoutMs);

      const handleWriteIoFailure = (err: Error) => {
        const code = (err as NodeJS.ErrnoException).code;
        const isDisconnect =
          !port.isOpen ||
          code === "EIO" ||
          code === "ENODEV" ||
          code === "ENXIO" ||
          code === "EBADF";
        const wasActivePort = isDisconnect && this.port === port;
        if (wasActivePort) {
          this.closingFlag = true;
          this.openFlag = false;
          this.port = null;
          this.splitter.reset();
          void this.teardownPort(port, err);
        }
        finish(err);
        if (wasActivePort) {
          for (const listener of this.errorListeners) {
            listener(err);
          }
        }
      };

      try {
        port.write(data, "utf8", (writeErr) => {
          if (settled) return;
          if (writeErr) {
            handleWriteIoFailure(writeErr);
            return;
          }
          try {
            port.drain((drainErr) => {
              if (settled) return;
              if (drainErr) {
                handleWriteIoFailure(drainErr);
                return;
              }
              finish();
            });
          } catch (drainThrow) {
            handleWriteIoFailure(
              drainThrow instanceof Error
                ? drainThrow
                : new Error(String(drainThrow)),
            );
          }
        });
      } catch (writeThrow) {
        handleWriteIoFailure(
          writeThrow instanceof Error
            ? writeThrow
            : new Error(String(writeThrow)),
        );
      }
    });
  }

  close(): Promise<void> {
    this.closeGeneration += 1;
    this.closingFlag = true;
    const port = this.port;
    this.port = null;
    this.openFlag = false;
    if (port && port.isOpen) {
      return this.teardownPort(port);
    }
    return this.pendingTeardown ?? Promise.resolve();
  }

  private teardownPort(port: SerialPortLike, destroyErr?: Error): Promise<void> {
    if (!port.isOpen) {
      return Promise.resolve();
    }
    const teardown = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          port.destroy(destroyErr);
        } catch {
          // Ignore destroy errors during forced close
        }
        done();
      }, this.closeTimeoutMs);
      timer.unref();
      try {
        port.close((closeErr) => {
          if (closeErr && port.isOpen) {
            try {
              port.destroy(destroyErr ?? closeErr);
            } catch {
              // Ignore destroy errors during forced close
            }
          }
          done();
        });
      } catch (closeThrow) {
        const err =
          closeThrow instanceof Error
            ? closeThrow
            : new Error(String(closeThrow));
        try {
          port.destroy(destroyErr ?? err);
        } catch {
          // Ignore destroy errors during forced close
        }
        done();
      }
    }).finally(() => {
      if (this.pendingTeardown === teardown) {
        this.pendingTeardown = null;
      }
    });
    this.pendingTeardown = teardown;
    return teardown;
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

  private handleChunk(chunk: Buffer): void {
    const lines = this.splitter.push(chunk);
    for (const line of lines) {
      for (const listener of this.lineListeners) {
        listener(line);
      }
    }
  }
}

export const defaultSerialTransportFactory: SerialTransportFactory = (
  devicePath,
  baudRate,
) => new RealSerialPortTransport(devicePath, baudRate);
