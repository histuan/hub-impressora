import type { HubEvent } from "@lapam/shared";

export type HubEventListener = (event: HubEvent) => void;

export class HubEventBus {
  private readonly listeners = new Set<HubEventListener>();

  subscribe(listener: HubEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: HubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures so telemetry keeps flowing to other clients.
      }
    }
  }
}
