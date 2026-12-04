import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  analyzeGcodeFile,
  analyzeGcodeStream,
  type GcodeAnalysis,
} from "@lapam/gcode";
import { AppError } from "@lapam/shared";

export interface StoredGcodeFile {
  analysis: GcodeAnalysis;
  filePath: string | null;
  createdNewFile: boolean;
}

export class GcodeStore {
  constructor(
    private readonly storageDir: string,
    private readonly maxUploadBytes: number,
  ) {}

  async ingestStream(
    source: Readable,
    options: { persist: boolean },
  ): Promise<StoredGcodeFile> {
    const maxBytes = this.maxUploadBytes;

    if (!options.persist) {
      // Single consumer with native backpressure via async generator.
      const guardedStream = Readable.from(enforceByteLimit(source, maxBytes));
      const analysis = await analyzeGcodeStream(guardedStream);
      return { analysis, filePath: null, createdNewFile: false };
    }

    await mkdir(this.storageDir, { recursive: true });
    const tempPath = path.join(this.storageDir, `.tmp-${randomUUID()}.gcode`);

    let totalBytes = 0;
    const sizeGuard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          callback(new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes }));
          return;
        }
        callback(null, chunk);
      },
    });

    try {
      // 1. Stream directly to temp file with full native Node.js backpressure.
      await pipeline(source, sizeGuard, createWriteStream(tempPath));

      // 2. Stream-analyze from disk in 64 KB chunks (constant low RAM footprint).
      const analysis = await analyzeGcodeFile(tempPath);

      if (analysis.isBinary) {
        await this.removeFile(tempPath);
        return { analysis, filePath: null, createdNewFile: false };
      }

      const finalPath = path.join(this.storageDir, `${analysis.sha256}.gcode`);
      if (existsSync(finalPath)) {
        await this.removeFile(tempPath);
        return { analysis, filePath: finalPath, createdNewFile: false };
      }

      await rename(tempPath, finalPath);
      return { analysis, filePath: finalPath, createdNewFile: true };
    } catch (err) {
      await this.removeFile(tempPath);
      throw err;
    }
  }

  async removeFile(filePath: string): Promise<void> {
    try {
      await unlink(filePath);
    } catch {
      // Ignore missing files on cleanup.
    }
  }
}

async function* enforceByteLimit(
  source: Readable,
  maxBytes: number,
): AsyncGenerator<Buffer> {
  let totalBytes = 0;
  for await (const rawChunk of source) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(String(rawChunk), "utf8");
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      throw new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes });
    }
    yield chunk;
  }
}
