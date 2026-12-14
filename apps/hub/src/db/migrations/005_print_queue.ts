import type { SqlMigration } from "./001_init.js";

/**
 * Adds per-printer `queue_paused` flag and the dedicated `print_queue` table
 * with explicit `target_scope` (`model` | `printer`) so deleting a printer
 * never silently promotes a printer-locked item (e.g. `GCODE_MODEL_UNKNOWN`)
 * into a free model pool.
 */
export const MIGRATION_005_PRINT_QUEUE: SqlMigration = {
  version: 5,
  name: "005_print_queue",
  sql: `
    ALTER TABLE printers
      ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0 CHECK (queue_paused IN (0, 1));

    CREATE TABLE IF NOT EXISTS print_queue (
      id TEXT PRIMARY KEY,
      batch_id TEXT,
      copy_index INTEGER NOT NULL DEFAULT 1,
      copy_total INTEGER NOT NULL DEFAULT 1,
      target_scope TEXT NOT NULL CHECK (target_scope IN ('model', 'printer')),
      target_model TEXT NOT NULL,
      target_model_label TEXT NOT NULL,
      target_printer_id TEXT,
      model_unknown INTEGER NOT NULL DEFAULT 0 CHECK (model_unknown IN (0, 1)),
      user_id TEXT,
      user_display_name TEXT NOT NULL,
      filename TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      file_path TEXT NOT NULL,
      metadata_json TEXT,
      has_thumbnail INTEGER NOT NULL DEFAULT 0 CHECK (has_thumbnail IN (0, 1)),
      confirm_warnings INTEGER NOT NULL DEFAULT 0 CHECK (confirm_warnings IN (0, 1)),
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent')),
      sort_order INTEGER NOT NULL,
      skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1)),
      skip_reason TEXT,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
        'queued',
        'dispatching',
        'dispatched',
        'canceled',
        'removed',
        'expired'
      )),
      source_job_id TEXT,
      dispatched_printer_id TEXT,
      dispatched_job_id TEXT,
      resolved_by TEXT,
      resolved_reason TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (target_printer_id) REFERENCES printers(id) ON DELETE SET NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
      FOREIGN KEY (source_job_id) REFERENCES jobs(id) ON DELETE SET NULL,
      FOREIGN KEY (dispatched_printer_id) REFERENCES printers(id) ON DELETE SET NULL,
      FOREIGN KEY (dispatched_job_id) REFERENCES jobs(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_print_queue_active_order
      ON print_queue(status, skipped ASC, sort_order ASC, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_print_queue_model_active
      ON print_queue(target_model, status, skipped ASC, sort_order ASC);
    CREATE INDEX IF NOT EXISTS idx_print_queue_sha256
      ON print_queue(sha256, status);
    CREATE INDEX IF NOT EXISTS idx_print_queue_expires
      ON print_queue(status, expires_at);
  `,
};
