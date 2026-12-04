import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  analyzeGcodeFile,
  analyzeGcodeStream,
} from "../dist/index.js";

function fixturePath(filename: string): string {
  return path.resolve(import.meta.dirname, "..", "test", "fixtures", filename);
}

describe("@lapam/gcode streaming parser", () => {
  it("parses OrcaSlicer K1 Max metadata, macro temperatures, bounds, and highest-res PNG thumbnail", async () => {
    const analysis = await analyzeGcodeFile(fixturePath("k1-max-orca.gcode"));

    assert.equal(analysis.isBinary, false);
    assert.match(analysis.sha256, /^[a-f0-9]{64}$/);
    assert.equal(analysis.metadata.slicer, "orcaslicer");
    assert.equal(analysis.metadata.printerModel, "Creality K1 Max 0.4 nozzle");
    assert.equal(analysis.metadata.filamentType, "PLA");
    assert.equal(analysis.metadata.filamentGrams, 18.42);
    assert.equal(analysis.metadata.estimatedTimeSec, 5025);
    assert.equal(analysis.metadata.declaredBedX, 300);
    assert.equal(analysis.metadata.declaredBedY, 300);
    assert.equal(analysis.metadata.declaredBedZ, 300);
    assert.equal(analysis.metadata.maxNozzleTemp, 220);
    assert.equal(analysis.metadata.maxBedTemp, 60);
    assert.deepEqual(analysis.metadata.bounds, {
      minX: 10,
      maxX: 260,
      minY: 10,
      maxY: 250,
      minZ: 0.2,
      maxZ: 45.4,
    });
    assert.equal(analysis.metadata.hasEndCommand, true);
    assert.ok(analysis.metadata.thumbnail);
    assert.equal(analysis.metadata.thumbnail.width, 300);
    assert.equal(analysis.metadata.thumbnail.height, 300);
    assert.equal(analysis.metadata.thumbnail.mimeType, "image/png");
  });

  it("parses Creality Print metadata format", async () => {
    const analysis = await analyzeGcodeFile(
      fixturePath("k1-max-creality-print.gcode"),
    );

    assert.equal(analysis.metadata.slicer, "creality-print");
    assert.equal(analysis.metadata.printerModel, "K1 Max");
    assert.equal(analysis.metadata.filamentType, "PETG");
    assert.equal(analysis.metadata.estimatedTimeSec, 5025);
    assert.equal(analysis.metadata.declaredBedX, 300);
    assert.equal(analysis.metadata.declaredBedY, 300);
    assert.equal(analysis.metadata.declaredBedZ, 300);
    assert.equal(analysis.metadata.maxNozzleTemp, 245);
    assert.equal(analysis.metadata.maxBedTemp, 75);
    assert.equal(analysis.metadata.hasEndCommand, true);
  });

  it("tracks G90 absolute and G91 relative positioning accurately", async () => {
    const analysis = await analyzeGcodeFile(fixturePath("ender3v2-orca.gcode"));

    assert.equal(analysis.metadata.slicer, "orcaslicer");
    assert.equal(analysis.metadata.printerModel, "Creality Ender-3 V2");
    assert.equal(analysis.metadata.maxNozzleTemp, 205);
    assert.equal(analysis.metadata.maxBedTemp, 60);
    // Final G91 + G1 Z10 after Z=25.0 must yield maxZ=35.0
    assert.equal(analysis.metadata.bounds.maxZ, 35);
    assert.equal(analysis.metadata.bounds.minX, 0);
    assert.equal(analysis.metadata.bounds.maxX, 180);
    assert.equal(analysis.metadata.bounds.maxY, 200);
  });

  it("rejects non-PNG fake thumbnails disguised as base64 comments", async () => {
    const fakeSvgBase64 = Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64");
    const gcode = [
      "; thumbnail begin 128x128 64",
      `; ${fakeSvgBase64}`,
      "; thumbnail end",
      "G90",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");

    const analysis = await analyzeGcodeStream(Readable.from([gcode]));
    assert.equal(analysis.metadata.thumbnail, null);
  });

  it("detects binary files (.bgcode, .3mf/ZIP, and null-byte payloads)", async () => {
    const bgcode = await analyzeGcodeStream(
      Readable.from([Buffer.from("GCDE\x01\x00\x00\x00binary-body")]),
    );
    assert.equal(bgcode.isBinary, true);

    const zip3mf = await analyzeGcodeStream(
      Readable.from([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])]),
    );
    assert.equal(zip3mf.isBinary, true);

    const nullBytes = await analyzeGcodeStream(
      Readable.from([Buffer.from("G1 X10 Y10\n\x00corrupt")]),
    );
    assert.equal(nullBytes.isBinary, true);
  });

  it("streams 100,000 lines with exact SHA-256 and handles split UTF-8 chunks", async () => {
    const hash = createHash("sha256");
    const totalMoveLines = 100_000;

    async function* generateChunks(): AsyncGenerator<Buffer> {
      const header = Buffer.from("G90\nG28\nM104 S210\nM140 S60\n");
      hash.update(header);
      yield header;

      const block = Buffer.from("G1 X100 Y100 Z1.0 E0.1 F1800\n".repeat(1000));
      for (let i = 0; i < totalMoveLines / 1000; i++) {
        // Split each block at an odd offset to verify chunk-boundary line joining
        const partA = block.subarray(0, 17);
        const partB = block.subarray(17);
        hash.update(partA);
        hash.update(partB);
        yield partA;
        yield partB;
      }

      const footer = Buffer.from("M104 S0\nM140 S0\nM84\n");
      hash.update(footer);
      yield footer;
    }

    const analysis = await analyzeGcodeStream(Readable.from(generateChunks()));
    assert.equal(analysis.isBinary, false);
    assert.equal(analysis.sha256, hash.digest("hex"));
    assert.equal(analysis.metadata.movementCommands, totalMoveLines);
    assert.equal(analysis.metadata.hasEndCommand, true);
  });
});
