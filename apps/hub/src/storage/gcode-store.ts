import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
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
} from "@lapam/gcode";
import { AppError } from "@lapam/shared";

const SHA256_RE = /^[a-f0-9]{64}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_THUMBNAIL_BYTES = 512 * 1024;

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
    isReferencedInDb?: () => boolean;
  }) => Promise<void>;
}

export class GcodeStore {
  private readonly inflightShaRefs = new Map<string, number>();

  constructor(
    private readonly storageDir: string,
    private readonly maxUploadBytes: number,
  ) {}

  async cleanupStaleTempFiles(): Promise<void> {
    if (!existsSync(this.storageDir)) {
      return;
    }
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

  async ingestStream(
    source: Readable,
    options: { persist: boolean },
  ): Promise<StoredGcodeFile> {
    const maxBytes = this.maxUploadBytes;
    const noopRelease = async (): Promise<void> => undefined;

    if (!options.persist) {
      // Single consumer with native backpressure via async generator.
      const guardedStream = Readable.from(enforceByteLimit(source, maxBytes));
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

    await mkdir(this.storageDir, { recursive: true });
    const tempPath = path.join(this.storageDir, `.tmp-${randomUUID()}.gcode`);

    let totalBytes = 0;
    let limitExceeded = false;
    const onLimit = () => {
      limitExceeded = true;
    };
    source.once("limit", onLimit);

    const sizeGuard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.length;
        if (limitExceeded || totalBytes > maxBytes) {
          callback(new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes }));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      // 1. Stream directly to temp file with full native Node.js backpressure.
      await pipeline(source, sizeGuard, createWriteStream(tempPath));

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

      // Acquire in-flight ref synchronously BEFORE checking/renaming finalPath so a
      // concurrent rejected upload can never unlink finalPath out from under us.
      this.acquireShaRef(sha);
      let createdNewFile = false;
      try {
        if (existsSync(finalPath)) {
          await this.removeFile(tempPath);
        } else {
          await rename(tempPath, finalPath);
          createdNewFile = true;
        }
      } catch (renameErr) {
        this.decrementShaRef(sha);
        throw renameErr;
      }

      let released = false;
      const releaseRef = async (releaseOpts?: {
        cleanupIfOrphan?: boolean;
        isReferencedInDb?: () => boolean;
      }): Promise<void> => {
        if (released) return;
        released = true;
        const remaining = this.decrementShaRef(sha);
        if (
          releaseOpts?.cleanupIfOrphan &&
          createdNewFile &&
          remaining === 0 &&
          !(releaseOpts.isReferencedInDb?.() ?? false)
        ) {
          await this.removeFile(finalPath);
        }
      };

      return { analysis, filePath: finalPath, createdNewFile, releaseRef };
    } catch (err) {
      await this.removeFile(tempPath);
      throw err;
    } finally {
      source.off("limit", onLimit);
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

  private acquireShaRef(sha: string): void {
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

async function* enforceByteLimit(
  source: Readable,
  maxBytes: number,
): AsyncGenerator<Buffer> {
  let totalBytes = 0;
  let limitHit = false;
  const onLimit = () => {
    limitHit = true;
  };
  source.once("limit", onLimit);
  try {
    for await (const rawChunk of source) {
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
    if (limitHit || isMultipartTruncated(source)) {
      throw new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes });
    }
  } finally {
    source.off("limit", onLimit);
  }
}
