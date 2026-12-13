import { randomUUID } from "node:crypto";
import type { EventCursor, HubEvent, PrinterStatus } from "@lapin/shared";

export type HubEventListener = (event: HubEvent) => void;

export class HubEventBus {
  readonly bootId = randomUUID();
  private seq = 0;
  private readonly statusRevs = new Map<string, number>();
  private readonly listeners = new Set<HubEventListener>();

  getCursor(): EventCursor {
    return { bootId: this.bootId, seq: this.seq };
  }

  stampPrinterStatus(status: PrinterStatus): PrinterStatus {
    const nextRev = (this.statusRevs.get(status.printerId) ?? 0) + 1;
    this.statusRevs.set(status.printerId, nextRev);
    return {
      ...status,
      temperatures: { ...status.temperatures },
      statusRev: nextRev,
    };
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
