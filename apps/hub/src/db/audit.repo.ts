import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface AuditEntry {
  id: string;
  userId: string | null;
  printerId: string | null;
  action: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

interface AuditRow {
  id: string;
  user_id: string | null;
  printer_id: string | null;
  action: string;
  details_json: string | null;
  created_at: string;
}

export class AuditRepository {
  constructor(private readonly db: DatabaseSync) {}

  record(input: {
    userId?: string | null | undefined;
    printerId?: string | null | undefined;
    action: string;
    details?: Record<string, unknown> | undefined;
  }): AuditEntry {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const userId = input.userId ?? null;
    const printerId = input.printerId ?? null;
    const details = input.details ?? null;

    this.db
      .prepare(
        `INSERT INTO audit_log (id, user_id, printer_id, action, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        userId,
        printerId,
        input.action,
        details ? JSON.stringify(details) : null,
        createdAt,
      );

    return { id, userId, printerId, action: input.action, details, createdAt };
  }

  listRecent(limit = 50, printerId?: string): AuditEntry[] {
    const rows = (
      printerId
        ? this.db
            .prepare(
              "SELECT * FROM audit_log WHERE printer_id = ? ORDER BY created_at DESC LIMIT ?",
            )
            .all(printerId, limit)
        : this.db
            .prepare("SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?")
            .all(limit)
    ) as unknown as AuditRow[];

    return rows.map((row) => ({
      id: row.id,
      userId: row.user_id,
      printerId: row.printer_id,
      action: row.action,
      details: row.details_json
        ? (JSON.parse(row.details_json) as Record<string, unknown>)
        : null,
      createdAt: row.created_at,
    }));
  }
}
