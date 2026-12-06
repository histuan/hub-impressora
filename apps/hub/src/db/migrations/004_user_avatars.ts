import type { SqlMigration } from "./001_init.js";

/**
 * Adds isolated `user_avatars` storage (cascade-deleted when a user is removed)
 * so profile pictures stay out of routine `users` queries and never leave orphan files.
 */
export const MIGRATION_004_USER_AVATARS: SqlMigration = {
  version: 4,
  name: "004_user_avatars",
  sql: `
    CREATE TABLE IF NOT EXISTS user_avatars (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
      data BLOB NOT NULL,
      updated_at TEXT NOT NULL
    );
  `,
};
