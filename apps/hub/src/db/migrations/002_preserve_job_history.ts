import type { SqlMigration } from "./001_init.js";

/**
 * Preserves historical print jobs when a printer is deleted (removes ON DELETE CASCADE
 * on jobs.printer_id, adds printer_name snapshot column, and adds has_thumbnail flag so
 * large base64 thumbnails are stored on disk rather than duplicated inside metadata_json).
 */
export const MIGRATION_002_PRESERVE_JOB_HISTORY: SqlMigration = {
  version: 2,
  name: "002_preserve_job_history",
  sql: `
    CREATE TABLE jobs_v2 (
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
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    INSERT INTO jobs_v2 (
      id, printer_id, printer_name, user_id, user_display_name, filename, sha256,
      file_path, state, metadata_json, has_thumbnail, started_at, finished_at, error_code, created_at
    )
    SELECT
      j.id, j.printer_id, p.name, j.user_id, j.user_display_name, j.filename, j.sha256,
      j.file_path, j.state, j.metadata_json, 0, j.started_at, j.finished_at, j.error_code, j.created_at
    FROM jobs j
    LEFT JOIN printers p ON p.id = j.printer_id;

    DROP TABLE jobs;
    ALTER TABLE jobs_v2 RENAME TO jobs;

    CREATE INDEX IF NOT EXISTS idx_jobs_printer_created ON jobs(printer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_printer_sha ON jobs(printer_id, sha256, created_at DESC);
  `,
};
