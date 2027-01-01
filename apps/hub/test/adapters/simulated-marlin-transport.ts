import assert from "node:assert/strict";
import {
  computeMarlinChecksum,
  type SerialTransport,
} from "../../../serial-daemon/dist/index.js";

export interface SimulatedMarlinTransportOptions {
  banner?: string;
  firmwareName?: string;
  /**
   * Optional scenario hook invoked after checksum verification and target tracking.
   * Return `true` to indicate the hook handled the command reply (skipping hold/default `ok`).
   */
  onCommand?: (cmd: string, transport: SimulatedMarlinTransport) => boolean | void;
}

interface HeldWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

export class SimulatedMarlinTransport implements SerialTransport {
  public openCount = 0;
  public readonly commands: string[] = [];
  public nozzleTarget = 0;
  public bedTarget = 0;
  public holdOnCommand: string | null = null;

  private openFlag = false;
  private heldAck: (() => void) | null = null;
  private readonly heldWaiters = new Map<string, Set<HeldWaiter>>();
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly banner: string;
  private readonly firmwareName: string;
  private readonly onCommand: SimulatedMarlinTransportOptions["onCommand"];

  constructor(
    public readonly devicePath: string,
    public readonly baudRate: number,
    options: SimulatedMarlinTransportOptions = {},
  ) {
    this.banner = options.banner ?? "echo:Marlin 2.1.2 (Simulated)";
    this.firmwareName = options.firmwareName ?? "Marlin 2.1.2 (Ender-3 V2 Sim)";
    this.onCommand = options.onCommand;
  }

  isOpen(): boolean {
    return this.openFlag;
  }

  async open(): Promise<void> {
    this.openCount += 1;
    this.openFlag = true;
    queueMicrotask(() => {
      if (this.openFlag) {
        this.emitLine("start");
        this.emitLine(this.banner);
      }
    });
  }

  async write(data: string): Promise<void> {
    if (!this.openFlag) throw new Error("EIO");
    const trimmed = data.replace(/\r?\n$/, "");
    let cmd = trimmed;
    const starIdx = trimmed.lastIndexOf("*");
    if (starIdx > 0 && trimmed.startsWith("N")) {
      const payload = trimmed.slice(0, starIdx);
      const cs = Number.parseInt(trimmed.slice(starIdx + 1), 10);
      assert.equal(cs, computeMarlinChecksum(payload), `Invalid checksum in '${trimmed}'`);
      cmd = payload.slice(payload.indexOf(" ") + 1);
    }
    this.commands.push(cmd);

    const heater = /^(M104|M140)\s+S(\d+)$/.exec(cmd);
    if (heater) {
      if (heater[1] === "M104") this.nozzleTarget = Number(heater[2]);
      else this.bedTarget = Number(heater[2]);
    }

    if (this.onCommand?.(cmd, this) === true) {
      return;
    }

    if (this.holdOnCommand !== null && cmd === this.holdOnCommand) {
      this.heldAck = () => {
        if (this.openFlag) {
          this.emitLine(
            `T:${this.nozzleTarget}.00 /${this.nozzleTarget}.00 B:${this.bedTarget}.00 /${this.bedTarget}.00`,
          );
          this.emitLine("ok");
        }
      };
      const waiters = this.heldWaiters.get(cmd);
      if (waiters) {
        this.heldWaiters.delete(cmd);
        for (const waiter of waiters) waiter.resolve();
      }
      return;
    }

    queueMicrotask(() => {
      if (!this.openFlag) return;
      if (cmd === "M115") {
        this.emitLine(`FIRMWARE_NAME:${this.firmwareName}`);
        this.emitLine("ok");
        return;
      }
      if (cmd === "M105") {
        this.emitLine(
          `ok T:25.00 /${this.nozzleTarget}.00 B:24.00 /${this.bedTarget}.00`,
        );
        return;
      }
      this.emitLine("ok");
    });
  }

  isHolding(): boolean {
    return this.heldAck !== null;
  }

  waitHeld(cmd: string, timeoutMs = 5_000): Promise<void> {
    if (this.heldAck !== null && this.commands.at(-1) === cmd) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: HeldWaiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      let set = this.heldWaiters.get(cmd);
      if (!set) {
        set = new Set();
        this.heldWaiters.set(cmd, set);
      }
      set.add(waiter);
      const timer = setTimeout(() => {
        set.delete(waiter);
        if (set.size === 0) this.heldWaiters.delete(cmd);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for board command '${cmd}'`));
      }, timeoutMs);
      timer.unref();
    });
  }

  releaseHeld(): void {
    const fn = this.heldAck;
    this.heldAck = null;
    fn?.();
  }

  async close(): Promise<void> {
    if (!this.openFlag) return;
    this.openFlag = false;
    this.heldAck = null;
    for (const waiters of this.heldWaiters.values()) {
      for (const waiter of waiters) {
        waiter.reject(new Error("Transport closed"));
      }
    }
    this.heldWaiters.clear();
    for (const listener of this.closeListeners) listener();
  }

  emitLine(line: string): void {
    for (const listener of this.lineListeners) listener(line);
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
