import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  ErrorCode,
  GcodeMetadata,
  JobState,
  PrintJob,
} from "@lapin/shared";

interface JobRow {
  id: string;
  printer_id: string;
  printer_name: string | null;
  user_id: string;
  user_display_name: string;
  filename: string;
  sha256: string;
  file_path: string;
  state: JobState;
  metadata_json: string | null;
  has_thumbnail: number;
  started_at: string | null;
  finished_at: string | null;
  error_code: ErrorCode | null;
  created_at: string;
}

export interface StoredJob extends PrintJob {
  filePath: string;
}

export class JobsRepository {
  constructor(private readonly db: DatabaseSync) {}

  create(input: {
    printerId: string;
    printerName?: string | null | undefined;
    userId: string;
    userDisplayName: string;
    filename: string;
    sha256: string;
    filePath: string;
    state: JobState;
    metadata: GcodeMetadata | null;
    hasThumbnail?: boolean | undefined;
  }): StoredJob {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const startedAt = input.state === "printing" ? createdAt : null;
    const printerName = input.printerName ?? null;
    const hasThumbnail = Boolean(input.hasThumbnail);
    const compactMetadata: GcodeMetadata | null = input.metadata
      ? { ...input.metadata, thumbnail: null }
      : null;

    this.db
      .prepare(
        `INSERT INTO jobs (
          id, printer_id, printer_name, user_id, user_display_name, filename, sha256,
          file_path, state, metadata_json, has_thumbnail, started_at, finished_at, error_code, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        id,
        input.printerId,
        printerName,
        input.userId,
        input.userDisplayName,
        input.filename,
        input.sha256,
        input.filePath,
        input.state,
        compactMetadata ? JSON.stringify(compactMetadata) : null,
        hasThumbnail ? 1 : 0,
        startedAt,
        createdAt,
      );

    return {
      id,
      printerId: input.printerId,
      printerName,
      userId: input.userId,
      userDisplayName: input.userDisplayName,
      filename: input.filename,
      sha256: input.sha256,
      filePath: input.filePath,
      state: input.state,
      metadata: compactMetadata,
      hasThumbnail,
      startedAt,
      finishedAt: null,
      errorCode: null,
      createdAt,
    };
  }

  findById(id: string): StoredJob | null {
    const row = this.db
      .prepare("SELECT * FROM jobs WHERE id = ?")
      .get(id) as JobRow | undefined;
    return row ? mapJobRow(row) : null;
  }

  findActiveForPrinter(printerId: string): StoredJob | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE printer_id = ? AND state IN ('starting', 'printing', 'paused')
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(printerId) as JobRow | undefined;
    return row ? mapJobRow(row) : null;
  }

  listActiveJobs(): StoredJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE state IN ('starting', 'printing', 'paused')
         ORDER BY created_at ASC`,
      )
      .all() as unknown as JobRow[];
    return rows.map(mapJobRow);
  }

  findRecentBySha256(
    printerId: string,
    sha256: string,
    sinceIso: string,
  ): StoredJob | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE printer_id = ? AND sha256 = ? AND created_at >= ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(printerId, sha256, sinceIso) as JobRow | undefined;
    return row ? mapJobRow(row) : null;
  }

  countBySha256(sha256: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM jobs WHERE sha256 = ?")
      .get(sha256) as { count: number };
    return row.count;
  }

  listRecent(limit = 50, printerId?: string): PrintJob[] {
    const rows = (
      printerId
        ? this.db
            .prepare(
              "SELECT * FROM jobs WHERE printer_id = ? ORDER BY created_at DESC LIMIT ?",
            )
            .all(printerId, limit)
        : this.db
            .prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?")
            .all(limit)
    ) as unknown as JobRow[];

    return rows.map((row) => toPublicJob(mapJobRow(row)));
  }

  updateState(
    id: string,
    state: JobState,
    opts?: {
      startedAt?: string | undefined;
      finishedAt?: string | undefined;
      errorCode?: ErrorCode | null | undefined;
    },
  ): StoredJob | null {
    const existing = this.findById(id);
    if (!existing) {
      return null;
    }

    const startedAt = opts?.startedAt ?? existing.startedAt;
    const finishedAt = opts?.finishedAt ?? existing.finishedAt;
    const errorCode =
      opts?.errorCode !== undefined ? opts.errorCode : existing.errorCode;

    this.db
      .prepare(
        `UPDATE jobs
         SET state = ?, started_at = ?, finished_at = ?, error_code = ?
         WHERE id = ?`,
      )
      .run(state, startedAt, finishedAt, errorCode, id);

    return {
      ...existing,
      state,
      startedAt,
      finishedAt,
      errorCode,
    };
  }

  updateStateIfCurrent(
    id: string,
    expectedState: JobState,
    nextState: JobState,
    opts?: {
      startedAt?: string | undefined;
      finishedAt?: string | undefined;
      errorCode?: ErrorCode | null | undefined;
    },
  ): StoredJob | null {
    const existing = this.findById(id);
    if (!existing || existing.state !== expectedState) {
      return null;
    }

    const startedAt = opts?.startedAt ?? existing.startedAt;
    const finishedAt = opts?.finishedAt ?? existing.finishedAt;
    const errorCode =
      opts?.errorCode !== undefined ? opts.errorCode : existing.errorCode;

    const result = this.db
      .prepare(
        `UPDATE jobs
         SET state = ?, started_at = ?, finished_at = ?, error_code = ?
         WHERE id = ? AND state = ?`,
      )
      .run(nextState, startedAt, finishedAt, errorCode, id, expectedState);

    if (Number(result.changes) === 0) {
      return null;
    }

    return {
      ...existing,
      state: nextState,
      startedAt,
      finishedAt,
      errorCode,
    };
  }
}

export function toPublicJob(job: StoredJob): PrintJob {
  const compactMetadata = job.metadata
    ? { ...job.metadata, thumbnail: null }
    : null;
  return {
    id: job.id,
    printerId: job.printerId,
    ...(job.printerName !== undefined ? { printerName: job.printerName } : {}),
    userId: job.userId,
    userDisplayName: job.userDisplayName,
    filename: job.filename,
    sha256: job.sha256,
    state: job.state,
    metadata: compactMetadata,
    hasThumbnail: Boolean(job.hasThumbnail),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    errorCode: job.errorCode,
    createdAt: job.createdAt,
  };
}

function mapJobRow(row: JobRow): StoredJob {
  const parsedMetadata = row.metadata_json
    ? (JSON.parse(row.metadata_json) as GcodeMetadata)
    : null;
  return {
    id: row.id,
    printerId: row.printer_id,
    printerName: row.printer_name,
    userId: row.user_id,
    userDisplayName: row.user_display_name,
    filename: row.filename,
    sha256: row.sha256,
    filePath: row.file_path,
    state: row.state,
    metadata: parsedMetadata ? { ...parsedMetadata, thumbnail: null } : null,
    hasThumbnail: row.has_thumbnail === 1,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    errorCode: row.error_code,
    createdAt: row.created_at,
  };
}
