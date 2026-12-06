import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SessionUser, UserRole } from "@lapin/shared";
import type { AllowedAvatarMime } from "../core/avatar-image.js";

export interface StoredUser extends SessionUser {
  passwordHash: string;
}

export interface StoredUserAvatar {
  userId: string;
  mimeType: AllowedAvatarMime;
  data: Uint8Array;
  updatedAt: string;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  active: number;
  created_at: string;
  avatar_updated_at: string | null;
}

interface AvatarRow {
  user_id: string;
  mime_type: AllowedAvatarMime;
  data: Uint8Array;
  updated_at: string;
}

const USER_SELECT_SQL = `
  SELECT u.id, u.username, u.display_name, u.password_hash, u.role, u.active, u.created_at,
         a.updated_at AS avatar_updated_at
  FROM users u
  LEFT JOIN user_avatars a ON a.user_id = u.id
`;

export class UsersRepository {
  constructor(private readonly db: DatabaseSync) {}

  count(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM users")
      .get() as { count: number };
    return row.count;
  }

  countActiveAdmins(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM users WHERE role IN ('admin', 'master_admin') AND active = 1",
      )
      .get() as { count: number };
    return row.count;
  }

  countActiveMasterAdmins(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM users WHERE role = 'master_admin' AND active = 1",
      )
      .get() as { count: number };
    return row.count;
  }

  findById(id: string): StoredUser | null {
    const row = this.db
      .prepare(`${USER_SELECT_SQL} WHERE u.id = ?`)
      .get(id) as UserRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  findByUsername(username: string): StoredUser | null {
    const row = this.db
      .prepare(`${USER_SELECT_SQL} WHERE u.username = ? COLLATE NOCASE`)
      .get(username) as UserRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  listAll(): SessionUser[] {
    const rows = this.db
      .prepare(`${USER_SELECT_SQL} ORDER BY u.created_at ASC`)
      .all() as unknown as UserRow[];
    return rows.map((row) => toPublicUser(mapUserRow(row)));
  }

  create(input: {
    username: string;
    displayName: string;
    passwordHash: string;
    role: UserRole;
  }): SessionUser {
    const id = randomUUID();
    const createdAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        id,
        input.username.trim(),
        input.displayName.trim(),
        input.passwordHash,
        input.role,
        createdAt,
      );

    return {
      id,
      username: input.username.trim(),
      displayName: input.displayName.trim(),
      role: input.role,
      active: true,
      createdAt,
      avatarUpdatedAt: null,
    };
  }

  update(
    id: string,
    patch: {
      displayName?: string | undefined;
      passwordHash?: string | undefined;
      role?: UserRole | undefined;
      active?: boolean | undefined;
    },
  ): SessionUser | null {
    const existing = this.findById(id);
    if (!existing) {
      return null;
    }

    const displayName = patch.displayName?.trim() ?? existing.displayName;
    const passwordHash = patch.passwordHash ?? existing.passwordHash;
    const role = patch.role ?? existing.role;
    const active = patch.active ?? existing.active;

    this.db
      .prepare(
        `UPDATE users
         SET display_name = ?, password_hash = ?, role = ?, active = ?
         WHERE id = ?`,
      )
      .run(displayName, passwordHash, role, active ? 1 : 0, id);

    return {
      id: existing.id,
      username: existing.username,
      displayName,
      role,
      active,
      createdAt: existing.createdAt,
      avatarUpdatedAt: existing.avatarUpdatedAt,
    };
  }

  setAvatar(
    userId: string,
    mimeType: AllowedAvatarMime,
    data: Uint8Array,
    updatedAt: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO user_avatars (user_id, mime_type, data, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           mime_type = excluded.mime_type,
           data = excluded.data,
           updated_at = excluded.updated_at`,
      )
      .run(userId, mimeType, data, updatedAt);
  }

  getAvatar(userId: string): StoredUserAvatar | null {
    const row = this.db
      .prepare(
        "SELECT user_id, mime_type, data, updated_at FROM user_avatars WHERE user_id = ?",
      )
      .get(userId) as AvatarRow | undefined;
    if (!row) return null;
    return {
      userId: row.user_id,
      mimeType: row.mime_type,
      data: row.data,
      updatedAt: row.updated_at,
    };
  }

  deleteAvatar(userId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM user_avatars WHERE user_id = ?")
      .run(userId);
    return Number(res.changes) > 0;
  }

  delete(id: string): boolean {
    const res = this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }
}

export function toPublicUser(user: StoredUser): SessionUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    active: user.active,
    createdAt: user.createdAt,
    avatarUpdatedAt: user.avatarUpdatedAt,
  };
}

function mapUserRow(row: UserRow): StoredUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    passwordHash: row.password_hash,
    role: row.role,
    active: row.active === 1,
    createdAt: row.created_at,
    avatarUpdatedAt: row.avatar_updated_at ?? null,
  };
}
