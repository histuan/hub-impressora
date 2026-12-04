import assert from "node:assert/strict";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import {
  analyzeGcodeFile,
  analyzeGcodeStream,
  modelsMatch,
  validateGcodeForPrinter,
  type PrinterValidationProfile,
} from "../dist/index.js";

const K1_MAX_PROFILE: PrinterValidationProfile = {
  model: "Creality K1 Max",
  bedX: 300,
  bedY: 300,
  bedZ: 300,
  maxNozzleTemp: 300,
  maxBedTemp: 100,
};

const ENDER3_V2_PROFILE: PrinterValidationProfile = {
  model: "Creality Ender-3 V2",
  bedX: 220,
  bedY: 220,
  bedZ: 250,
  maxNozzleTemp: 250,
  maxBedTemp: 100,
};

function fixturePath(filename: string): string {
  return path.resolve(import.meta.dirname, "..", "test", "fixtures", filename);
}

describe("@lapam/gcode validator", () => {
  it("accepts K1 Max G-code on K1 Max (OrcaSlicer and Creality Print)", async () => {
    const orca = await analyzeGcodeFile(fixturePath("k1-max-orca.gcode"));
    const orcaResult = validateGcodeForPrinter(orca, K1_MAX_PROFILE);
    assert.equal(orcaResult.ok, true);
    assert.equal(orcaResult.requiresConfirmation, false);
    assert.equal(orcaResult.errors.length, 0);
    assert.equal(orcaResult.warnings.length, 0);

    const creality = await analyzeGcodeFile(
      fixturePath("k1-max-creality-print.gcode"),
    );
    const crealityResult = validateGcodeForPrinter(creality, K1_MAX_PROFILE);
    assert.equal(crealityResult.ok, true);
    assert.equal(crealityResult.requiresConfirmation, false);
  });

  it("accepts Ender-3 V2 G-code on Ender-3 V2", async () => {
    const ender = await analyzeGcodeFile(fixturePath("ender3v2-orca.gcode"));
    const result = validateGcodeForPrinter(ender, ENDER3_V2_PROFILE);
    assert.equal(result.ok, true);
    assert.equal(result.requiresConfirmation, false);
    assert.equal(result.errors.length, 0);
  });

  it("blocks K1 Max G-code sent to Ender-3 V2 by bounds AND model mismatch", async () => {
    const k1Big = await analyzeGcodeFile(fixturePath("k1-max-orca.gcode"));
    const result = validateGcodeForPrinter(k1Big, ENDER3_V2_PROFILE);

    assert.equal(result.ok, false);
    const codes = result.errors.map((e) => e.code);
    assert.ok(codes.includes("GCODE_BOUNDS_EXCEEDED"));
    assert.ok(codes.includes("GCODE_PRINTER_MISMATCH"));
  });

  it("blocks small K1 Max G-code on Ender-3 V2 even when coordinates fit the bed", async () => {
    const k1Small = await analyzeGcodeFile(
      fixturePath("k1-max-creality-print.gcode"),
    );
    const result = validateGcodeForPrinter(k1Small, ENDER3_V2_PROFILE);

    assert.equal(result.ok, false);
    assert.deepEqual(
      result.errors.map((e) => e.code),
      ["GCODE_PRINTER_MISMATCH"],
    );
  });

  it("blocks Ender-3 V2 G-code sent to K1 Max", async () => {
    const ender = await analyzeGcodeFile(fixturePath("ender3v2-orca.gcode"));
    const result = validateGcodeForPrinter(ender, K1_MAX_PROFILE);

    assert.equal(result.ok, false);
    assert.deepEqual(
      result.errors.map((e) => e.code),
      ["GCODE_PRINTER_MISMATCH"],
    );
  });

  it("distinguishes K1 from K1 Max in model matching", () => {
    assert.equal(modelsMatch("Creality K1 Max 0.4 nozzle", "Creality K1 Max"), true);
    assert.equal(modelsMatch("Creality K1", "Creality K1 Max"), false);
    assert.equal(modelsMatch("Ender 3 V2 (0.4mm)", "Creality Ender-3 V2"), true);
  });

  it("blocks nozzle or bed temperatures exceeding printer limits", async () => {
    const tooHot = [
      "; printer_model = Creality Ender-3 V2",
      "M140 S115",
      "M109 S285",
      "G90",
      "G1 X50 Y50 Z0.2",
      "M104 S0",
      "M140 S0",
      "M84",
      "",
    ].join("\n");

    const analysis = await analyzeGcodeStream(Readable.from([tooHot]));
    const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);

    assert.equal(result.ok, false);
    const tempErrors = result.errors.filter(
      (e) => e.code === "GCODE_TEMP_EXCEEDED",
    );
    assert.equal(tempErrors.length, 2);
  });

  it("flags files with no model metadata as valid but requiring explicit confirmation", async () => {
    const analysis = await analyzeGcodeFile(
      fixturePath("no-metadata-valid.gcode"),
    );
    const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);

    assert.equal(result.ok, true);
    assert.equal(result.requiresConfirmation, true);
    assert.deepEqual(
      result.warnings.map((w) => w.code),
      ["GCODE_MODEL_UNKNOWN"],
    );
  });

  it("blocks truncated, empty, movement-less, and binary files", async () => {
    const truncated = await analyzeGcodeFile(fixturePath("truncated.gcode"));
    const truncatedRes = validateGcodeForPrinter(truncated, ENDER3_V2_PROFILE);
    assert.equal(truncatedRes.ok, false);
    assert.ok(truncatedRes.errors.some((e) => e.code === "GCODE_TRUNCATED"));

    const empty = await analyzeGcodeStream(Readable.from(["; only comments\n\n"]));
    const emptyRes = validateGcodeForPrinter(empty, ENDER3_V2_PROFILE);
    assert.equal(emptyRes.ok, false);
    assert.ok(emptyRes.errors.some((e) => e.code === "GCODE_EMPTY"));

    const noMove = await analyzeGcodeStream(Readable.from(["M104 S200\nM104 S0\n"]));
    const noMoveRes = validateGcodeForPrinter(noMove, ENDER3_V2_PROFILE);
    assert.equal(noMoveRes.ok, false);
    assert.ok(noMoveRes.errors.some((e) => e.code === "GCODE_NO_MOVEMENT"));

    const binary = await analyzeGcodeStream(
      Readable.from([Buffer.from("GCDE\x01\x00\x00\x00")]),
    );
    const binaryRes = validateGcodeForPrinter(binary, K1_MAX_PROFILE);
    assert.equal(binaryRes.ok, false);
    assert.deepEqual(
      binaryRes.errors.map((e) => e.code),
      ["GCODE_BINARY_UNSUPPORTED"],
    );
  });
});
