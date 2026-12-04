import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError, type SessionUser } from "@lapam/shared";
import type { SessionsRepository } from "../db/sessions.repo.js";

export const SESSION_COOKIE_NAME = "lapam_session";

declare module "fastify" {
  interface FastifyRequest {
    sessionUser?: SessionUser;
    sessionTokenHash?: string;
  }
}

export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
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
): { user: SessionUser; tokenHash: string } | null {
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (!token || token.length < 32) {
    return null;
  }
  const tokenHash = hashSessionToken(token);
  const user = sessionsRepo.findValidUser(tokenHash, new Date().toISOString());
  if (!user) {
    return null;
  }
  return { user, tokenHash };
}

export function createAuthHooks(sessionsRepo: SessionsRepository) {
  async function requireAuth(request: FastifyRequest): Promise<void> {
    const resolved = resolveSessionFromRequest(request, sessionsRepo);
    if (!resolved) {
      throw new AppError("UNAUTHORIZED", 401);
    }
    request.sessionUser = resolved.user;
    request.sessionTokenHash = resolved.tokenHash;
  }

  async function requireAdmin(request: FastifyRequest): Promise<void> {
    await requireAuth(request);
    if (request.sessionUser?.role !== "admin") {
      throw new AppError("FORBIDDEN", 403);
    }
  }

  return { requireAuth, requireAdmin };
}
