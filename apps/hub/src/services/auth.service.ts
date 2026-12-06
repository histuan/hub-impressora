import type { DatabaseSync } from "node:sqlite";
import {
  AppError,
  type CreateUserInput,
  type LoginInput,
  type SessionUser,
  type UpdateUserInput,
} from "@lapam/shared";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { generateSessionToken, hashSessionToken } from "../auth/session.js";
import type { HubConfig } from "../config.js";
import type { AuditRepository } from "../db/audit.repo.js";
import { withImmediateTransaction } from "../db/database.js";
import type { SessionsRepository } from "../db/sessions.repo.js";
import { toPublicUser, type UsersRepository } from "../db/users.repo.js";

// Valid-format dummy scrypt hash used to equalize response time for unknown/inactive accounts.
const DUMMY_SCRYPT_HASH =
  "scrypt:000102030405060708090a0b0c0d0e0f:" + "00".repeat(64);

const DISALLOWED_BOOTSTRAP_PASSWORDS = new Set([
  "change-me-strong-password",
  "changeme",
  "password",
  "admin123",
  "12345678",
]);

const LOGIN_WINDOW_MS = 60_000;
const MAX_TRACKED_USERNAMES = 1000;

export interface SessionRevocationScope {
  tokenHash?: string;
  userId?: string;
}

export class AuthService {
  private readonly failedAttemptsByUser = new Map<string, number[]>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly usersRepo: UsersRepository,
    private readonly sessionsRepo: SessionsRepository,
    private readonly auditRepo: AuditRepository,
    private readonly config: HubConfig,
    private readonly onSessionsRevoked?: (scope: SessionRevocationScope) => void,
  ) {}

  async bootstrapInitialAdminIfNeeded(): Promise<SessionUser | null> {
    if (this.usersRepo.count() > 0) {
      return null;
    }

    const username = this.config.bootstrapAdminUsername;
    const password = this.config.bootstrapAdminPassword;
    if (!username || !password) {
      return null;
    }

    if (DISALLOWED_BOOTSTRAP_PASSWORDS.has(password.trim().toLowerCase())) {
      throw new Error(
        "Refusing to bootstrap admin with an insecure placeholder password. Set a strong LAPAM_ADMIN_PASSWORD.",
      );
    }

    const passwordHash = await hashPassword(password);
    const admin = this.usersRepo.create({
      username,
      displayName: this.config.bootstrapAdminDisplayName,
      passwordHash,
      role: "admin",
    });

    this.auditRepo.record({
      userId: admin.id,
      action: "user.bootstrap_admin",
      details: { username: admin.username },
    });

    return admin;
  }

  async login(
    input: LoginInput,
  ): Promise<{ user: SessionUser; token: string; maxAgeSec: number }> {
    const normalizedUser = input.username.trim().toLowerCase();
    this.assertUsernameNotRateLimited(normalizedUser);

    const stored = this.usersRepo.findByUsername(input.username);
    if (!stored || !stored.active) {
      await verifyPassword(input.password, DUMMY_SCRYPT_HASH);
      this.recordFailedUsernameAttempt(normalizedUser);
      throw new AppError("INVALID_CREDENTIALS", 401);
    }

    const valid = await verifyPassword(input.password, stored.passwordHash);
    if (!valid) {
      this.recordFailedUsernameAttempt(normalizedUser);
      throw new AppError("INVALID_CREDENTIALS", 401);
    }

    this.failedAttemptsByUser.delete(normalizedUser);
    this.sessionsRepo.deleteExpired(new Date().toISOString());

    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const maxAgeSec = Math.round(this.config.sessionTtlHours * 3600);
    const expiresAt = new Date(Date.now() + maxAgeSec * 1000).toISOString();

    this.sessionsRepo.create(tokenHash, stored.id, expiresAt);
    this.auditRepo.record({
      userId: stored.id,
      action: "auth.login",
    });

    return { user: toPublicUser(stored), token, maxAgeSec };
  }

  logout(tokenHash: string | undefined, userId: string | undefined): void {
    if (tokenHash) {
      this.sessionsRepo.deleteByTokenHash(tokenHash);
      this.onSessionsRevoked?.({ tokenHash });
    }
    if (userId) {
      this.auditRepo.record({ userId, action: "auth.logout" });
    }
  }

  listUsers(): SessionUser[] {
    return this.usersRepo.listAll();
  }

  async createUser(
    actor: SessionUser,
    input: CreateUserInput,
  ): Promise<SessionUser> {
    const existing = this.usersRepo.findByUsername(input.username);
    if (existing) {
      throw new AppError("USER_EXISTS", 409, { username: input.username });
    }

    const passwordHash = await hashPassword(input.password);
    let created: SessionUser;
    try {
      created = this.usersRepo.create({
        username: input.username,
        displayName: input.displayName,
        passwordHash,
        role: input.role,
      });
    } catch (err) {
      if (isSqliteUniqueConstraintError(err)) {
        throw new AppError("USER_EXISTS", 409, { username: input.username });
      }
      throw err;
    }

    this.auditRepo.record({
      userId: actor.id,
      action: "user.created",
      details: { targetUserId: created.id, role: created.role },
    });

    return created;
  }

  async updateUser(
    actor: SessionUser,
    targetUserId: string,
    input: UpdateUserInput,
  ): Promise<SessionUser> {
    const existingPre = this.usersRepo.findById(targetUserId);
    if (!existingPre) {
      throw new AppError("USER_NOT_FOUND", 404);
    }

    if (
      actor.id === targetUserId &&
      (input.active === false || input.role === "member")
    ) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Cannot deactivate or demote your own admin account",
      });
    }

    const passwordHash = input.password
      ? await hashPassword(input.password)
      : undefined;

    const { updated, shouldRevoke } = withImmediateTransaction(this.db, () => {
      const existing = this.usersRepo.findById(targetUserId);
      if (!existing) {
        throw new AppError("USER_NOT_FOUND", 404);
      }

      const removingAdminPrivilege =
        existing.role === "admin" &&
        existing.active &&
        (input.active === false || input.role === "member");
      if (removingAdminPrivilege && this.usersRepo.countActiveAdmins() <= 1) {
        throw new AppError("FORBIDDEN", 403, {
          reason: "Cannot remove or deactivate the last active admin account",
        });
      }

      const next = this.usersRepo.update(targetUserId, {
        displayName: input.displayName,
        passwordHash,
        role: input.role,
        active: input.active,
      });
      if (!next) {
        throw new AppError("USER_NOT_FOUND", 404);
      }

      const revoke =
        input.active === false ||
        input.password !== undefined ||
        (existing.role === "admin" && input.role === "member");
      if (revoke) {
        this.sessionsRepo.deleteAllForUser(targetUserId);
      }

      this.auditRepo.record({
        userId: actor.id,
        action: "user.updated",
        details: {
          targetUserId,
          active: next.active,
          role: next.role,
        },
      });

      return { updated: next, shouldRevoke: revoke };
    });

    if (shouldRevoke) {
      this.onSessionsRevoked?.({ userId: targetUserId });
    }

    return updated;
  }

  private assertUsernameNotRateLimited(normalizedUser: string): void {
    const now = Date.now();
    const maxAttempts = Math.max(this.config.loginRateLimitMax * 2, 10);
    const list = this.failedAttemptsByUser.get(normalizedUser);
    if (!list) return;

    const recent = list.filter((ts) => now - ts < LOGIN_WINDOW_MS);
    if (recent.length === 0) {
      this.failedAttemptsByUser.delete(normalizedUser);
      return;
    }
    this.failedAttemptsByUser.set(normalizedUser, recent);
    if (recent.length >= maxAttempts) {
      throw new AppError("RATE_LIMITED", 429);
    }
  }

  private recordFailedUsernameAttempt(normalizedUser: string): void {
    const now = Date.now();
    if (
      !this.failedAttemptsByUser.has(normalizedUser) &&
      this.failedAttemptsByUser.size >= MAX_TRACKED_USERNAMES
    ) {
      const oldestKey = this.failedAttemptsByUser.keys().next().value;
      if (oldestKey !== undefined) {
        this.failedAttemptsByUser.delete(oldestKey);
      }
    }
    const existing = this.failedAttemptsByUser.get(normalizedUser) ?? [];
    const recent = existing.filter((ts) => now - ts < LOGIN_WINDOW_MS);
    recent.push(now);
    this.failedAttemptsByUser.set(normalizedUser, recent);
  }
}

function isSqliteUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { errcode?: unknown; message?: unknown };
  if (record.errcode === 2067) return true;
  return (
    typeof record.message === "string" &&
    /UNIQUE constraint failed/i.test(record.message)
  );
}
