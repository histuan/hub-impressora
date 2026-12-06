import type { SqlMigration } from "./001_init.js";

/**
 * Adds the `master_admin` role tier (unlimited master admins; only master admins can add/remove
 * admins and remove members or printers), promotes the earliest existing active admin when
 * upgrading an existing database with no master admin yet, and removes the rigid
 * `FOREIGN KEY (user_id)` on `jobs` so historical print jobs remain intact when a user is removed.
 */
export const MIGRATION_003_MASTER_ADMIN_AND_USER_DELETE: SqlMigration = {
  version: 3,
  name: "003_master_admin_and_user_delete",
  disableForeignKeys: true,
  sql: `
    CREATE TABLE users_v3 (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('master_admin', 'admin', 'member')),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL
    );

    INSERT INTO users_v3 (id, username, display_name, password_hash, role, active, created_at)
    SELECT id, username, display_name, password_hash, role, active, created_at
    FROM users;

    DROP TABLE users;
    ALTER TABLE users_v3 RENAME TO users;

    UPDATE users
    SET role = 'master_admin'
    WHERE id = (
      SELECT id FROM users
      WHERE role = 'admin' AND active = 1
      ORDER BY created_at ASC, rowid ASC
      LIMIT 1
    )
    AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'master_admin');

    CREATE TABLE jobs_v3 (
      id TEXT PRIMARY KEY,
      printer_id TEXT NOT NULL,
      printer_name TEXT,
      user_id TEXT NOT NULL,
      user_display_name TEXT NOT NULL,
      filename TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      file_path TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'starting', 'printing', 'paused', 'completed', 'canceled', 'failed')),
      metadata_json TEXT,
      has_thumbnail INTEGER NOT NULL DEFAULT 0 CHECK (has_thumbnail IN (0, 1)),
      started_at TEXT,
      finished_at TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL
    );

    INSERT INTO jobs_v3 (
      id, printer_id, printer_name, user_id, user_display_name, filename, sha256,
      file_path, state, metadata_json, has_thumbnail, started_at, finished_at, error_code, created_at
    )
    SELECT
      id, printer_id, printer_name, user_id, user_display_name, filename, sha256,
      file_path, state, metadata_json, has_thumbnail, started_at, finished_at, error_code, created_at
    FROM jobs;

    DROP TABLE jobs;
    ALTER TABLE jobs_v3 RENAME TO jobs;

    CREATE INDEX IF NOT EXISTS idx_jobs_printer_created ON jobs(printer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_printer_sha ON jobs(printer_id, sha256, created_at DESC);
  `,
};
