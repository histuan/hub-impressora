import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATION_001_INIT, type SqlMigration } from "./migrations/001_init.js";
import { MIGRATION_002_PRESERVE_JOB_HISTORY } from "./migrations/002_preserve_job_history.js";
import { MIGRATION_003_MASTER_ADMIN_AND_USER_DELETE } from "./migrations/003_master_admin_and_user_delete.js";
import { MIGRATION_004_USER_AVATARS } from "./migrations/004_user_avatars.js";
import { MIGRATION_005_PRINT_QUEUE } from "./migrations/005_print_queue.js";

const MIGRATIONS: readonly SqlMigration[] = [
  MIGRATION_001_INIT,
  MIGRATION_002_PRESERVE_JOB_HISTORY,
  MIGRATION_003_MASTER_ADMIN_AND_USER_DELETE,
  MIGRATION_004_USER_AVATARS,
  MIGRATION_005_PRINT_QUEUE,
];

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON;");

    if (dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = FULL;");
      db.exec("PRAGMA busy_timeout = 5000;");
    }

    runMigrations(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore secondary close error while propagating startup/migration failure.
    }
    throw err;
  }
}

export function isSqliteUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { errcode?: unknown; message?: unknown };
  if (record.errcode === 2067) return true;
  return (
    typeof record.message === "string" &&
    /UNIQUE constraint failed/i.test(record.message)
  );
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
    if (migration.disableForeignKeys) {
      db.exec("PRAGMA foreign_keys = OFF;");
    }
    try {
      withImmediateTransaction(db, () => {
        db.exec(migration.sql);
        if (migration.disableForeignKeys) {
          const violations = db.prepare("PRAGMA foreign_key_check;").all();
          if (violations.length > 0) {
            throw new Error(
              `Foreign key check failed after migration ${migration.name}`,
            );
          }
        }
        insertStmt.run(
          migration.version,
          migration.name,
          new Date().toISOString(),
        );
      });
    } finally {
      if (migration.disableForeignKeys) {
        db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }
}
