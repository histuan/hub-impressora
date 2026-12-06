export interface SqlMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly disableForeignKeys?: boolean;
}

export const MIGRATION_001_INIT: SqlMigration = {
  version: 1,
  name: "001_init",
  sql: `
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS printers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      model TEXT NOT NULL,
      adapter_type TEXT NOT NULL CHECK (adapter_type IN ('mock', 'moonraker', 'marlin-serial')),
      connection_config_json TEXT NOT NULL,
      bed_x REAL NOT NULL,
      bed_y REAL NOT NULL,
      bed_z REAL NOT NULL,
      max_nozzle_temp INTEGER NOT NULL,
      max_bed_temp INTEGER NOT NULL,
      camera_url TEXT,
      bed_state TEXT NOT NULL CHECK (bed_state IN ('unknown', 'occupied', 'clear_confirmed', 'printing')),
      bed_confirmed_by TEXT,
      bed_confirmed_at TEXT,
      maintenance_mode INTEGER NOT NULL DEFAULT 0 CHECK (maintenance_mode IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      printer_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_display_name TEXT NOT NULL,
      filename TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      file_path TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'starting', 'printing', 'paused', 'completed', 'canceled', 'failed')),
      metadata_json TEXT,
      started_at TEXT,
      finished_at TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (printer_id) REFERENCES printers(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_printer_created ON jobs(printer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_printer_sha ON jobs(printer_id, sha256, created_at DESC);

    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      printer_id TEXT,
      action TEXT NOT NULL,
      details_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_printer_created ON audit_log(printer_id, created_at DESC);
  `,
};
