import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { GcodeMetadata } from "@lapam/shared";
import { MetadataAccumulator } from "./metadata-parser.js";
import { ThumbnailAccumulator } from "./thumbnail-extractor.js";

const MAX_SINGLE_LINE_CHARS = 64 * 1024;
const BGCODE_MAGIC = Buffer.from("GCDE", "ascii");
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export interface GcodeAnalysis {
  isBinary: boolean;
  sha256: string;
  sizeBytes: number;
  metadata: GcodeMetadata;
}

export async function analyzeGcodeFile(filePath: string): Promise<GcodeAnalysis> {
  const stream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  return analyzeGcodeStream(stream);
}

export async function analyzeGcodeStream(stream: Readable): Promise<GcodeAnalysis> {
  const hash = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  const metadataAcc = new MetadataAccumulator();
  const thumbnailAcc = new ThumbnailAccumulator();

  let sizeBytes = 0;
  let isBinary = false;
  let carry = "";
  let firstChunkChecked = false;

  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(String(rawChunk), "utf8");

    hash.update(chunk);
    sizeBytes += chunk.length;

    if (isBinary) {
      continue;
    }

    if (!firstChunkChecked && chunk.length > 0) {
      firstChunkChecked = true;
      if (hasBinarySignature(chunk)) {
        isBinary = true;
        carry = "";
        continue;
      }
    }

    if (chunk.includes(0x00)) {
      isBinary = true;
      carry = "";
      continue;
    }

    const text = carry + decoder.write(chunk);
    let lineStart = 0;

    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        const line = text.slice(lineStart, i);
        processLine(line, metadataAcc, thumbnailAcc);
        lineStart = i + 1;
      }
    }

    carry = text.slice(lineStart);
    if (carry.length > MAX_SINGLE_LINE_CHARS) {
      isBinary = true;
      carry = "";
    }
  }

  if (!isBinary) {
    const remainder = carry + decoder.end();
    if (remainder.length > 0) {
      processLine(remainder, metadataAcc, thumbnailAcc);
    }
  }

  return {
    isBinary,
    sha256: hash.digest("hex"),
    sizeBytes,
    metadata: metadataAcc.build(thumbnailAcc.getBestThumbnail()),
  };
}

function processLine(
  rawLine: string,
  metadataAcc: MetadataAccumulator,
  thumbnailAcc: ThumbnailAccumulator,
): void {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  thumbnailAcc.feedLine(line);
  metadataAcc.feedLine(line);
}

function hasBinarySignature(chunk: Buffer): boolean {
  if (chunk.length >= BGCODE_MAGIC.length && chunk.subarray(0, 4).equals(BGCODE_MAGIC)) {
    return true;
  }
  if (chunk.length >= ZIP_MAGIC.length && chunk.subarray(0, 4).equals(ZIP_MAGIC)) {
    return true;
  }
  return false;
}
