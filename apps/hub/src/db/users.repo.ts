import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SessionUser, UserRole } from "@lapam/shared";

export interface StoredUser extends SessionUser {
  passwordHash: string;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  active: number;
  created_at: string;
}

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
        "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND active = 1",
      )
      .get() as { count: number };
    return row.count;
  }

  findById(id: string): StoredUser | null {
    const row = this.db
      .prepare("SELECT * FROM users WHERE id = ?")
      .get(id) as UserRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  findByUsername(username: string): StoredUser | null {
    const row = this.db
      .prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE")
      .get(username) as UserRow | undefined;
    return row ? mapUserRow(row) : null;
  }

  listAll(): SessionUser[] {
    const rows = this.db
      .prepare("SELECT * FROM users ORDER BY created_at ASC")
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
    };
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
  };
}
