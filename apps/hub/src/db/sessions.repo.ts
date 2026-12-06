import type { DatabaseSync } from "node:sqlite";
import type { SessionUser, UserRole } from "@lapin/shared";

interface SessionWithUserRow {
  token_hash: string;
  expires_at: string;
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  active: number;
  created_at: string;
  avatar_updated_at: string | null;
}

export class SessionsRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(tokenHash: string, userId: string, expiresAt: string): void {
    this.db
      .prepare(
        `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(tokenHash, userId, expiresAt, new Date().toISOString());
  }

  findValidSession(
    tokenHash: string,
    nowIso: string,
  ): { user: SessionUser; expiresAt: string } | null {
    const row = this.db
      .prepare(
        `SELECT s.token_hash, s.expires_at,
                u.id, u.username, u.display_name, u.role, u.active, u.created_at,
                a.updated_at AS avatar_updated_at
         FROM sessions s
         INNER JOIN users u ON u.id = s.user_id
         LEFT JOIN user_avatars a ON a.user_id = u.id
         WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`,
      )
      .get(tokenHash, nowIso) as SessionWithUserRow | undefined;

    if (!row) {
      return null;
    }

    return {
      expiresAt: row.expires_at,
      user: {
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        role: row.role,
        active: row.active === 1,
        createdAt: row.created_at,
        avatarUpdatedAt: row.avatar_updated_at ?? null,
      },
    };
  }

  findValidUser(tokenHash: string, nowIso: string): SessionUser | null {
    return this.findValidSession(tokenHash, nowIso)?.user ?? null;
  }

  deleteByTokenHash(tokenHash: string): void {
    this.db
      .prepare("DELETE FROM sessions WHERE token_hash = ?")
      .run(tokenHash);
  }

  deleteAllForUser(userId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
  }

  deleteExpired(nowIso: string): void {
    this.db
      .prepare("DELETE FROM sessions WHERE expires_at <= ?")
      .run(nowIso);
  }
}
