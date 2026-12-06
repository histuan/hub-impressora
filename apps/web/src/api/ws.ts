import { HubEventSchema, type HubEvent } from "@lapin/shared";
import type { WsConnectionState } from "./types.js";

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000] as const;

export interface HubSocketCallbacks {
  onEvent: (event: HubEvent) => void;
  onStateChange: (state: WsConnectionState) => void;
  onReconnect?: () => void;
  onAuthProbe?: () => Promise<boolean>;
}

export class HubSocketClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private attempt = 0;
  private hasConnectedOnce = false;
  private openedCurrent = false;
  private acceptedCurrent = false;
  private disposed = false;

  constructor(private readonly callbacks: HubSocketCallbacks) {}

  connect(): void {
    if (this.disposed) return;
    this.clearTimer();
    this.openedCurrent = false;
    this.acceptedCurrent = false;
    this.callbacks.onStateChange(
      this.hasConnectedOnce ? "reconnecting" : "connecting",
    );

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${window.location.host}/api/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.disposed || this.ws !== ws) return;
      this.openedCurrent = true;
    });

    ws.addEventListener("message", (msg) => {
      if (this.disposed || this.ws !== ws || typeof msg.data !== "string") return;
      try {
        const parsed = HubEventSchema.safeParse(JSON.parse(msg.data));
        if (parsed.success) {
          if (!this.acceptedCurrent) {
            this.acceptedCurrent = true;
            const reconnected = this.hasConnectedOnce;
            this.hasConnectedOnce = true;
            this.attempt = 0;
            this.callbacks.onStateChange("connected");
            if (reconnected) {
              this.callbacks.onReconnect?.();
            }
          }
          this.callbacks.onEvent(parsed.data);
        }
      } catch {
        // Ignore malformed frame
      }
    });

    ws.addEventListener("close", (ev) => {
      if (this.disposed || this.ws !== ws) return;
      this.ws = null;
      // Session rotated (e.g. password changed on this browser): reconnect with fresh cookie
      if (ev.code === 4402) {
        this.scheduleReconnect();
        return;
      }
      // Policy violation or auth error: probe auth immediately; reconnect if a fresh valid cookie exists
      if (ev.code === 1008 || ev.code === 4401) {
        this.callbacks.onStateChange("disconnected");
        if (this.callbacks.onAuthProbe) {
          void this.callbacks.onAuthProbe().then((stillAuthenticated) => {
            if (this.disposed) return;
            if (stillAuthenticated) {
              this.scheduleReconnect();
            }
          });
        }
        return;
      }
      // Connection cap exceeded (4429): keep exponential backoff without hammering /api/auth/me
      if (ev.code === 4429) {
        this.scheduleReconnect();
        return;
      }
      if (!this.openedCurrent && this.callbacks.onAuthProbe) {
        void this.callbacks.onAuthProbe().then((stillAuthenticated) => {
          if (this.disposed) return;
          if (!stillAuthenticated) {
            this.callbacks.onStateChange("disconnected");
            return;
          }
          this.scheduleReconnect();
        });
        return;
      }
      this.scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      // Close handler schedules reconnect
    });
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    if (this.ws) {
      this.ws.close(1000, "client dispose");
      this.ws = null;
    }
    this.callbacks.onStateChange("disconnected");
  }

  private scheduleReconnect(): void {
    if (this.disposed) return;
    const delay =
      RECONNECT_DELAYS_MS[
        Math.min(this.attempt, RECONNECT_DELAYS_MS.length - 1)
      ] ?? 15000;
    this.attempt += 1;
    this.callbacks.onStateChange("reconnecting");
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
