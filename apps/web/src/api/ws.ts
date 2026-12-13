import { HubEventSchema, type HubEvent } from "@lapin/shared";
import type { WsConnectionState } from "./types.js";

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000] as const;
const DEFAULT_SESSION_REPLACED_DELAY_MS = 500;
const DEFAULT_SESSION_REPLACED_RETRY_DELAY_MS = 1000;

export type AuthProbeResult = boolean | "retry";

export interface AuthProbeContext {
  sessionReplaced?: boolean;
  allowRetry?: boolean;
}

export interface WebSocketLike {
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (ev: { code: number; reason: string }) => void,
  ): void;
  addEventListener(type: "error", listener: () => void): void;
}

export interface HubSocketCallbacks {
  onEvent: (event: HubEvent) => void;
  onStateChange: (state: WsConnectionState) => void;
  onReconnect?: () => void;
  onAuthProbe?: (context?: AuthProbeContext) => Promise<AuthProbeResult>;
}

export interface HubSocketOptions {
  url?: string;
  createWebSocket?: (url: string) => WebSocketLike;
  sessionReplacedInitialDelayMs?: number;
  sessionReplacedRetryDelayMs?: number;
}

function resolveDefaultWsUrl(): string {
  const loc = (
    globalThis as { window?: { location?: { protocol: string; host: string } } }
  ).window?.location;
  const protocol = loc?.protocol === "https:" ? "wss:" : "ws:";
  const host = loc?.host ?? "localhost";
  return `${protocol}//${host}/api/ws`;
}

export class HubSocketClient {
  private ws: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private hasConnectedOnce = false;
  private openedCurrent = false;
  private acceptedCurrent = false;
  private disposed = false;

  constructor(
    private readonly callbacks: HubSocketCallbacks,
    private readonly options: HubSocketOptions = {},
  ) {}

  connect(): void {
    if (this.disposed) return;
    this.clearTimer();
    this.openedCurrent = false;
    this.acceptedCurrent = false;
    this.callbacks.onStateChange(
      this.hasConnectedOnce ? "reconnecting" : "connecting",
    );

    const url = this.options.url ?? resolveDefaultWsUrl();
    const ws: WebSocketLike = this.options.createWebSocket
      ? this.options.createWebSocket(url)
      : new WebSocket(url);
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
      // Policy violation or auth error: probe auth; if replaced by another tab's login,
      // wait before probing (and allow one retry) so slow-RTT Set-Cookie / BroadcastChannel settle first.
      if (ev.code === 1008 || ev.code === 4401) {
        this.callbacks.onStateChange("disconnected");
        if (this.callbacks.onAuthProbe) {
          const runProbe = (context?: AuthProbeContext) => {
            if (this.disposed || !this.callbacks.onAuthProbe) return;
            void this.callbacks.onAuthProbe(context).then((outcome) => {
              if (this.disposed) return;
              if (outcome === true) {
                this.scheduleReconnect();
              } else if (outcome === "retry" && context?.allowRetry) {
                const retryDelayMs =
                  this.options.sessionReplacedRetryDelayMs ??
                  DEFAULT_SESSION_REPLACED_RETRY_DELAY_MS;
                this.reconnectTimer = globalThis.setTimeout(() => {
                  this.reconnectTimer = null;
                  runProbe({ sessionReplaced: true, allowRetry: false });
                }, retryDelayMs);
              }
            });
          };
          if (ev.code === 4401 && ev.reason === "Session replaced") {
            const initialDelayMs =
              this.options.sessionReplacedInitialDelayMs ??
              DEFAULT_SESSION_REPLACED_DELAY_MS;
            this.reconnectTimer = globalThis.setTimeout(() => {
              this.reconnectTimer = null;
              runProbe({ sessionReplaced: true, allowRetry: true });
            }, initialDelayMs);
          } else {
            runProbe();
          }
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
          if (stillAuthenticated !== true) {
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
    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimer(): void {
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
