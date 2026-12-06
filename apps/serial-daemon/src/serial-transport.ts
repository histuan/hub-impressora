import { SerialPort } from "serialport";
import { assertValidMarlinDevicePath } from "./config.js";

const MAX_INCOMING_LINE_BYTES = 8192;

/**
 * Bounded UTF-8 line splitter for serial streams.
 * Caps incomplete lines at `maxLineBytes` (default 8 KiB) so electrical noise lacking LF
 * can never grow memory unbounded on Raspberry Pi 4.
 */
export class BoundedLineSplitter {
  private remainder = "";

  constructor(private readonly maxLineBytes = MAX_INCOMING_LINE_BYTES) {}

  push(chunk: Buffer | string): string[] {
    const text =
      this.remainder +
      (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    const lines: string[] = [];
    let start = 0;
    let newlineIdx = text.indexOf("\n", start);

    while (newlineIdx !== -1) {
      lines.push(text.slice(start, newlineIdx).replace(/\r$/, ""));
      start = newlineIdx + 1;
      newlineIdx = text.indexOf("\n", start);
    }

    const tail = text.slice(start);
    this.remainder =
      tail.length > this.maxLineBytes ? tail.slice(-this.maxLineBytes) : tail;
    return lines;
  }

  reset(): void {
    this.remainder = "";
  }

  getRemainderLength(): number {
    return this.remainder.length;
  }
}

export interface SerialTransport {
  readonly devicePath: string;
  readonly baudRate: number;
  open(): Promise<void>;
  write(data: string): Promise<void>;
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
  private port: SerialPort | null = null;
  private openFlag = false;
  private closingFlag = false;
  private readonly splitter = new BoundedLineSplitter(MAX_INCOMING_LINE_BYTES);
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(
    public readonly devicePath: string,
    public readonly baudRate: number,
  ) {
    assertValidMarlinDevicePath(devicePath);
    if (!Number.isInteger(baudRate) || baudRate <= 0) {
      throw new Error("baudRate must be a positive integer");
    }
  }

  isOpen(): boolean {
    return this.openFlag && !this.closingFlag && this.port !== null && this.port.isOpen;
  }

  open(): Promise<void> {
    if (this.isOpen()) {
      return Promise.resolve();
    }

    assertValidMarlinDevicePath(this.devicePath);
    this.closingFlag = false;

    return new Promise<void>((resolve, reject) => {
      const port = new SerialPort({
        path: this.devicePath,
        baudRate: this.baudRate,
        autoOpen: false,
      });

      this.port = port;
      this.splitter.reset();

      port.on("data", (chunk: Buffer) => {
        this.handleChunk(chunk);
      });

      port.on("error", (err: Error) => {
        for (const listener of this.errorListeners) {
          listener(err);
        }
      });

      port.on("close", () => {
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
        // If close() was called while open() was in-flight, close immediately to avoid FD leak.
        if (this.closingFlag || this.port !== port) {
          this.openFlag = false;
          port.close(() => {
            reject(new Error("Serial transport closed during open"));
          });
          return;
        }
        this.openFlag = true;
        resolve();
      });
    });
  }

  write(data: string): Promise<void> {
    const port = this.port;
    if (!port || !this.isOpen()) {
      return Promise.reject(new Error("Serial transport is not open"));
    }

    return new Promise<void>((resolve, reject) => {
      port.write(data, "utf8", (writeErr) => {
        if (writeErr) {
          reject(writeErr);
          return;
        }
        port.drain((drainErr) => {
          if (drainErr) {
            reject(drainErr);
            return;
          }
          resolve();
        });
      });
    });
  }

  close(): Promise<void> {
    this.closingFlag = true;
    const port = this.port;
    this.port = null;
    this.openFlag = false;
    if (!port || !port.isOpen) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      port.close(() => {
        resolve();
      });
    });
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
