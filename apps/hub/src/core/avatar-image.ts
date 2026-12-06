import { AppError } from "@lapin/shared";

export const MAX_AVATAR_BYTES = 512 * 1024;
export const MAX_AVATAR_DIMENSION = 2048;

export type AllowedAvatarMime = "image/png" | "image/jpeg" | "image/webp";

export interface ValidatedAvatarImage {
  mimeType: AllowedAvatarMime;
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Restrict JPEG frames to baseline (SOF0), extended sequential (SOF1), and progressive (SOF2)
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2]);
const ALLOWED_JPEG_COMPONENTS = new Set([1, 3, 4]);

/**
 * Strictly validates an uploaded user avatar by binary magic bytes, container structure,
 * and decoded frame dimensions. Never trusts client-supplied MIME types or file extensions;
 * rejects SVG, HTML, GIF, animated APNG/WebP, truncated files, and extreme-dimension bombs.
 */
export function validateAvatarImage(bytes: Uint8Array): ValidatedAvatarImage {
  if (bytes.byteLength === 0) {
    throw new AppError("AVATAR_INVALID_FORMAT", 400);
  }
  if (bytes.byteLength > MAX_AVATAR_BYTES) {
    throw new AppError("AVATAR_TOO_LARGE", 413, { maxBytes: MAX_AVATAR_BYTES });
  }

  const png = parsePng(bytes);
  if (png) {
    assertDimensions(png.width, png.height);
    return { mimeType: "image/png", width: png.width, height: png.height };
  }

  const jpeg = parseJpeg(bytes);
  if (jpeg) {
    assertDimensions(jpeg.width, jpeg.height);
    return { mimeType: "image/jpeg", width: jpeg.width, height: jpeg.height };
  }

  const webp = parseWebp(bytes);
  if (webp) {
    assertDimensions(webp.width, webp.height);
    return { mimeType: "image/webp", width: webp.width, height: webp.height };
  }

  throw new AppError("AVATAR_INVALID_FORMAT", 400);
}

function assertDimensions(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw new AppError("AVATAR_INVALID_FORMAT", 400, {
      reason: "Invalid image dimensions",
    });
  }
  if (width > MAX_AVATAR_DIMENSION || height > MAX_AVATAR_DIMENSION) {
    throw new AppError("AVATAR_DIMENSIONS_TOO_LARGE", 400, {
      maxDimension: MAX_AVATAR_DIMENSION,
    });
  }
}

function readUInt32BE(b: Uint8Array, offset: number): number {
  return (
    (((b[offset] ?? 0) << 24) |
      ((b[offset + 1] ?? 0) << 16) |
      ((b[offset + 2] ?? 0) << 8) |
      (b[offset + 3] ?? 0)) >>>
    0
  );
}

function readUInt32LE(b: Uint8Array, offset: number): number {
  return (
    ((b[offset] ?? 0) |
      ((b[offset + 1] ?? 0) << 8) |
      ((b[offset + 2] ?? 0) << 16) |
      ((b[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function readUInt16BE(b: Uint8Array, offset: number): number {
  return ((b[offset] ?? 0) << 8) | (b[offset + 1] ?? 0);
}

function readUInt16LE(b: Uint8Array, offset: number): number {
  return (b[offset] ?? 0) | ((b[offset + 1] ?? 0) << 8);
}

function readUInt24LE(b: Uint8Array, offset: number): number {
  return (
    (b[offset] ?? 0) |
    ((b[offset + 1] ?? 0) << 8) |
    ((b[offset + 2] ?? 0) << 16)
  );
}

function matchesAscii(b: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > b.byteLength) return false;
  for (let i = 0; i < text.length; i++) {
    if (b[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function readAscii4(b: Uint8Array, offset: number): string {
  return String.fromCharCode(
    b[offset] ?? 0,
    b[offset + 1] ?? 0,
    b[offset + 2] ?? 0,
    b[offset + 3] ?? 0,
  );
}

function parsePng(bytes: Uint8Array): { width: number; height: number } | null {
  // Minimum valid PNG: 8 (sig) + 25 (IHDR) + 12 (IDAT) + 12 (IEND) = 57 bytes,
  // or at least >= 33 bytes before chunk walk validates IHDR + IDAT + IEND.
  if (bytes.byteLength < 33) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let seenIhdr = false;
  let seenIdat = false;
  let seenIend = false;

  while (offset + 12 <= bytes.byteLength) {
    const chunkLen = readUInt32BE(bytes, offset);
    const chunkType = readAscii4(bytes, offset + 4);
    const dataStart = offset + 8;
    const nextOffset = dataStart + chunkLen + 4;
    if (nextOffset > bytes.byteLength || nextOffset <= offset) {
      return null;
    }

    if (!seenIhdr) {
      if (chunkType !== "IHDR" || chunkLen !== 13) return null;
      width = readUInt32BE(bytes, dataStart);
      height = readUInt32BE(bytes, dataStart + 4);
      seenIhdr = true;
    } else if (chunkType === "acTL") {
      // Reject animated PNG (APNG) to prevent multi-frame decompression bombs
      return null;
    } else if (chunkType === "IDAT") {
      seenIdat = true;
    } else if (chunkType === "IEND") {
      if (chunkLen !== 0) return null;
      seenIend = true;
      break;
    }

    offset = nextOffset;
  }

  if (!seenIhdr || !seenIdat || !seenIend) {
    return null;
  }
  return { width, height };
}

function parseJpeg(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 16) return null;
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return null;
  }

  let offset = 2;
  let dims: { width: number; height: number } | null = null;
  let seenSos = false;

  while (offset + 2 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) return null;
    const marker = bytes[offset]!;
    offset += 1;

    // Standalone markers without length field (TEM, SOI, EOI, RST0-RST7)
    if (
      marker === 0x01 ||
      marker === 0xd8 ||
      marker === 0xd9 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      if (marker === 0xd9) break;
      continue;
    }

    if (offset + 2 > bytes.byteLength) return null;
    const segLen = readUInt16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.byteLength) return null;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (dims !== null || segLen < 11) return null;
      const height = readUInt16BE(bytes, offset + 3);
      const width = readUInt16BE(bytes, offset + 5);
      const numComponents = bytes[offset + 7] ?? 0;
      if (
        !ALLOWED_JPEG_COMPONENTS.has(numComponents) ||
        segLen !== 8 + 3 * numComponents
      ) {
        return null;
      }
      dims = { width, height };
    } else if (marker === 0xda) {
      // Start of Scan: valid JPEG must have declared SOF before SOS
      if (!dims) return null;
      seenSos = true;
      break;
    }

    offset += segLen;
  }

  return dims && seenSos ? dims : null;
}

function parseWebpVp8Chunk(
  bytes: Uint8Array,
  dataOffset: number,
  chunkSize: number,
): { width: number; height: number } | null {
  if (chunkSize < 10 || dataOffset + 10 > bytes.byteLength) return null;
  // Require keyframe bit (bit 0 === 0) and VP8 frame tag signature 0x9d 0x01 0x2a
  if ((bytes[dataOffset]! & 0x01) !== 0) return null;
  if (
    bytes[dataOffset + 3] !== 0x9d ||
    bytes[dataOffset + 4] !== 0x01 ||
    bytes[dataOffset + 5] !== 0x2a
  ) {
    return null;
  }
  const width = readUInt16LE(bytes, dataOffset + 6) & 0x3fff;
  const height = readUInt16LE(bytes, dataOffset + 8) & 0x3fff;
  return { width, height };
}

function parseWebpVp8lChunk(
  bytes: Uint8Array,
  dataOffset: number,
  chunkSize: number,
): { width: number; height: number } | null {
  if (chunkSize < 5 || dataOffset + 5 > bytes.byteLength) return null;
  if (bytes[dataOffset] !== 0x2f) return null;
  const bits = readUInt32LE(bytes, dataOffset + 1);
  const width = (bits & 0x3fff) + 1;
  const height = ((bits >>> 14) & 0x3fff) + 1;
  return { width, height };
}

function parseWebp(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 25) return null;
  if (!matchesAscii(bytes, 0, "RIFF") || !matchesAscii(bytes, 8, "WEBP")) {
    return null;
  }
  const riffSize = readUInt32LE(bytes, 4);
  if (riffSize < 17 || riffSize + 8 > bytes.byteLength) {
    return null;
  }
  const containerEnd = riffSize + 8;
  const firstType = readAscii4(bytes, 12);
  const firstSize = readUInt32LE(bytes, 16);
  const firstData = 20;
  if (firstData + firstSize > containerEnd) return null;

  if (firstType === "VP8 ") {
    return parseWebpVp8Chunk(bytes, firstData, firstSize);
  }
  if (firstType === "VP8L") {
    return parseWebpVp8lChunk(bytes, firstData, firstSize);
  }
  if (firstType === "VP8X") {
    if (firstSize < 10 || firstData + 10 > containerEnd) return null;
    // Reject animated WebP (ANIM flag = bit 1 of feature flags byte)
    if ((bytes[firstData]! & 0x02) !== 0) return null;
    const canvasWidth = readUInt24LE(bytes, firstData + 4) + 1;
    const canvasHeight = readUInt24LE(bytes, firstData + 7) + 1;

    // Inspect subsequent chunks: reject ANIM/ANMF and verify actual VP8/VP8L frame dimensions
    let offset = firstData + firstSize + (firstSize & 1);
    let frameDims: { width: number; height: number } | null = null;
    while (offset + 8 <= containerEnd) {
      const cType = readAscii4(bytes, offset);
      const cSize = readUInt32LE(bytes, offset + 4);
      const cData = offset + 8;
      if (cData + cSize > containerEnd) return null;

      if (cType === "ANIM" || cType === "ANMF") {
        return null;
      }
      if (cType === "VP8 ") {
        frameDims = parseWebpVp8Chunk(bytes, cData, cSize);
        if (!frameDims) return null;
      } else if (cType === "VP8L") {
        frameDims = parseWebpVp8lChunk(bytes, cData, cSize);
        if (!frameDims) return null;
      }

      offset = cData + cSize + (cSize & 1);
    }

    if (!frameDims) return null;
    return {
      width: Math.max(canvasWidth, frameDims.width),
      height: Math.max(canvasHeight, frameDims.height),
    };
  }

  return null;
}
