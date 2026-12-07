import crypto from "node:crypto";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripAndCleanGcodeLine } from "./protocol.js";

// Matches packages/gcode MAX_SINGLE_LINE_CHARS so legitimate slicer comments do not abort mid-print,
// while preventing unbounded RAM growth before LF arrives.
const MAX_RAW_LINE_CHARS = 64 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

export interface GcodeLineEntry {
  command: string;
  bytesRead: number;
  totalBytes: number;
}

export interface ValidatedOpenGcodeFile {
  handle: FileHandle;
  resolvedPath: string;
  totalBytes: number;
}

/**
 * Validates that a G-code file path is strictly inside `gcodeBaseDir` (when configured)
 * and opens an immutable `FileHandle` BEFORE any async serial handshake to eliminate symlink TOCTOU.
 */
export async function openAndValidateGcodeFile(
  filePath: string,
  gcodeBaseDir?: string,
  expectedSha256?: string,
): Promise<ValidatedOpenGcodeFile> {
  if (
    typeof filePath !== "string" ||
    filePath.trim().length === 0 ||
    filePath.includes("\0")
  ) {
    throw new Error("INVALID_GCODE_PATH");
  }

  let resolvedPath: string;
  try {
    resolvedPath = await fsp.realpath(filePath);
  } catch {
    throw new Error("GCODE_FILE_NOT_FOUND");
  }

  if (gcodeBaseDir) {
    let resolvedBase: string;
    try {
      resolvedBase = await fsp.realpath(gcodeBaseDir);
    } catch {
      throw new Error("GCODE_BASE_DIR_UNAVAILABLE");
    }

    const rel = path.relative(resolvedBase, resolvedPath);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("GCODE_PATH_OUTSIDE_ALLOWED_DIR");
    }
  }

  let handle: FileHandle;
  try {
    handle = await fsp.open(resolvedPath, "r");
  } catch {
    throw new Error("GCODE_FILE_NOT_FOUND");
  }

  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size <= 0) {
      await handle.close();
      throw new Error("GCODE_NOT_A_VALID_FILE");
    }

    // Stream-verify SHA-256 against the immutable FileHandle BEFORE sending any command to hardware.
    if (expectedSha256) {
      const hash = crypto.createHash("sha256");
      const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      let offset = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, READ_CHUNK_BYTES, offset);
        if (bytesRead === 0) break;
        hash.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const actualSha = hash.digest("hex");
      if (actualSha !== expectedSha256.toLowerCase()) {
        await handle.close();
        throw new Error("GCODE_CHECKSUM_MISMATCH");
      }
    }

    return { handle, resolvedPath, totalBytes: stats.size };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/**
 * Backwards-compatible path validation helper.
 */
export async function resolveAndValidateGcodePath(
  filePath: string,
  gcodeBaseDir?: string,
): Promise<{ resolvedPath: string; totalBytes: number }> {
  const opened = await openAndValidateGcodeFile(filePath, gcodeBaseDir);
  await opened.handle.close().catch(() => {});
  return { resolvedPath: opened.resolvedPath, totalBytes: opened.totalBytes };
}

/**
 * Pull-based, bounded, strictly LF-delimited streaming G-code reader backed by a pre-opened FileHandle.
 * - Never loads full `.gcode` into RAM (64 KiB fixed chunk buffer).
 * - Rejects bare CR (`\r` not immediately followed by `\n`) identically to `@lapin/gcode` (prevents CWE-436).
 * - Caps raw line length BEFORE allocating beyond 64 KiB.
 */
export class StreamingGcodeLineSource {
  private readonly handle: FileHandle;
  private readonly chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  private readonly decoder = new StringDecoder("utf8");
  private readonly pendingLines: string[] = [];
  private carry = "";
  private eof = false;
  private fileOffset = 0;
  private bytesRead = 0;
  private closed = false;

  constructor(
    handle: FileHandle,
    public readonly totalBytes: number,
  ) {
    this.handle = handle;
  }

  async nextCommand(): Promise<GcodeLineEntry | null> {
    try {
      while (!this.closed) {
        if (this.pendingLines.length === 0) {
          if (this.eof) {
            await this.close();
            return null;
          }
          await this.refillLines();
          if (this.pendingLines.length === 0 && this.eof) {
            await this.close();
            return null;
          }
        }

        const rawLine = this.pendingLines.shift();
        if (rawLine === undefined) {
          continue;
        }

        this.bytesRead = Math.min(
          this.totalBytes,
          this.bytesRead + Buffer.byteLength(rawLine, "utf8") + 1,
        );

        const command = stripAndCleanGcodeLine(rawLine);
        if (command !== null) {
          return {
            command,
            bytesRead: this.bytesRead,
            totalBytes: this.totalBytes,
          };
        }
      }
      return null;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  getProgress(): number {
    if (this.totalBytes <= 0) return 0;
    return Math.max(0, Math.min(1, this.bytesRead / this.totalBytes));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pendingLines.length = 0;
    this.carry = "";
    await this.handle.close().catch(() => {});
  }

  private async refillLines(): Promise<void> {
    while (!this.closed && !this.eof && this.pendingLines.length === 0) {
      const { bytesRead } = await this.handle.read(
        this.chunkBuf,
        0,
        READ_CHUNK_BYTES,
        this.fileOffset,
      );
      this.fileOffset += bytesRead;

      if (bytesRead === 0) {
        this.eof = true;
        const tail = this.carry + this.decoder.end();
        this.carry = "";
        if (tail.length > 0) {
          if (tail.length > MAX_RAW_LINE_CHARS) {
            throw new Error("GCODE_LINE_TOO_LONG");
          }
          if (tail.includes("\r")) {
            throw new Error("GCODE_ILLEGAL_CR");
          }
          this.pendingLines.push(tail);
        }
        return;
      }

      const slice = this.chunkBuf.subarray(0, bytesRead);
      if (slice.includes(0x00)) {
        throw new Error("GCODE_BINARY_NUL");
      }

      const text = this.carry + this.decoder.write(slice);
      let lineStart = 0;
      let lfIdx = text.indexOf("\n", lineStart);

      while (lfIdx !== -1) {
        const rawWithMaybeCr = text.slice(lineStart, lfIdx);
        if (rawWithMaybeCr.length > MAX_RAW_LINE_CHARS) {
          throw new Error("GCODE_LINE_TOO_LONG");
        }
        // Strip ONE trailing '\r' from CRLF; any remaining '\r' is a bare-CR smuggling attempt.
        const line = rawWithMaybeCr.endsWith("\r")
          ? rawWithMaybeCr.slice(0, -1)
          : rawWithMaybeCr;
        if (line.includes("\r")) {
          throw new Error("GCODE_ILLEGAL_CR");
        }
        this.pendingLines.push(line);
        lineStart = lfIdx + 1;
        lfIdx = text.indexOf("\n", lineStart);
      }

      this.carry = text.slice(lineStart);
      if (this.carry.length > MAX_RAW_LINE_CHARS) {
        throw new Error("GCODE_LINE_TOO_LONG");
      }
    }
  }
}
