import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATION_001_INIT, type SqlMigration } from "./migrations/001_init.js";
import { MIGRATION_002_PRESERVE_JOB_HISTORY } from "./migrations/002_preserve_job_history.js";

const MIGRATIONS: readonly SqlMigration[] = [
  MIGRATION_001_INIT,
  MIGRATION_002_PRESERVE_JOB_HISTORY,
];

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");

  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = FULL;");
    db.exec("PRAGMA busy_timeout = 5000;");
  }

  runMigrations(db);
  return db;
}

export function withImmediateTransaction<T>(
  db: DatabaseSync,
  fn: () => T,
): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // SQLite may have already rolled back automatically on constraint/IO error.
    }
    throw err;
  }
}

function runMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare("SELECT version FROM schema_migrations")
    .all() as Array<{ version: number }>;
  const appliedVersions = new Set(appliedRows.map((row) => row.version));

  const insertStmt = db.prepare(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
  );

  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) {
      continue;
    }
    withImmediateTransaction(db, () => {
      db.exec(migration.sql);
      insertStmt.run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
    });
  }
}
