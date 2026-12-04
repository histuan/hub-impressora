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
import type { SessionsRepository } from "../db/sessions.repo.js";
import { toPublicUser, type UsersRepository } from "../db/users.repo.js";

// Valid-format dummy scrypt hash used to equalize response time for unknown/inactive accounts.
const DUMMY_SCRYPT_HASH =
  "scrypt:000102030405060708090a0b0c0d0e0f:" + "00".repeat(64);

export class AuthService {
  constructor(
    private readonly usersRepo: UsersRepository,
    private readonly sessionsRepo: SessionsRepository,
    private readonly auditRepo: AuditRepository,
    private readonly config: HubConfig,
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
    const stored = this.usersRepo.findByUsername(input.username);
    if (!stored || !stored.active) {
      await verifyPassword(input.password, DUMMY_SCRYPT_HASH);
      throw new AppError("INVALID_CREDENTIALS", 401);
    }

    const valid = await verifyPassword(input.password, stored.passwordHash);
    if (!valid) {
      throw new AppError("INVALID_CREDENTIALS", 401);
    }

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
    const created = this.usersRepo.create({
      username: input.username,
      displayName: input.displayName,
      passwordHash,
      role: input.role,
    });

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
    const existing = this.usersRepo.findById(targetUserId);
    if (!existing) {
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

    const updated = this.usersRepo.update(targetUserId, {
      displayName: input.displayName,
      passwordHash,
      role: input.role,
      active: input.active,
    });
    if (!updated) {
      throw new AppError("USER_NOT_FOUND", 404);
    }

    if (input.active === false || input.password !== undefined) {
      this.sessionsRepo.deleteAllForUser(targetUserId);
    }

    this.auditRepo.record({
      userId: actor.id,
      action: "user.updated",
      details: {
        targetUserId,
        active: updated.active,
        role: updated.role,
      },
    });

    return updated;
  }
}
