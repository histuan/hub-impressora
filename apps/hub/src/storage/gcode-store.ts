import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  analyzeGcodeFile,
  analyzeGcodeStream,
  type GcodeAnalysis,
} from "@lapin/gcode";
import { AppError } from "@lapin/shared";
import { reportCleanupFailure } from "./cleanup-failure.js";

export const DEFAULT_UPLOAD_CHUNK_IDLE_TIMEOUT_MS = 30_000;

const SHA256_RE = /^[a-f0-9]{64}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_THUMBNAIL_BYTES = 512 * 1024;
const MIN_LOCAL_HEADROOM_BYTES = 256 * 1024 * 1024; // Reserve 256 MiB for SQLite WAL + OS on Pi 4 microSD

export interface StoredGcodeFile {
  analysis: GcodeAnalysis;
  filePath: string | null;
  createdNewFile: boolean;
  /**
   * Releases the in-flight SHA-256 reference held by this store.
   * When `cleanupIfOrphan` is true and `isReferencedInDb()` returns false,
   * removes the file only if no other in-flight upload holds a reference.
   */
  releaseRef: (options?: {
    cleanupIfOrphan?: boolean;
    cleanupThumbnail?: boolean;
    isReferencedInDb?: () => boolean;
  }) => Promise<void>;
}

export class GcodeStore {
  private readonly storageDir: string;
  private readonly inflightShaRefs = new Map<string, number>();
  private readonly pendingUnlinks = new Map<string, Promise<void>>();
  private activePersistIngests = 0;

  constructor(
    storageDir: string,
    private readonly maxUploadBytes: number,
    private readonly chunkIdleTimeoutMs: number = DEFAULT_UPLOAD_CHUNK_IDLE_TIMEOUT_MS,
  ) {
    // Always store absolute resolved paths so lapin-hub and lapin-serial-daemon never disagree across CWDs.
    this.storageDir = path.resolve(storageDir);
  }

  async cleanupStaleTempFiles(): Promise<void> {
    if (existsSync(this.storageDir)) {
      try {
        const entries = await readdir(this.storageDir);
        await Promise.all(
          entries
            .filter((name) => name.startsWith(".tmp-") && name.endsWith(".gcode"))
            .map((name) => this.removeFile(path.join(this.storageDir, name))),
        );
      } catch {
        // Best-effort startup cleanup
      }
    }

    const thumbDir = path.join(this.storageDir, "thumbs");
    if (existsSync(thumbDir)) {
      try {
        const thumbEntries = await readdir(thumbDir);
        await Promise.all(
          thumbEntries
            .filter((name) => name.startsWith(".tmp-") && name.endsWith(".png"))
            .map((name) => this.removeFile(path.join(thumbDir, name))),
        );
      } catch {
        // Best-effort startup cleanup
      }
    }
  }

  /**
   * Prunes old finished `.gcode` files from local storage while preserving all protected SHA-256 hashes
   * (active jobs, recent dedup window) plus the newest `keepRecentCount` stored files so microSD space
   * never fills up over weeks of laboratory prints.
   */
  async pruneOldGcodeFiles(
    protectedCheck: ReadonlySet<string> | ((sha: string) => boolean),
    keepRecentCount = 25,
    isEligibleForRecentRetention?: (sha: string) => boolean,
  ): Promise<number> {
    if (!existsSync(this.storageDir)) {
      return 0;
    }
    const isProtected =
      typeof protectedCheck === "function"
        ? protectedCheck
        : (sha: string) => protectedCheck.has(sha);
    try {
      const entries = await readdir(this.storageDir);
      const immediateOrphans: Array<{ sha: string; filePath: string }> = [];
      const candidates: Array<{ sha: string; filePath: string; mtimeMs: number }> = [];

      for (const name of entries) {
        if (!name.endsWith(".gcode") || name.startsWith(".tmp-")) continue;
        const sha = name.slice(0, -".gcode".length);
        if (!SHA256_RE.test(sha)) continue;
        if (isProtected(sha) || this.inflightShaRefs.has(sha)) continue;

        const fullPath = path.join(this.storageDir, name);
        try {
          const st = await stat(fullPath);
          if (!st.isFile()) continue;
          if (isEligibleForRecentRetention && !isEligibleForRecentRetention(sha)) {
            immediateOrphans.push({ sha, filePath: fullPath });
          } else {
            candidates.push({ sha, filePath: fullPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          // File disappeared concurrently
        }
      }

      let removed = 0;

      // M03: Reclaim completely unreferenced files (e.g., abandoned staging previews after restart)
      // immediately rather than letting them occupy the 25-file historical job retention window.
      for (const item of immediateOrphans) {
        if (isProtected(item.sha) || this.inflightShaRefs.has(item.sha)) {
          continue;
        }
        const didRemove = await this.unlinkShaSerialized(
          item.sha,
          item.filePath,
          isProtected,
          { cleanupThumbnail: true },
        );
        if (didRemove) {
          removed += 1;
        }
      }

      if (candidates.length > keepRecentCount) {
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        const toRemove = candidates.slice(keepRecentCount);

        for (const item of toRemove) {
          if (isProtected(item.sha) || this.inflightShaRefs.has(item.sha)) {
            continue;
          }
          const didRemove = await this.unlinkShaSerialized(
            item.sha,
            item.filePath,
            isProtected,
          );
          if (didRemove) {
            removed += 1;
          }
        }
      }
      return removed;
    } catch {
      return 0;
    }
  }

  async ingestStream(
    source: Readable,
    options: {
      persist: boolean;
      activeUploads?: number;
      onBeforeDiskFull?: () => Promise<number>;
      chunkIdleTimeoutMs?: number;
    },
  ): Promise<StoredGcodeFile> {
    const maxBytes = this.maxUploadBytes;
    const idleTimeoutMs = options.chunkIdleTimeoutMs ?? this.chunkIdleTimeoutMs;
    const noopRelease = async (): Promise<void> => undefined;

    if (!options.persist) {
      // Single consumer with native backpressure via async generator and per-chunk idle timeout.
      const guardedStream = Readable.from(
        enforceByteLimit(source, maxBytes, idleTimeoutMs),
      );
      const analysis = await analyzeGcodeStream(guardedStream);
      if (isMultipartTruncated(source)) {
        throw new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes });
      }
      return {
        analysis,
        filePath: null,
        createdNewFile: false,
        releaseRef: noopRelease,
      };
    }

    // Reserve disk-accounting slot synchronously BEFORE any await so concurrent uploads
    // cannot all pass statfs() against the same free space simultaneously.
    this.activePersistIngests += 1;
    const concurrentUploads = Math.max(
      1,
      this.activePersistIngests,
      options.activeUploads ?? 0,
    );

    const tempPath = path.join(this.storageDir, `.tmp-${randomUUID()}.gcode`);
    let totalBytes = 0;
    let limitExceeded = false;
    let idleTimedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const onLimit = () => {
      limitExceeded = true;
    };
    source.once("limit", onLimit);

    try {
      await mkdir(this.storageDir, { recursive: true });

      // Best-effort pessimistic local disk headroom check accounting for all concurrent uploads.
      await this.assertSufficientLocalDiskSpace(
        concurrentUploads,
        options.onBeforeDiskFull,
      );

      const sizeGuard = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          if (idleTimer !== null) {
            idleTimer.refresh();
          }
          totalBytes += chunk.length;
          if (limitExceeded || totalBytes > maxBytes) {
            callback(new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes }));
            return;
          }
          callback(null, chunk);
        },
      });

      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          idleTimedOut = true;
          const timeoutErr = createUploadTimeoutError(idleTimeoutMs);
          sizeGuard.destroy(timeoutErr);
          source.destroy(timeoutErr);
        }, idleTimeoutMs);
        idleTimer.unref();
      }

      // 1. Stream directly to temp file with full native Node.js backpressure.
      try {
        await pipeline(source, sizeGuard, createWriteStream(tempPath));
      } finally {
        clearIdleTimer();
      }

      if (idleTimedOut) {
        throw createUploadTimeoutError(idleTimeoutMs);
      }

      if (limitExceeded || isMultipartTruncated(source)) {
        throw new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes });
      }

      // 2. Stream-analyze from disk in 64 KB chunks (constant low RAM footprint).
      const analysis = await analyzeGcodeFile(tempPath);

      if (analysis.isBinary) {
        await this.removeFile(tempPath);
        return {
          analysis,
          filePath: null,
          createdNewFile: false,
          releaseRef: noopRelease,
        };
      }

      const sha = analysis.sha256;
      const finalPath = path.join(this.storageDir, `${sha}.gcode`);

      // Acquire in-flight ref BEFORE checking/renaming finalPath so an async unlink
      // can never delete `finalPath` right after we check `existsSync(finalPath)`.
      await this.acquireShaRef(sha);
      let createdNewFile = false;
      try {
        if (existsSync(finalPath)) {
          await this.removeFile(tempPath);
        } else {
          try {
            await rename(tempPath, finalPath);
            createdNewFile = true;
          } catch (renameErr) {
            // On Windows, concurrent rename over an already-present/open target throws EPERM/EACCES/EEXIST.
            const code = (renameErr as NodeJS.ErrnoException | null)?.code;
            if (
              (code === "EEXIST" || code === "EPERM" || code === "EACCES") &&
              existsSync(finalPath)
            ) {
              await this.removeFile(tempPath);
            } else {
              throw renameErr;
            }
          }
        }
      } catch (renameErr) {
        this.decrementShaRef(sha);
        throw renameErr;
      }

      let released = false;
      const releaseRef = async (releaseOpts?: {
        cleanupIfOrphan?: boolean;
        cleanupThumbnail?: boolean;
        isReferencedInDb?: () => boolean;
      }): Promise<void> => {
        if (released) return;
        released = true;
        const remaining = this.decrementShaRef(sha);
        if (
          releaseOpts?.cleanupIfOrphan &&
          remaining === 0 &&
          !(releaseOpts.isReferencedInDb?.() ?? false)
        ) {
          await this.unlinkShaSerialized(sha, finalPath, undefined, {
            cleanupThumbnail: releaseOpts.cleanupThumbnail ?? false,
          });
        }
      };

      return { analysis, filePath: finalPath, createdNewFile, releaseRef };
    } catch (err) {
      await this.removeFile(tempPath);
      if (idleTimedOut) {
        throw createUploadTimeoutError(idleTimeoutMs);
      }
      throw err;
    } finally {
      clearIdleTimer();
      source.off("limit", onLimit);
      this.activePersistIngests = Math.max(0, this.activePersistIngests - 1);
    }
  }

  async saveThumbnail(sha256: string, base64Png: string): Promise<boolean> {
    if (!SHA256_RE.test(sha256)) {
      return false;
    }
    const decoded = Buffer.from(base64Png, "base64");
    if (
      decoded.length < PNG_MAGIC.length ||
      decoded.length > MAX_THUMBNAIL_BYTES ||
      !decoded.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
    ) {
      return false;
    }
    const thumbDir = path.join(this.storageDir, "thumbs");
    await mkdir(thumbDir, { recursive: true });
    const thumbPath = path.join(thumbDir, `${sha256}.png`);
    if (!existsSync(thumbPath)) {
      const tmpThumb = path.join(thumbDir, `.tmp-${randomUUID()}.png`);
      try {
        await writeFile(tmpThumb, decoded);
        await rename(tmpThumb, thumbPath);
      } catch {
        await this.removeFile(tmpThumb);
        return existsSync(thumbPath);
      }
    }
    return true;
  }

  async readThumbnail(sha256: string): Promise<Buffer | null> {
    if (!SHA256_RE.test(sha256)) {
      return null;
    }
    const thumbPath = path.join(this.storageDir, "thumbs", `${sha256}.png`);
    try {
      return await readFile(thumbPath);
    } catch {
      return null;
    }
  }

  async removeFile(filePath: string): Promise<void> {
    try {
      await unlink(filePath);
    } catch {
      // Ignore missing files on cleanup.
    }
  }

  /**
   * Runs `use` while holding an in-flight reference to this SHA-256, so no cleanup can remove
   * the stored file before `use` settles. A removal already in progress finishes first, and
   * `use` then finds the file missing. Files with another SHA-256 never wait.
   */
  async runWithShaHeld<T>(sha: string, use: () => Promise<T>): Promise<T> {
    await this.acquireShaRef(sha);
    try {
      return await use();
    } finally {
      this.decrementShaRef(sha);
    }
  }

  /**
   * Serializes orphan cleanup through `GcodeStore`'s in-flight SHA reference
   * counter and `pendingUnlinks` map so eviction/expiry in `StagedUploadStore`
   * can never race with a concurrent `ingestStream()` of the same `.gcode`.
   */
  async cleanupUnreferencedSha(
    sha: string,
    filePath: string,
    isProtected: (sha: string) => boolean,
    cleanupThumbnail = false,
  ): Promise<boolean> {
    return this.unlinkShaSerialized(sha, filePath, isProtected, {
      cleanupThumbnail,
    });
  }

  private async unlinkShaSerialized(
    sha: string,
    filePath: string,
    isProtected?: (sha: string) => boolean,
    options?: { cleanupThumbnail?: boolean },
  ): Promise<boolean> {
    if (this.inflightShaRefs.has(sha) || isProtected?.(sha)) {
      return false;
    }
    const existing = this.pendingUnlinks.get(sha);
    if (existing) {
      await existing;
      return false;
    }
    const removeTargets = async (): Promise<void> => {
      await this.removeFile(filePath);
      if (options?.cleanupThumbnail && SHA256_RE.test(sha)) {
        await this.removeFile(path.join(this.storageDir, "thumbs", `${sha}.png`));
      }
    };
    const p = removeTargets().finally(() => {
      if (this.pendingUnlinks.get(sha) === p) {
        this.pendingUnlinks.delete(sha);
      }
    });
    this.pendingUnlinks.set(sha, p);
    await p;
    return true;
  }

  /**
   * Refuses the upload while the last valid reading is too low: only a new reading can prove
   * that a cleanup, this one or another upload's, made room. A volume that cannot be measured
   * to begin with (e.g. virtual/network test volumes) is accepted without a cleanup.
   */
  private async assertSufficientLocalDiskSpace(
    activeUploads = 1,
    onBeforeDiskFull?: () => Promise<number>,
  ): Promise<void> {
    const effectiveUploads = Math.max(1, Math.trunc(activeUploads));
    const minRequired =
      effectiveUploads * this.maxUploadBytes + MIN_LOCAL_HEADROOM_BYTES;
    let freeBytes = await this.readFreeBytes();
    if (freeBytes === null || freeBytes >= minRequired) {
      return;
    }
    if (onBeforeDiskFull) {
      try {
        await onBeforeDiskFull();
      } catch (err) {
        // An AppError is already an answer for the caller, and it refuses the upload too.
        if (err instanceof AppError) {
          throw err;
        }
        reportCleanupFailure();
      }
      freeBytes = (await this.readFreeBytes()) ?? freeBytes;
    }
    if (freeBytes < minRequired) {
      throw new AppError("PRINTER_STORAGE_LOW", 409, {
        target: "hub",
        freeBytes,
        requiredBytes: minRequired,
      });
    }
  }

  /** Free bytes on the storage volume, or null when there is no valid reading. */
  private async readFreeBytes(): Promise<number | null> {
    try {
      const { bavail, bsize } = await statfs(this.storageDir);
      const freeBytes = Number(bavail) * Number(bsize);
      return Number.isFinite(freeBytes) ? freeBytes : null;
    } catch {
      return null;
    }
  }

  /**
   * Waits for any in-flight unlink of this SHA, then takes the reference. Nothing may be awaited
   * between the last check and the count, or a new unlink could start in the gap.
   */
  private async acquireShaRef(sha: string): Promise<void> {
    while (this.pendingUnlinks.has(sha)) {
      await this.pendingUnlinks.get(sha);
    }
    this.inflightShaRefs.set(sha, (this.inflightShaRefs.get(sha) ?? 0) + 1);
  }

  private decrementShaRef(sha: string): number {
    const next = (this.inflightShaRefs.get(sha) ?? 1) - 1;
    if (next <= 0) {
      this.inflightShaRefs.delete(sha);
      return 0;
    }
    this.inflightShaRefs.set(sha, next);
    return next;
  }
}

function isMultipartTruncated(source: Readable): boolean {
  return (source as Readable & { truncated?: boolean }).truncated === true;
}

function createUploadTimeoutError(idleTimeoutMs: number): AppError {
  return new AppError("VALIDATION_ERROR", 408, {
    reason: "Upload stream timed out due to inactivity",
    idleTimeoutMs,
  });
}

async function* enforceByteLimit(
  source: Readable,
  maxBytes: number,
  idleTimeoutMs: number,
): AsyncGenerator<Buffer> {
  let totalBytes = 0;
  let limitHit = false;
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  if (idleTimeoutMs > 0) {
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      source.destroy(createUploadTimeoutError(idleTimeoutMs));
    }, idleTimeoutMs);
    idleTimer.unref();
  }

  const onLimit = () => {
    limitHit = true;
  };
  source.once("limit", onLimit);
  try {
    for await (const rawChunk of source) {
      if (idleTimer !== null) {
        idleTimer.refresh();
      }
      if (idleTimedOut) {
        throw createUploadTimeoutError(idleTimeoutMs);
      }
      if (limitHit || isMultipartTruncated(source)) {
        throw new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes });
      }
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(String(rawChunk), "utf8");
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        throw new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes });
      }
      yield chunk;
    }
    if (idleTimedOut) {
      throw createUploadTimeoutError(idleTimeoutMs);
    }
    if (limitHit || isMultipartTruncated(source)) {
      throw new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes });
    }
  } catch (err) {
    if (idleTimedOut) {
      throw createUploadTimeoutError(idleTimeoutMs);
    }
    throw err;
  } finally {
    clearIdleTimer();
    source.off("limit", onLimit);
  }
}
