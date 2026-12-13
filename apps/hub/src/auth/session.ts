import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  AppError,
  isAdminRole,
  isMasterAdminRole,
  type SessionUser,
} from "@lapin/shared";
import type { HubConfig } from "../config.js";
import type { SessionsRepository } from "../db/sessions.repo.js";

export const SESSION_COOKIE_NAME = "lapin_session";

declare module "fastify" {
  interface FastifyRequest {
    sessionUser?: SessionUser;
    sessionTokenHash?: string;
    sessionExpiresAt?: string;
  }
}

export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function isSecureCookieContext(
  request: FastifyRequest,
  config: HubConfig,
): boolean {
  return config.cookieSecure || request.protocol === "https";
}

export function setSessionCookie(
  reply: FastifyReply,
  token: string,
  options: { maxAgeSec: number; secure: boolean },
): void {
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: options.secure,
    maxAge: options.maxAgeSec,
  });
}

export function clearSessionCookie(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(SESSION_COOKIE_NAME, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure,
  });
}

export function resolveSessionFromRequest(
  request: FastifyRequest,
  sessionsRepo: SessionsRepository,
): { user: SessionUser; tokenHash: string; expiresAt: string } | null {
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (!token || token.length < 32) {
    return null;
  }
  const tokenHash = hashSessionToken(token);
  const found = sessionsRepo.findValidSession(
    tokenHash,
    new Date().toISOString(),
  );
  if (!found) {
    return null;
  }
  return { user: found.user, tokenHash, expiresAt: found.expiresAt };
}

export function createAuthHooks(
  sessionsRepo: SessionsRepository,
  config: HubConfig,
) {
  async function requireAuth(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const resolved = resolveSessionFromRequest(request, sessionsRepo);
    if (!resolved) {
      // Clear stale/revoked cookie only on non-probe /api/auth/me so speculative
      // background probes (?probe=1) or concurrent API calls carrying a just-rotated
      // token never wipe a newer cookie issued by another tab.
      const [pathname = "/", query = ""] = request.url.split("?");
      const isProbe = new URLSearchParams(query).get("probe") === "1";
      if (
        pathname === "/api/auth/me" &&
        !isProbe &&
        request.cookies[SESSION_COOKIE_NAME]
      ) {
        clearSessionCookie(reply, isSecureCookieContext(request, config));
      }
      throw new AppError("UNAUTHORIZED", 401);
    }
    request.sessionUser = resolved.user;
    request.sessionTokenHash = resolved.tokenHash;
    request.sessionExpiresAt = resolved.expiresAt;
  }

  async function requireAdmin(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    await requireAuth(request, reply);
    if (!isAdminRole(request.sessionUser?.role)) {
      throw new AppError("FORBIDDEN", 403);
    }
  }

  async function requireMasterAdmin(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    await requireAuth(request, reply);
    if (!isMasterAdminRole(request.sessionUser?.role)) {
      throw new AppError("FORBIDDEN", 403);
    }
  }

  return { requireAuth, requireAdmin, requireMasterAdmin };
}
