import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { analyzeGcodeStream, type GcodeAnalysis } from "@lapam/gcode";
import { AppError } from "@lapam/shared";

export interface StoredGcodeFile {
  analysis: GcodeAnalysis;
  filePath: string | null;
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
    await mkdir(this.storageDir, { recursive: true });
    const tempPath = path.join(this.storageDir, `.tmp-${randomUUID()}.gcode`);

    let totalBytes = 0;
    const maxBytes = this.maxUploadBytes;
    const sizeGuard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          callback(
            new AppError("GCODE_UPLOAD_TOO_LARGE", 413, { maxBytes }),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    const analyzePass = new PassThrough();
    const diskPass = new PassThrough();

    sizeGuard.on("data", (chunk: Buffer) => {
      analyzePass.write(chunk);
      if (options.persist) {
        diskPass.write(chunk);
      }
    });
    sizeGuard.on("end", () => {
      analyzePass.end();
      if (options.persist) {
        diskPass.end();
      }
    });
    sizeGuard.on("error", (err) => {
      analyzePass.destroy(err);
      if (options.persist) {
        diskPass.destroy(err);
      }
    });

    const analyzePromise = analyzeGcodeStream(analyzePass);
    const writePromise = options.persist
      ? pipeline(diskPass, createWriteStream(tempPath))
      : Promise.resolve();

    const pumpPromise = pipeline(source, sizeGuard);

    try {
      const [analysis] = await Promise.all([
        analyzePromise,
        writePromise,
        pumpPromise,
      ]);

      if (!options.persist) {
        return { analysis, filePath: null };
      }

      if (analysis.isBinary) {
        await safeUnlink(tempPath);
        return { analysis, filePath: null };
      }

      const finalPath = path.join(this.storageDir, `${analysis.sha256}.gcode`);
      if (existsSync(finalPath)) {
        await safeUnlink(tempPath);
      } else {
        await rename(tempPath, finalPath);
      }

      return { analysis, filePath: finalPath };
    } catch (err) {
      if (options.persist) {
        await safeUnlink(tempPath);
      }
      throw err;
    }
  }
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Ignore missing temp files on cleanup.
  }
}
