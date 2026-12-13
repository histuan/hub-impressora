import { randomUUID } from "node:crypto";
import type { EventCursor, HubEvent, PrinterStatus } from "@lapin/shared";

export type HubEventListener = (event: HubEvent) => void;

export class HubEventBus {
  readonly bootId = randomUUID();
  private seq = 0;
  private readonly statusRevs = new Map<string, number>();
  private readonly trustedStatusRevs = new WeakMap<PrinterStatus, number>();
  private readonly listeners = new Set<HubEventListener>();

  getCursor(): EventCursor {
    return { bootId: this.bootId, seq: this.seq };
  }

  allocateStatusRev(printerId: string): number {
    const nextRev = (this.statusRevs.get(printerId) ?? 0) + 1;
    this.statusRevs.set(printerId, nextRev);
    return nextRev;
  }

  /**
   * Stamps a status snapshot at the exact moment an adapter observes a state update,
   * recording bus ownership in a WeakMap so spoofed statusRev values are never trusted
   * while genuine observation-time revisions are preserved across HTTP/WS return order.
   */
  stampObservedStatus(status: PrinterStatus): PrinterStatus {
    const nextRev = this.allocateStatusRev(status.printerId);
    const stamped: PrinterStatus = {
      ...status,
      temperatures: { ...status.temperatures },
      statusRev: nextRev,
    };
    this.trustedStatusRevs.set(stamped, nextRev);
    return stamped;
  }

  cloneTrustedStatus(status: PrinterStatus): PrinterStatus {
    const trustedRev = this.trustedStatusRevs.get(status);
    const clone: PrinterStatus = {
      ...status,
      temperatures: { ...status.temperatures },
    };
    if (trustedRev !== undefined && trustedRev === status.statusRev) {
      this.trustedStatusRevs.set(clone, trustedRev);
    }
    return clone;
  }

  stampPrinterStatus(status: PrinterStatus): PrinterStatus {
    const trustedRev = this.trustedStatusRevs.get(status);
    if (trustedRev !== undefined && trustedRev === status.statusRev) {
      return this.cloneTrustedStatus(status);
    }
    return this.stampObservedStatus(status);
  }

  clearPrinterStatusRev(printerId: string): void {
    this.statusRevs.delete(printerId);
  }

  subscribe(listener: HubEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: HubEvent): void {
    this.seq += 1;
    const payload: HubEvent =
      event.type === "printer.status"
        ? {
            ...event,
            status: this.stampPrinterStatus(event.status),
          }
        : event;
    const stamped: HubEvent = {
      ...payload,
      bootId: this.bootId,
      seq: this.seq,
    };
    for (const listener of this.listeners) {
      try {
        listener(stamped);
      } catch {
        // Isolate subscriber failures so telemetry keeps flowing to other clients.
      }
    }
  }
}
