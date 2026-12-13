import type { DatabaseSync } from "node:sqlite";
import {
  AppError,
  isAdminRole,
  isMasterAdminRole,
  type ChangeMyPasswordInput,
  type CreateUserInput,
  type LoginInput,
  type SessionUser,
  type UpdateMyProfileInput,
  type UpdateUserInput,
  type UserRole,
} from "@lapin/shared";
import { hashPassword, verifyPassword } from "../auth/password.js";
import { generateSessionToken, hashSessionToken } from "../auth/session.js";
import type { HubConfig } from "../config.js";
import { validateAvatarImage } from "../core/avatar-image.js";
import type { AuditRepository } from "../db/audit.repo.js";
import {
  isSqliteUniqueConstraintError,
  withImmediateTransaction,
} from "../db/database.js";
import type { SessionsRepository } from "../db/sessions.repo.js";
import {
  toPublicUser,
  type StoredUserAvatar,
  type UsersRepository,
} from "../db/users.repo.js";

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
const MAX_CONCURRENT_SCRYPT = 8;

export interface SessionRevocationScope {
  tokenHash?: string;
  userId?: string;
  excludeTokenHash?: string | undefined;
  closeCode?: number | undefined;
  closeReason?: string | undefined;
}

export class AuthService {
  private readonly failedLoginAttemptsByUser = new Map<string, number[]>();
  private readonly failedUnknownLoginAttempts = new Map<string, number[]>();
  private readonly failedPasswordAttemptsByUser = new Map<string, number[]>();
  private readonly inFlightLoginByUser = new Map<string, number>();
  private readonly inFlightPasswordByUser = new Map<string, number>();
  private activeScryptOps = 0;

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
        "Refusing to bootstrap admin with an insecure placeholder password. Set a strong LAPIN_ADMIN_PASSWORD.",
      );
    }

    const passwordHash = await hashPassword(password);
    const admin = this.usersRepo.create({
      username,
      displayName: this.config.bootstrapAdminDisplayName,
      passwordHash,
      role: "master_admin",
    });

    this.auditRepo.record({
      userId: admin.id,
      action: "user.bootstrap_admin",
      details: { username: admin.username, role: admin.role },
    });

    return admin;
  }

  async login(
    input: LoginInput,
    previousTokenHash?: string,
  ): Promise<{
    user: SessionUser;
    token: string;
    maxAgeSec: number;
    notifyReplacedSockets: () => void;
  }> {
    const normalizedUser = input.username.trim().toLowerCase();
    const stored = this.usersRepo.findByUsername(input.username);
    const tracker = stored
      ? this.failedLoginAttemptsByUser
      : this.failedUnknownLoginAttempts;

    this.assertNotRateLimited(tracker, normalizedUser, this.inFlightLoginByUser);

    if (this.activeScryptOps >= MAX_CONCURRENT_SCRYPT) {
      throw new AppError("RATE_LIMITED", 429);
    }

    this.incrementInFlight(this.inFlightLoginByUser, normalizedUser);
    this.activeScryptOps += 1;
    let valid = false;
    try {
      if (!stored || !stored.active) {
        await verifyPassword(input.password, DUMMY_SCRYPT_HASH);
        this.recordFailedAttempt(tracker, normalizedUser, Boolean(stored));
        throw new AppError("INVALID_CREDENTIALS", 401);
      }

      valid = await verifyPassword(input.password, stored.passwordHash);
      if (!valid) {
        this.recordFailedAttempt(tracker, normalizedUser, true);
        throw new AppError("INVALID_CREDENTIALS", 401);
      }
    } finally {
      this.activeScryptOps = Math.max(0, this.activeScryptOps - 1);
      this.decrementInFlight(this.inFlightLoginByUser, normalizedUser);
    }

    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const maxAgeSec = Math.round(this.config.sessionTtlHours * 3600);
    const expiresAt = new Date(Date.now() + maxAgeSec * 1000).toISOString();
    const replacedTokenHash =
      previousTokenHash && previousTokenHash !== tokenHash
        ? previousTokenHash
        : undefined;

    const user = withImmediateTransaction(this.db, () => {
      const fresh = this.usersRepo.findById(stored.id);
      if (!fresh || !fresh.active || fresh.passwordHash !== stored.passwordHash) {
        throw new AppError("INVALID_CREDENTIALS", 401);
      }

      const nowIso = new Date().toISOString();
      this.sessionsRepo.deleteExpired(nowIso);
      if (replacedTokenHash) {
        this.sessionsRepo.deleteByTokenHash(replacedTokenHash);
      }
      this.sessionsRepo.create(tokenHash, fresh.id, expiresAt);
      this.auditRepo.record({
        userId: fresh.id,
        action: "auth.login",
      });
      return toPublicUser(fresh);
    });

    const notifyReplacedSockets = () => {
      if (replacedTokenHash) {
        this.onSessionsRevoked?.({
          tokenHash: replacedTokenHash,
          closeCode: 4401,
          closeReason: "Session replaced",
        });
      }
    };

    this.failedLoginAttemptsByUser.delete(normalizedUser);
    return { user, token, maxAgeSec, notifyReplacedSockets };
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

  updateMyProfile(
    actor: SessionUser,
    input: UpdateMyProfileInput,
  ): SessionUser {
    return withImmediateTransaction(this.db, () => {
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }

      const updated = this.usersRepo.update(freshActor.id, {
        displayName: input.displayName,
      });
      if (!updated) {
        throw new AppError("USER_NOT_FOUND", 404);
      }

      this.auditRepo.record({
        userId: freshActor.id,
        action: "user.profile_updated",
        details: { displayName: updated.displayName },
      });

      return updated;
    });
  }

  async changeMyPassword(
    actor: SessionUser,
    currentTokenHash: string | undefined,
    input: ChangeMyPasswordInput,
  ): Promise<{
    user: SessionUser;
    token: string;
    maxAgeSec: number;
    notifyRotatedSockets: () => void;
  }> {
    if (!currentTokenHash) {
      throw new AppError("UNAUTHORIZED", 401);
    }

    this.assertNotRateLimited(
      this.failedPasswordAttemptsByUser,
      actor.id,
      this.inFlightPasswordByUser,
    );

    const existingPre = this.usersRepo.findById(actor.id);
    if (!existingPre || !existingPre.active) {
      throw new AppError("UNAUTHORIZED", 401);
    }

    if (this.activeScryptOps >= MAX_CONCURRENT_SCRYPT) {
      throw new AppError("RATE_LIMITED", 429);
    }

    this.incrementInFlight(this.inFlightPasswordByUser, actor.id);
    this.activeScryptOps += 1;
    let passwordHash: string;
    try {
      const valid = await verifyPassword(
        input.currentPassword,
        existingPre.passwordHash,
      );
      if (!valid) {
        this.recordFailedAttempt(this.failedPasswordAttemptsByUser, actor.id, true);
        throw new AppError("CURRENT_PASSWORD_INVALID", 400);
      }
      passwordHash = await hashPassword(input.newPassword);
    } finally {
      this.activeScryptOps = Math.max(0, this.activeScryptOps - 1);
      this.decrementInFlight(this.inFlightPasswordByUser, actor.id);
    }

    const token = generateSessionToken();
    const newTokenHash = hashSessionToken(token);
    const maxAgeSec = Math.round(this.config.sessionTtlHours * 3600);
    const expiresAtMs = Date.now() + maxAgeSec * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const updated = withImmediateTransaction(this.db, () => {
      const nowIso = new Date().toISOString();
      const activeSession = this.sessionsRepo.findValidSession(
        currentTokenHash,
        nowIso,
      );
      if (!activeSession || activeSession.user.id !== actor.id) {
        throw new AppError("UNAUTHORIZED", 401);
      }

      const fresh = this.usersRepo.findById(actor.id);
      if (
        !fresh ||
        !fresh.active ||
        fresh.passwordHash !== existingPre.passwordHash
      ) {
        throw new AppError("UNAUTHORIZED", 401);
      }

      const next = this.usersRepo.update(fresh.id, { passwordHash });
      if (!next) {
        throw new AppError("USER_NOT_FOUND", 404);
      }

      this.sessionsRepo.deleteAllForUser(fresh.id);
      this.sessionsRepo.create(newTokenHash, fresh.id, expiresAt);
      this.auditRepo.record({
        userId: fresh.id,
        action: "auth.password_changed",
      });

      return next;
    });

    this.failedPasswordAttemptsByUser.delete(actor.id);
    // Immediately revoke all other devices/sessions with 4401
    this.onSessionsRevoked?.({
      userId: updated.id,
      excludeTokenHash: currentTokenHash,
      closeCode: 4401,
      closeReason: "Session revoked",
    });

    // Force sockets bound to the old token to reconnect with the newly issued cookie (4402):
    // legitimate caller tabs reconnect with the new Set-Cookie, hijacked sockets fail with 401.
    const notifyRotatedSockets = () => {
      this.onSessionsRevoked?.({
        tokenHash: currentTokenHash,
        closeCode: 4402,
        closeReason: "Session rotated",
      });
    };

    return { user: updated, token, maxAgeSec, notifyRotatedSockets };
  }

  uploadMyAvatar(
    actor: SessionUser,
    bytes: Uint8Array,
    sessionTokenHash?: string,
  ): SessionUser {
    const validated = validateAvatarImage(bytes);
    const updatedAt = new Date().toISOString();

    return withImmediateTransaction(this.db, () => {
      this.assertActiveSession(actor.id, sessionTokenHash, updatedAt);
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }

      this.usersRepo.setAvatar(
        freshActor.id,
        validated.mimeType,
        bytes,
        updatedAt,
      );
      this.auditRepo.record({
        userId: freshActor.id,
        action: "user.avatar_updated",
        details: {
          mimeType: validated.mimeType,
          width: validated.width,
          height: validated.height,
          bytes: bytes.byteLength,
        },
      });

      const refreshed = this.usersRepo.findById(freshActor.id);
      if (!refreshed) {
        throw new AppError("USER_NOT_FOUND", 404);
      }
      return toPublicUser(refreshed);
    });
  }

  deleteMyAvatar(actor: SessionUser): SessionUser {
    return withImmediateTransaction(this.db, () => {
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }

      const removed = this.usersRepo.deleteAvatar(freshActor.id);
      if (removed) {
        this.auditRepo.record({
          userId: freshActor.id,
          action: "user.avatar_removed",
        });
      }

      const refreshed = this.usersRepo.findById(freshActor.id);
      if (!refreshed) {
        throw new AppError("USER_NOT_FOUND", 404);
      }
      return toPublicUser(refreshed);
    });
  }

  getUserAvatar(actor: SessionUser, targetUserId: string): StoredUserAvatar {
    if (actor.id !== targetUserId && !isAdminRole(actor.role)) {
      throw new AppError("FORBIDDEN", 403);
    }
    const avatar = this.usersRepo.getAvatar(targetUserId);
    if (!avatar) {
      throw new AppError("AVATAR_NOT_FOUND", 404);
    }
    return avatar;
  }

  async createUser(
    actor: SessionUser,
    input: CreateUserInput,
    sessionTokenHash?: string,
  ): Promise<SessionUser> {
    if (!isAdminRole(actor.role)) {
      throw new AppError("FORBIDDEN", 403);
    }
    if (input.role !== "member" && !isMasterAdminRole(actor.role)) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Only a master admin can create admin accounts",
      });
    }

    const existing = this.usersRepo.findByUsername(input.username);
    if (existing) {
      throw new AppError("USER_EXISTS", 409, { username: input.username });
    }

    const passwordHash = await this.hashPasswordBounded(input.password);
    return withImmediateTransaction(this.db, () => {
      this.assertActiveSession(actor.id, sessionTokenHash);
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }
      if (!isAdminRole(freshActor.role)) {
        throw new AppError("FORBIDDEN", 403);
      }
      if (input.role !== "member" && !isMasterAdminRole(freshActor.role)) {
        throw new AppError("FORBIDDEN", 403, {
          reason: "Only a master admin can create admin accounts",
        });
      }
      if (this.usersRepo.findByUsername(input.username)) {
        throw new AppError("USER_EXISTS", 409, { username: input.username });
      }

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
        userId: freshActor.id,
        action: "user.created",
        details: { targetUserId: created.id, role: created.role },
      });

      return created;
    });
  }

  async updateUser(
    actor: SessionUser,
    targetUserId: string,
    input: UpdateUserInput,
    sessionTokenHash?: string,
  ): Promise<SessionUser> {
    if (!isAdminRole(actor.role)) {
      throw new AppError("FORBIDDEN", 403);
    }

    const existingPre = this.usersRepo.findById(targetUserId);
    if (!existingPre) {
      throw new AppError("USER_NOT_FOUND", 404);
    }

    assertUserUpdateAuthorized(actor, existingPre, input);

    const passwordHash = input.password
      ? await this.hashPasswordBounded(input.password)
      : undefined;

    const { updated, shouldRevoke } = withImmediateTransaction(this.db, () => {
      this.assertActiveSession(actor.id, sessionTokenHash);
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }
      if (!isAdminRole(freshActor.role)) {
        throw new AppError("FORBIDDEN", 403);
      }

      const existing = this.usersRepo.findById(targetUserId);
      if (!existing) {
        throw new AppError("USER_NOT_FOUND", 404);
      }

      assertUserUpdateAuthorized(freshActor, existing, input);

      const removingMasterPrivilege =
        existing.role === "master_admin" &&
        existing.active &&
        (input.active === false ||
          (input.role !== undefined && input.role !== "master_admin"));
      if (
        removingMasterPrivilege &&
        this.usersRepo.countActiveMasterAdmins() <= 1
      ) {
        throw new AppError("FORBIDDEN", 403, {
          reason: "Cannot demote or deactivate the last active master admin account",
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
        (input.role !== undefined && roleRank(input.role) < roleRank(existing.role));
      if (revoke) {
        this.sessionsRepo.deleteAllForUser(targetUserId);
      }

      this.auditRepo.record({
        userId: freshActor.id,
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

  private assertActiveSession(
    actorId: string,
    sessionTokenHash: string | undefined,
    nowIso = new Date().toISOString(),
  ): void {
    if (sessionTokenHash === undefined) {
      return;
    }
    if (!sessionTokenHash) {
      throw new AppError("UNAUTHORIZED", 401);
    }
    const activeSession = this.sessionsRepo.findValidSession(
      sessionTokenHash,
      nowIso,
    );
    if (!activeSession || activeSession.user.id !== actorId) {
      throw new AppError("UNAUTHORIZED", 401);
    }
  }

  deleteUser(actor: SessionUser, targetUserId: string): void {
    if (!isMasterAdminRole(actor.role)) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Only a master admin can delete user accounts",
      });
    }
    if (actor.id === targetUserId) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Cannot delete your own account",
      });
    }

    withImmediateTransaction(this.db, () => {
      const freshActor = this.usersRepo.findById(actor.id);
      if (!freshActor || !freshActor.active) {
        throw new AppError("UNAUTHORIZED", 401);
      }
      if (!isMasterAdminRole(freshActor.role)) {
        throw new AppError("FORBIDDEN", 403, {
          reason: "Only a master admin can delete user accounts",
        });
      }

      const existing = this.usersRepo.findById(targetUserId);
      if (!existing) {
        throw new AppError("USER_NOT_FOUND", 404);
      }
      if (
        existing.role === "master_admin" &&
        existing.active &&
        this.usersRepo.countActiveMasterAdmins() <= 1
      ) {
        throw new AppError("FORBIDDEN", 403, {
          reason: "Cannot delete the last active master admin account",
        });
      }

      this.sessionsRepo.deleteAllForUser(targetUserId);
      this.usersRepo.delete(targetUserId);
      this.auditRepo.record({
        userId: freshActor.id,
        action: "user.deleted",
        details: {
          targetUserId,
          username: existing.username,
          role: existing.role,
        },
      });
    });

    this.onSessionsRevoked?.({ userId: targetUserId });
  }

  private assertNotRateLimited(
    tracker: Map<string, number[]>,
    key: string,
    inFlightMap: Map<string, number>,
  ): void {
    const now = Date.now();
    const maxAttempts = Math.max(this.config.loginRateLimitMax * 2, 10);
    const inFlight = inFlightMap.get(key) ?? 0;
    const list = tracker.get(key);
    let recentCount = 0;
    if (list) {
      const recent = list.filter((ts) => now - ts < LOGIN_WINDOW_MS);
      if (recent.length === 0) {
        tracker.delete(key);
      } else {
        tracker.delete(key);
        tracker.set(key, recent);
        recentCount = recent.length;
      }
    }
    if (recentCount + inFlight >= maxAttempts) {
      throw new AppError("RATE_LIMITED", 429);
    }
  }

  private recordFailedAttempt(
    tracker: Map<string, number[]>,
    key: string,
    isKnownAccount: boolean,
  ): void {
    const now = Date.now();
    if (!tracker.has(key) && tracker.size >= MAX_TRACKED_USERNAMES) {
      // Prune expired buckets first so active lockouts are not evicted by noise
      for (const [entryKey, timestamps] of tracker.entries()) {
        const active = timestamps.filter((ts) => now - ts < LOGIN_WINDOW_MS);
        if (active.length === 0) {
          tracker.delete(entryKey);
        }
      }
      if (tracker.size >= MAX_TRACKED_USERNAMES && !isKnownAccount) {
        const oldestKey = tracker.keys().next().value;
        if (oldestKey !== undefined) {
          tracker.delete(oldestKey);
        }
      }
    }
    const existing = tracker.get(key) ?? [];
    const recent = existing.filter((ts) => now - ts < LOGIN_WINDOW_MS);
    recent.push(now);
    tracker.delete(key);
    tracker.set(key, recent);
  }

  private incrementInFlight(map: Map<string, number>, key: string): void {
    map.set(key, (map.get(key) ?? 0) + 1);
  }

  private decrementInFlight(map: Map<string, number>, key: string): void {
    const next = (map.get(key) ?? 1) - 1;
    if (next <= 0) {
      map.delete(key);
    } else {
      map.set(key, next);
    }
  }

  private async hashPasswordBounded(password: string): Promise<string> {
    if (this.activeScryptOps >= MAX_CONCURRENT_SCRYPT) {
      throw new AppError("RATE_LIMITED", 429);
    }
    this.activeScryptOps += 1;
    try {
      return await hashPassword(password);
    } finally {
      this.activeScryptOps = Math.max(0, this.activeScryptOps - 1);
    }
  }
}

function roleRank(role: UserRole): number {
  if (role === "master_admin") return 2;
  if (role === "admin") return 1;
  return 0;
}

function assertUserUpdateAuthorized(
  actor: SessionUser,
  target: SessionUser,
  input: UpdateUserInput,
): void {
  if (
    actor.id === target.id &&
    (input.active === false ||
      (input.role !== undefined && input.role !== target.role))
  ) {
    throw new AppError("FORBIDDEN", 403, {
      reason: "Cannot deactivate or change your own role",
    });
  }

  if (!isMasterAdminRole(actor.role)) {
    if (target.role !== "member") {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Only a master admin can manage admin accounts",
      });
    }
    if (input.role !== undefined && input.role !== "member") {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Only a master admin can promote accounts to admin",
      });
    }
    if (input.active !== undefined) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Only a master admin can change account activation status",
      });
    }
  }
}
