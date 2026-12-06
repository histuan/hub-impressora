import type { GcodeThumbnail } from "@lapin/shared";

const MAX_THUMBNAIL_BASE64_BYTES = 512 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BEGIN_RE = /^;\s*thumbnail\s+begin\s+(\d+)x(\d+)\s+(\d+)\s*$/i;
const END_RE = /^;\s*thumbnail\s+end\s*$/i;
const BASE64_CHUNK_RE = /^[A-Za-z0-9+/=]+$/;

interface ActiveThumbnail {
  width: number;
  height: number;
  chunks: string[];
  length: number;
  overflowed: boolean;
}

export class ThumbnailAccumulator {
  private active: ActiveThumbnail | null = null;
  private best: GcodeThumbnail | null = null;

  feedLine(rawLine: string): void {
    const line = rawLine.trim();

    if (this.active === null) {
      const match = BEGIN_RE.exec(line);
      if (match === null) {
        return;
      }
      const width = Number.parseInt(match[1] ?? "0", 10);
      const height = Number.parseInt(match[2] ?? "0", 10);
      const declaredLength = Number.parseInt(match[3] ?? "0", 10);

      if (
        width <= 0 ||
        height <= 0 ||
        declaredLength <= 0 ||
        declaredLength > MAX_THUMBNAIL_BASE64_BYTES
      ) {
        return;
      }

      this.active = {
        width,
        height,
        chunks: [],
        length: 0,
        overflowed: false,
      };
      return;
    }

    if (END_RE.test(line)) {
      this.finalizeActive();
      this.active = null;
      return;
    }

    if (this.active.overflowed) {
      return;
    }

    if (!line.startsWith(";")) {
      // Unterminated thumbnail block hit real G-code; discard it safely.
      this.active = null;
      return;
    }

    const payload = line.slice(1).trim();
    if (payload.length === 0) {
      return;
    }

    if (!BASE64_CHUNK_RE.test(payload)) {
      this.active.overflowed = true;
      return;
    }

    if (this.active.length + payload.length > MAX_THUMBNAIL_BASE64_BYTES) {
      this.active.overflowed = true;
      return;
    }

    this.active.chunks.push(payload);
    this.active.length += payload.length;
  }

  getBestThumbnail(): GcodeThumbnail | null {
    return this.best;
  }

  private finalizeActive(): void {
    if (this.active === null || this.active.overflowed || this.active.length === 0) {
      return;
    }

    const dataBase64 = this.active.chunks.join("");
    if (!isValidPngBase64(dataBase64)) {
      return;
    }

    const candidateArea = this.active.width * this.active.height;
    const bestArea = this.best !== null ? this.best.width * this.best.height : 0;

    if (candidateArea > bestArea) {
      this.best = {
        width: this.active.width,
        height: this.active.height,
        mimeType: "image/png",
        dataBase64,
      };
    }
  }
}

function isValidPngBase64(dataBase64: string): boolean {
  if (dataBase64.length < 16 || dataBase64.length % 4 !== 0) {
    return false;
  }
  const head = Buffer.from(dataBase64.slice(0, 16), "base64");
  if (head.length < PNG_MAGIC.length) {
    return false;
  }
  return head.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}
