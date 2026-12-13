import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "@lapin/shared";
import { assertSameOriginRequest } from "../auth/security-guards.js";
import type { SessionsRepository } from "../db/sessions.repo.js";
import type { HubEventBus } from "../events/event-bus.js";
import type { SessionRevocationScope } from "../services/auth.service.js";

const MAX_CONNECTIONS_PER_USER = 10;
const MAX_TOTAL_CONNECTIONS = 64;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;

interface ManagedWebSocket {
  readyState: number;
  bufferedAmount: number;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  send(data: string): void;
}

interface TrackedSocket {
  socket: ManagedWebSocket;
  tokenHash: string;
  userId: string;
  expiresAtMs: number;
  isAlive: boolean;
}

export class WsSessionRegistry {
  private readonly connections = new Set<TrackedSocket>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const entry of this.connections) {
        if (entry.expiresAtMs <= now) {
          this.closeEntry(entry, 4401, "Session expired");
          continue;
        }
        if (!entry.isAlive) {
          entry.socket.terminate();
          this.connections.delete(entry);
          continue;
        }
        entry.isAlive = false;
        try {
          entry.socket.ping();
        } catch {
          entry.socket.terminate();
          this.connections.delete(entry);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  canAccept(userId: string): boolean {
    if (this.connections.size >= MAX_TOTAL_CONNECTIONS) {
      return false;
    }
    let userCount = 0;
    for (const entry of this.connections) {
      if (entry.userId === userId) {
        userCount += 1;
      }
    }
    return userCount < MAX_CONNECTIONS_PER_USER;
  }

  add(entry: TrackedSocket): void {
    this.connections.add(entry);
  }

  remove(entry: TrackedSocket): void {
    this.connections.delete(entry);
  }

  revoke(scope: SessionRevocationScope): void {
    const closeCode = scope.closeCode ?? 4401;
    const closeReason = scope.closeReason ?? "Session revoked";
    for (const entry of this.connections) {
      if (
        scope.excludeTokenHash &&
        entry.tokenHash === scope.excludeTokenHash
      ) {
        continue;
      }
      if (
        (scope.tokenHash && entry.tokenHash === scope.tokenHash) ||
        (scope.userId && entry.userId === scope.userId)
      ) {
        this.closeEntry(entry, closeCode, closeReason);
      }
    }
  }

  dispose(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const entry of Array.from(this.connections)) {
      this.closeEntry(entry, 1001, "Server shutting down", true);
    }
    this.connections.clear();
  }

  private closeEntry(
    entry: TrackedSocket,
    code: number,
    reason: string,
    forceTerminateAfterGrace = false,
  ): void {
    this.connections.delete(entry);
    try {
      if (entry.socket.readyState === 1 || entry.socket.readyState === 0) {
        entry.socket.close(code, reason);
      }
      if (forceTerminateAfterGrace) {
        // Half-open mobile sockets never echo Close frames; terminate after a short grace so
        // app.close() finishes cleanly instead of stalling 15s and skipping db.close().
        const killTimer = setTimeout(() => {
          try {
            if (entry.socket.readyState !== 3) {
              entry.socket.terminate();
            }
          } catch {
            // Ignore already-closed sockets
          }
        }, 150);
        killTimer.unref();
      }
    } catch {
      entry.socket.terminate();
    }
  }
}

export interface WsRoutesDeps {
  eventBus: HubEventBus;
  wsRegistry: WsSessionRegistry;
  sessionsRepo: SessionsRepository;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

export async function registerWsRoutes(
  app: FastifyInstance,
  deps: WsRoutesDeps,
): Promise<void> {
  deps.wsRegistry.startHeartbeat();

  app.get(
    "/api/ws",
    {
      websocket: true,
      preHandler: async (request, reply) => {
        assertSameOriginRequest(request, { isWebSocket: true });
        await deps.requireAuth(request, reply);
        const userId = request.sessionUser?.id ?? "";
        if (!userId || !deps.wsRegistry.canAccept(userId)) {
          throw new AppError("RATE_LIMITED", 429, {
            reason: "Too many WebSocket connections",
          });
        }
      },
    },
    (socket, request) => {
      const userId = request.sessionUser?.id ?? "";
      const tokenHash = request.sessionTokenHash ?? "";

      if (!userId || !tokenHash) {
        socket.close(4401, "Session revoked");
        return;
      }

      const liveSession = deps.sessionsRepo.findValidSession(
        tokenHash,
        new Date().toISOString(),
      );
      if (!liveSession || liveSession.user.id !== userId) {
        socket.close(4401, "Session revoked");
        return;
      }

      if (!deps.wsRegistry.canAccept(userId)) {
        socket.close(4429, "Too many WebSocket connections");
        return;
      }

      const expiresAtMs = Date.parse(liveSession.expiresAt);
      const tracked: TrackedSocket = {
        socket,
        tokenHash,
        userId,
        expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now(),
        isAlive: true,
      };
      deps.wsRegistry.add(tracked);

      socket.on("pong", () => {
        tracked.isAlive = true;
      });

      // Stream is strictly server-to-client; close clients that attempt to flood messages.
      socket.on("message", () => {
        socket.close(4400, "Read-only telemetry stream");
      });

      const unsubscribe = deps.eventBus.subscribe((event) => {
        if (socket.readyState !== 1) return;
        if (tracked.expiresAtMs <= Date.now()) {
          socket.close(4401, "Session expired");
          return;
        }
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          socket.terminate();
          return;
        }
        socket.send(JSON.stringify(event));
      });

      const cleanup = () => {
        unsubscribe();
        deps.wsRegistry.remove(tracked);
      };

      // Register close/error handlers BEFORE sending hub.hello so a mid-upgrade disconnect never leaks tracked entries.
      socket.on("close", cleanup);
      socket.on("error", cleanup);

      try {
        const cursor = deps.eventBus.getCursor();
        socket.send(
          JSON.stringify({
            type: "hub.hello",
            serverTime: new Date().toISOString(),
            bootId: cursor.bootId,
            seq: cursor.seq,
          }),
        );
      } catch {
        cleanup();
      }
    },
  );
}
