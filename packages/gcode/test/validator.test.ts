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

  it("rejects K1 Max OrcaSlicer files truncated mid-print despite M104/M140 S0 in start gcode", async () => {
    const truncatedK1 = [
      "; generated by OrcaSlicer 2.3.0",
      "; printer_model = Creality K1 Max",
      "M140 S0",
      "M104 S0",
      "START_PRINT EXTRUDER_TEMP=220 BED_TEMP=60",
      "G90",
      "G28",
      "G1 X50 Y50 Z0.2 E1.2 F1800",
      "G1 X100 Y100 Z0.4 E2.4 F1800",
      "",
    ].join("\n");

    const analysis = await analyzeGcodeStream(Readable.from([truncatedK1]));
    const result = validateGcodeForPrinter(analysis, K1_MAX_PROFILE);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.code === "GCODE_TRUNCATED"));
  });

  it("blocks spaceless G-code, line-numbered/checksummed bypasses, and Klipper heater macros", async () => {
    const spacelessAndNumbered = [
      "; printer_model = Creality Ender-3 V2",
      "M104S400",
      "N10 G1X999Y20Z0.2*12",
      "M104S0",
      "M84",
      "",
    ].join("\n");

    const a1 = await analyzeGcodeStream(Readable.from([spacelessAndNumbered]));
    const r1 = validateGcodeForPrinter(a1, ENDER3_V2_PROFILE);
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
    assert.ok(r1.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    const klipperHeaterBypass = [
      "; printer_model = Creality K1 Max",
      "SET_HEATER_TEMPERATURE HEATER=extruder TARGET=350",
      "TEMPERATURE_WAIT SENSOR=heater_bed MINIMUM=130",
      "G90",
      "G1 X50 Y50 Z0.2 E1.0",
      "TURN_OFF_HEATERS",
      "",
    ].join("\n");

    const a2 = await analyzeGcodeStream(Readable.from([klipperHeaterBypass]));
    const r2 = validateGcodeForPrinter(a2, K1_MAX_PROFILE);
    assert.equal(r2.ok, false);
    const tempErrors = r2.errors.filter((e) => e.code === "GCODE_TEMP_EXCEEDED");
    assert.equal(tempErrors.length, 2);
  });

  it("tracks physical G92 coordinate offsets and G2/G3 arc bounding boxes", async () => {
    const g92Overflow = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X50 Y50 Z200",
      "G92 Z0",
      "G1 Z200",
      "M84",
      "",
    ].join("\n");

    const a1 = await analyzeGcodeStream(Readable.from([g92Overflow]));
    assert.equal(a1.metadata.bounds.maxZ, 400);
    const r1 = validateGcodeForPrinter(a1, ENDER3_V2_PROFILE);
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    // CCW arc from (210, 100) to (210, 140) with center at (210, 120) bulges to X=230 (> 220 + 2 tolerance)
    const arcOverflow = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X210 Y100 Z0.2",
      "G3 X210 Y140 I0 J20 E2.0",
      "M84",
      "",
    ].join("\n");

    const a2 = await analyzeGcodeStream(Readable.from([arcOverflow]));
    assert.equal(a2.metadata.bounds.maxX, 230);
    const r2 = validateGcodeForPrinter(a2, ENDER3_V2_PROFILE);
    assert.equal(r2.ok, false);
    assert.ok(r2.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));
  });

  it("blocks leading-zero commands (G01/M0104), spaced/decimal params (X 999, X.5), bare G92, and R-format arcs", async () => {
    const leadingZerosAndSpaced = [
      "; printer_model = Creality Ender-3 V2",
      "M0104 S 400",
      "G01 X 999 Y.5 Z0.2",
      "M84",
      "",
    ].join("\n");

    const a1 = await analyzeGcodeStream(Readable.from([leadingZerosAndSpaced]));
    const r1 = validateGcodeForPrinter(a1, ENDER3_V2_PROFILE);
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
    assert.ok(r1.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));
    assert.equal(a1.metadata.bounds.maxY, 0.5);

    const bareG92 = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 Z240",
      "G92",
      "G1 Z240",
      "M84",
      "",
    ].join("\n");
    const a2 = await analyzeGcodeStream(Readable.from([bareG92]));
    assert.equal(a2.metadata.bounds.maxZ, 480);
    assert.equal(validateGcodeForPrinter(a2, ENDER3_V2_PROFILE).ok, false);

    // G3 with R=20 from (210, 100) to (210, 140) has center at (210, 120) and bulges to X=230
    const rFormatArc = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X210 Y100 Z0.2",
      "G3 X210 Y140 R20 E2.0",
      "M84",
      "",
    ].join("\n");
    const a3 = await analyzeGcodeStream(Readable.from([rFormatArc]));
    assert.equal(a3.metadata.bounds.maxX, 230);
    assert.equal(validateGcodeForPrinter(a3, ENDER3_V2_PROFILE).ok, false);
  });
});
