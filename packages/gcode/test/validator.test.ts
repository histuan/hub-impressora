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

describe("@lapin/gcode validator", () => {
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

  it("still blocks non-extruding END_GCODE park moves exceeding bed limits even when part printBounds fit", async () => {
    const parkOutOfBounds = [
      "; generated by OrcaSlicer 2.3.0",
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "M82",
      "G92 E0",
      ";LAYER:0",
      "G0 X90 Y90 Z0.2 F6000",
      "G1 X130 Y130 E4.0 F1800",
      "; END_GCODE",
      "G0 X10 Y290 F6000 ; exceeds Ender-3 V2 220mm Y bed!",
      "M104 S0",
      "M140 S0",
      "M84",
      "",
    ].join("\n");

    const analysis = await analyzeGcodeStream(Readable.from([parkOutOfBounds]));
    assert.equal(analysis.metadata.printBounds?.maxY, 130);
    assert.equal(analysis.metadata.bounds.maxY, 290);

    const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));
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
    const r2 = validateGcodeForPrinter(a2, ENDER3_V2_PROFILE);
    assert.equal(r2.ok, false);
    assert.ok(
      r2.errors.some(
        (e) =>
          e.code === "GCODE_DANGEROUS_COMMAND" &&
          e.params?.["command"] === "MALFORMED_GCODE_COMMAND",
      ),
    );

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

  it("does not corrupt X/Y/Z offsets on real slicer G92 E0 extruder resets", async () => {
    const withG92E0 = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X150 Y150 Z0.2 E1.0",
      "G92 E0",
      "G1 X150 Y150 Z0.4 E1.0",
      "G92 E0",
      "G1 X150 Y150 Z0.6 E1.0",
      "M104 S0",
      "M140 S0",
      "M84",
      "",
    ].join("\n");

    const analysis = await analyzeGcodeStream(Readable.from([withG92E0]));
    assert.equal(analysis.metadata.bounds.maxX, 150);
    assert.equal(analysis.metadata.bounds.maxY, 150);
    assert.equal(analysis.metadata.bounds.maxZ, 0.6);
    const result = validateGcodeForPrinter(analysis, ENDER3_V2_PROFILE);
    assert.equal(result.ok, true);
  });

  it("blocks M109 S0 R450, parenthesized comment bypasses, CX_PRINT_START overheat, dangerous commands, and split-chunk binary magic", async () => {
    const tempBypass = [
      "; printer_model = Creality Ender-3 V2",
      "M109 S0 R450",
      "M190 S0 R180",
      "G90",
      "G1 X50 Y50 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aTemp = await analyzeGcodeStream(Readable.from([tempBypass]));
    const rTemp = validateGcodeForPrinter(aTemp, ENDER3_V2_PROFILE);
    assert.equal(rTemp.ok, false);
    assert.equal(aTemp.metadata.maxNozzleTemp, 450);
    assert.equal(aTemp.metadata.maxBedTemp, 180);
    assert.equal(
      rTemp.errors.filter((e) => e.code === "GCODE_TEMP_EXCEEDED").length,
      2,
    );

    const parenBypass = [
      "; printer_model = Creality Ender-3 V2",
      "(init) M104 S450",
      "(move) G1 X999 Y999 Z0.2",
      "M140 (S0) S150",
      "M84",
      "",
    ].join("\n");
    const aParen = await analyzeGcodeStream(Readable.from([parenBypass]));
    const rParen = validateGcodeForPrinter(aParen, ENDER3_V2_PROFILE);
    assert.equal(rParen.ok, false);
    assert.ok(rParen.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
    assert.ok(rParen.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    const cxStartOverheat = [
      "; printer_model = Creality K1 Max",
      "CX_PRINT_START EXTRUDER=360 BED=130",
      "G1 X50 Y50 Z0.2",
      "CX_PRINT_END",
      "",
    ].join("\n");
    const aCx = await analyzeGcodeStream(Readable.from([cxStartOverheat]));
    const rCx = validateGcodeForPrinter(aCx, K1_MAX_PROFILE);
    assert.equal(rCx.ok, false);
    assert.equal(
      rCx.errors.filter((e) => e.code === "GCODE_TEMP_EXCEEDED").length,
      2,
    );

    const dangerousGcode = [
      "; printer_model = Creality Ender-3 V2",
      "G20",
      "M211 S0",
      "M500",
      "SDCARD_PRINT_FILE FILENAME=evil.gcode",
      "SET_GCODE_OFFSET X=500",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aDanger = await analyzeGcodeStream(Readable.from([dangerousGcode]));
    const rDanger = validateGcodeForPrinter(aDanger, ENDER3_V2_PROFILE);
    assert.equal(rDanger.ok, false);
    const dangerCodes = rDanger.errors
      .filter((e) => e.code === "GCODE_DANGEROUS_COMMAND")
      .map((e) => e.params?.["command"]);
    assert.ok(dangerCodes.includes("G20"));
    assert.ok(dangerCodes.includes("M211"));
    assert.ok(dangerCodes.includes("M500"));
    assert.ok(dangerCodes.includes("SDCARD_PRINT_FILE"));
    assert.ok(dangerCodes.includes("SET_GCODE_OFFSET"));

    // Split 1-byte chunks for ZIP/3MF magic header must still be flagged as binary
    const splitZipStream = Readable.from([
      Buffer.from([0x50]),
      Buffer.from([0x4b]),
      Buffer.from([0x03]),
      Buffer.from([0x04]),
      Buffer.from("rest-of-zip"),
    ]);
    const aSplitBin = await analyzeGcodeStream(splitZipStream);
    assert.equal(aSplitBin.isBinary, true);
    assert.equal(validateGcodeForPrinter(aSplitBin, K1_MAX_PROFILE).ok, false);
  });

  it("blocks spaced command digits, unbalanced/Klipper-dual paren smuggling, and M112/M303/PID_CALIBRATE/EMERGENCY_STOP", async () => {
    const spacedCmd = [
      "; printer_model = Creality Ender-3 V2",
      "M 104 S450",
      "G 1 X500 Y500 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aSpaced = await analyzeGcodeStream(Readable.from([spacedCmd]));
    const rSpaced = validateGcodeForPrinter(aSpaced, ENDER3_V2_PROFILE);
    assert.equal(rSpaced.ok, false);
    assert.ok(rSpaced.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
    assert.ok(rSpaced.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    const unbalancedParen = [
      "; printer_model = Creality Ender-3 V2",
      "M104 S200 ( S450",
      "G1 X10 (X500",
      "M84",
      "",
    ].join("\n");
    const aUnbal = await analyzeGcodeStream(Readable.from([unbalancedParen]));
    const rUnbal = validateGcodeForPrinter(aUnbal, ENDER3_V2_PROFILE);
    assert.equal(rUnbal.ok, false);
    assert.ok(
      rUnbal.errors.some(
        (e) =>
          e.code === "GCODE_DANGEROUS_COMMAND" &&
          e.params?.["command"] === "UNBALANCED_PAREN",
      ),
    );
    assert.ok(rUnbal.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
    assert.ok(rUnbal.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    const klipperDualParen = [
      "; printer_model = Creality K1 Max",
      "M104 S200 (S450)",
      "G1 X10 Y10 (X500) Z0.2",
      "M84",
      "",
    ].join("\n");
    const aDual = await analyzeGcodeStream(Readable.from([klipperDualParen]));
    const rDual = validateGcodeForPrinter(aDual, K1_MAX_PROFILE);
    assert.equal(rDual.ok, false);
    assert.ok(rDual.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
    assert.ok(rDual.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    const extraDanger = [
      "; printer_model = Creality K1 Max",
      "M112",
      "M303 E0 S450",
      "PID_CALIBRATE HEATER=extruder TARGET=450",
      "EMERGENCY_STOP",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aExtra = await analyzeGcodeStream(Readable.from([extraDanger]));
    const rExtra = validateGcodeForPrinter(aExtra, K1_MAX_PROFILE);
    assert.equal(rExtra.ok, false);
    const cmds = rExtra.errors
      .filter((e) => e.code === "GCODE_DANGEROUS_COMMAND")
      .map((e) => e.params?.["command"]);
    assert.ok(cmds.includes("M112"));
    assert.ok(cmds.includes("M303"));
    assert.ok(cmds.includes("PID_CALIBRATE"));
    assert.ok(cmds.includes("EMERGENCY_STOP"));
  });

  it("blocks bare-CR (\\r) smuggling while allowing split-chunk CRLF, and blocks M118/M110/M155", async () => {
    const bareCrSmuggle =
      "; printer_model = Creality Ender-3 V2\n; harmless\rM104 S400\rM211 S0\nG1 X10 Y10 Z0.2\nM84\n";
    const aCr = await analyzeGcodeStream(Readable.from([bareCrSmuggle]));
    assert.equal(aCr.isBinary, true);
    const rCr = validateGcodeForPrinter(aCr, ENDER3_V2_PROFILE);
    assert.equal(rCr.ok, false);
    assert.ok(rCr.errors.some((e) => e.code === "GCODE_BINARY_UNSUPPORTED"));

    // Legitimate CRLF split across chunk boundary MUST still pass cleanly
    const aCrlfSplit = await analyzeGcodeStream(
      Readable.from([
        Buffer.from("; printer_model = Creality Ender-3 V2\r", "utf8"),
        Buffer.from("\nG1 X20 Y20 Z0.2 F1200\r", "utf8"),
        Buffer.from("\nM84\r\n", "utf8"),
      ]),
    );
    assert.equal(aCrlfSplit.isBinary, false);
    const rCrlfSplit = validateGcodeForPrinter(aCrlfSplit, ENDER3_V2_PROFILE);
    assert.equal(rCrlfSplit.ok, true);

    // Serial protocol spoofing/desync commands (including leading-zero + decimal-subcode + IEEE-754 rounding variants) MUST be blocked
    const serialSpoof = [
      "; printer_model = Creality Ender-3 V2",
      "M118 ok",
      "M0118.1 ok",
      "M118.999999999999999 ok",
      "M0110.1 N0",
      "M0155.1 S0",
      "M104.1 S400",
      "M104.999999999999999 S410",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aSpoof = await analyzeGcodeStream(Readable.from([serialSpoof]));
    const rSpoof = validateGcodeForPrinter(aSpoof, ENDER3_V2_PROFILE);
    assert.equal(rSpoof.ok, false);
    const spoofCmds = rSpoof.errors
      .filter((e) => e.code === "GCODE_DANGEROUS_COMMAND")
      .map((e) => e.params?.["command"]);
    assert.ok(spoofCmds.includes("M118"));
    assert.ok(spoofCmds.includes("M110"));
    assert.ok(spoofCmds.includes("M155"));
    assert.equal(aSpoof.metadata.maxNozzleTemp, 410);
    assert.ok(rSpoof.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
  });

  it("blocks Klipper spaced/signed N prefixes, POSIX shlex macro quoting, and Marlin AUTOTEMP B param", async () => {
    const klipperN = [
      "; printer_model = Creality K1 Max",
      "G28",
      "N 1 M104 S500",
      "N-1 G1 X999 Y10 Z0.2",
      "N M140 S180",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aN = await analyzeGcodeStream(Readable.from([klipperN]));
    const rN = validateGcodeForPrinter(aN, K1_MAX_PROFILE);
    assert.equal(rN.ok, false);
    assert.equal(aN.metadata.maxNozzleTemp, 500);
    assert.equal(aN.metadata.maxBedTemp, 180);
    assert.equal(aN.metadata.bounds.maxX, 999);
    assert.ok(
      rN.errors.some(
        (e) =>
          e.code === "GCODE_DANGEROUS_COMMAND" &&
          e.params?.["command"] === "MALFORMED_LINE_NUMBER",
      ),
    );
    assert.ok(rN.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
    assert.ok(rN.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    // Legitimate Klipper macro starting with N must NOT trigger MALFORMED_LINE_NUMBER
    const legitimateNMacro = [
      "; printer_model = Creality K1 Max",
      "NOZZLE_CLEAN",
      "G28",
      "G1 X50 Y50 Z0.2 E1",
      "M84",
      "",
    ].join("\n");
    const aLegitN = await analyzeGcodeStream(Readable.from([legitimateNMacro]));
    assert.equal(validateGcodeForPrinter(aLegitN, K1_MAX_PROFILE).ok, true);

    const klipperShlex = [
      "; printer_model = Creality K1 Max",
      'SET_HEATER_TEMPERATURE "HEATER=extruder" "TARGET=450"',
      'SET_HEATER_TEMPERATURE HEATER=extruder TARGET="5"00',
      "SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=1\\60",
      'SET_HEATER_TEMPERATURE HEATER=extruder TARGET=" 420 "',
      "G1 X10 Y10 Z0.2",
      "TURN_OFF_HEATERS",
      "",
    ].join("\n");
    const aShlex = await analyzeGcodeStream(Readable.from([klipperShlex]));
    const rShlex = validateGcodeForPrinter(aShlex, K1_MAX_PROFILE);
    assert.equal(rShlex.ok, false);
    assert.equal(aShlex.metadata.maxNozzleTemp, 500);
    assert.equal(aShlex.metadata.maxBedTemp, 160);
    assert.equal(
      rShlex.errors.filter((e) => e.code === "GCODE_TEMP_EXCEEDED").length,
      2,
    );

    const autotemp = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "M104 S200 B350 F10",
      "G1 X10 Y10 Z0.2",
      "M104 S0",
      "M84",
      "",
    ].join("\n");
    const aAuto = await analyzeGcodeStream(Readable.from([autotemp]));
    const rAuto = validateGcodeForPrinter(aAuto, ENDER3_V2_PROFILE);
    assert.equal(rAuto.ok, false);
    assert.equal(aAuto.metadata.maxNozzleTemp, 350);
    assert.ok(rAuto.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));
  });

  it("blocks duplicate G91 axis params, G92/G91/arc paren bypasses, and G28 O conditional homing", async () => {
    const dupG91 = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G1 X100 Y100 Z10",
      "G91",
      "G1 X-100 X100",
      "G1 X-100 X100",
      "G1 X-100 X100",
      "G90",
      "M84",
      "",
    ].join("\n");
    const aDup = await analyzeGcodeStream(Readable.from([dupG91]));
    const rDup = validateGcodeForPrinter(aDup, ENDER3_V2_PROFILE);
    assert.equal(rDup.ok, false);
    assert.equal(aDup.metadata.bounds.maxX, 400);
    assert.ok(rDup.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));
    assert.ok(
      rDup.errors.some(
        (e) =>
          e.code === "GCODE_DANGEROUS_COMMAND" &&
          e.params?.["command"] === "MALFORMED_GCODE_COMMAND",
      ),
    );

    const parenG92 = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G1 X20 Y20 Z1",
      "G92 F1 (X-500 F1)",
      "G1 X10",
      "M84",
      "",
    ].join("\n");
    const aParenG92 = await analyzeGcodeStream(Readable.from([parenG92]));
    const rParenG92 = validateGcodeForPrinter(aParenG92, ENDER3_V2_PROFILE);
    assert.equal(rParenG92.ok, false);
    assert.equal(aParenG92.metadata.bounds.maxX, 530);
    assert.ok(rParenG92.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));

    const parenG91 = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G91",
      "G1 (X200)",
      "G1 (X200)",
      "G90",
      "M84",
      "",
    ].join("\n");
    const aParenG91 = await analyzeGcodeStream(Readable.from([parenG91]));
    const rParenG91 = validateGcodeForPrinter(aParenG91, ENDER3_V2_PROFILE);
    assert.equal(rParenG91.ok, false);
    assert.equal(aParenG91.metadata.bounds.maxX, 400);

    const g28O = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G1 X200 Y20 Z1",
      "G92 X0",
      "G28 O",
      "G1 X200",
      "M84",
      "",
    ].join("\n");
    const aG28O = await analyzeGcodeStream(Readable.from([g28O]));
    const rG28O = validateGcodeForPrinter(aG28O, ENDER3_V2_PROFILE);
    assert.equal(rG28O.ok, false);
    assert.equal(aG28O.metadata.bounds.maxX, 400);
    assert.ok(rG28O.errors.some((e) => e.code === "GCODE_BOUNDS_EXCEEDED"));
  });

  it("blocks M92/M290/M302/M306/M28/G18/G19, Klipper state/tuning macros, unknown heated chambers, and chunk-spanning >64KiB lines", async () => {
    const extraCmds = [
      "; printer_model = Creality K1 Max",
      "M92 X400",
      "M290 Z-50",
      "M302 S0",
      "M306 T",
      "M28 evil.g",
      "G18",
      "M141 S75",
      "SET_HEATER_TEMPERATURE HEATER=chamber_heater TARGET=75",
      "TUNING_TOWER COMMAND=M104 PARAMETER=S START=200 STEP_DELTA=50 STEP_HEIGHT=1",
      "SAVE_GCODE_STATE NAME=s",
      "RESTORE_GCODE_STATE NAME=s",
      "SET_TMC_CURRENT STEPPER=stepper_x CURRENT=2.5",
      "SET_GCODE_VARIABLE MACRO=START_PRINT VARIABLE=t VALUE=400",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aExtra = await analyzeGcodeStream(Readable.from([extraCmds]));
    const rExtra = validateGcodeForPrinter(aExtra, K1_MAX_PROFILE);
    assert.equal(rExtra.ok, false);
    const cmds = rExtra.errors
      .filter((e) => e.code === "GCODE_DANGEROUS_COMMAND")
      .map((e) => e.params?.["command"]);
    for (const expected of [
      "M92",
      "M290",
      "M302",
      "M306",
      "M28",
      "G18",
      "M141",
      "SET_HEATER_TEMPERATURE",
      "TUNING_TOWER",
      "SAVE_GCODE_STATE",
      "RESTORE_GCODE_STATE",
      "SET_TMC_CURRENT",
      "SET_GCODE_VARIABLE",
    ]) {
      assert.ok(cmds.includes(expected), `expected ${expected} to be blocked`);
    }

    // Benign chamber cooldown M141 S0 from slicers MUST remain allowed
    const chamberOff = [
      "; printer_model = Creality K1 Max",
      "M141 S0",
      "G28",
      "G1 X50 Y50 Z0.2 E1",
      "M84",
      "",
    ].join("\n");
    const aChamberOff = await analyzeGcodeStream(Readable.from([chamberOff]));
    assert.equal(validateGcodeForPrinter(aChamberOff, K1_MAX_PROFILE).ok, true);

    // Line > 64 KiB spanning a chunk boundary MUST be rejected as binary/oversized
    const longLineChunk1 = Buffer.from("; " + "A".repeat(40 * 1024), "utf8");
    const longLineChunk2 = Buffer.from("B".repeat(40 * 1024) + "\nG1 X10 Y10 Z0.2\nM84\n", "utf8");
    const aLong = await analyzeGcodeStream(Readable.from([longLineChunk1, longLineChunk2]));
    assert.equal(aLong.isBinary, true);
    assert.equal(validateGcodeForPrinter(aLong, K1_MAX_PROFILE).ok, false);

    // Klipper `#` / `*` macro truncation, duplicate key overwrite, and `*`-suffixed dangerous macro bypasses
    const hashTrunc = [
      "; printer_model = Creality K1 Max",
      "SET_HEATER_TEMPERATURE HEATER=extruder TARGET=500 # TARGET=200",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aHash = await analyzeGcodeStream(Readable.from([hashTrunc]));
    const rHash = validateGcodeForPrinter(aHash, K1_MAX_PROFILE);
    assert.equal(rHash.ok, false);
    assert.equal(aHash.metadata.maxNozzleTemp, 500);
    assert.ok(rHash.errors.some((e) => e.code === "GCODE_TEMP_EXCEEDED"));

    const starTrunc = [
      "; printer_model = Creality K1 Max",
      "SET_HEATER_TEMPERATURE HEATER=extruder TARGET=480 * TARGET=0",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aStar = await analyzeGcodeStream(Readable.from([starTrunc]));
    assert.equal(aStar.metadata.maxNozzleTemp, 480);
    assert.equal(validateGcodeForPrinter(aStar, K1_MAX_PROFILE).ok, false);

    const dupKey = [
      "; printer_model = Creality K1 Max",
      "SET_HEATER_TEMPERATURE HEATER=extruder TARGET=450 TARGET=200",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aDupKey = await analyzeGcodeStream(Readable.from([dupKey]));
    assert.equal(aDupKey.metadata.maxNozzleTemp, 450);
    assert.equal(validateGcodeForPrinter(aDupKey, K1_MAX_PROFILE).ok, false);

    const starMacros = [
      "; printer_model = Creality K1 Max",
      "RESTART*abc",
      "SAVE_CONFIG*xyz",
      "EMERGENCY_STOP*1",
      "FIRMWARE_RESTART*2",
      "G1 X10 Y10 Z0.2",
      "M84",
      "",
    ].join("\n");
    const aStarMacros = await analyzeGcodeStream(Readable.from([starMacros]));
    const rStarMacros = validateGcodeForPrinter(aStarMacros, K1_MAX_PROFILE);
    assert.equal(rStarMacros.ok, false);
    const starBlocked = rStarMacros.errors
      .filter((e) => e.code === "GCODE_DANGEROUS_COMMAND")
      .map((e) => e.params?.["command"]);
    for (const expected of [
      "RESTART",
      "SAVE_CONFIG",
      "EMERGENCY_STOP",
      "FIRMWARE_RESTART",
    ]) {
      assert.ok(starBlocked.includes(expected), `expected ${expected} to be blocked`);
    }
  });

  it("T22-01: validates final physical envelope across combined G91 -> G92 X0 Y0 -> relative moves -> G90", async () => {
    // Case 1: Combined sequence stays within Ender-3 V2 220x220 physical bed
    const validSequence = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X150 Y140 Z0.2",
      "G91",
      "G92 X0 Y0",
      "G1 X50 Y60", // physical (200, 200)
      "G1 X-160 Y-150", // physical (40, 50)
      "G90",
      "G1 X60 Y70", // logical (60, 70) + offset (150, 140) = physical (210, 210)
      "M84",
      "",
    ].join("\n");

    const aValid = await analyzeGcodeStream(Readable.from([validSequence]));
    assert.equal(aValid.metadata.bounds.minX, 40);
    assert.equal(aValid.metadata.bounds.maxX, 210);
    assert.equal(aValid.metadata.bounds.minY, 50);
    assert.equal(aValid.metadata.bounds.maxY, 210);
    const rValid = validateGcodeForPrinter(aValid, ENDER3_V2_PROFILE);
    assert.equal(rValid.ok, true);

    // Case 2: Preserved G92 offset causes G90 move to exceed positive X/Y physical bed limits
    const g90Overflow = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X150 Y140 Z0.2",
      "G91",
      "G92 X0 Y0",
      "G1 X30 Y40", // physical (180, 180)
      "G90",
      "G1 X80 Y90", // logical (80, 90) + offset (150, 140) = physical (230, 230) > 222
      "M84",
      "",
    ].join("\n");

    const aG90Over = await analyzeGcodeStream(Readable.from([g90Overflow]));
    assert.equal(aG90Over.metadata.bounds.maxX, 230);
    assert.equal(aG90Over.metadata.bounds.maxY, 230);
    const rG90Over = validateGcodeForPrinter(aG90Over, ENDER3_V2_PROFILE);
    assert.equal(rG90Over.ok, false);
    const g90Axes = rG90Over.errors
      .filter((e) => e.code === "GCODE_BOUNDS_EXCEEDED")
      .map((e) => e.params?.["axis"]);
    assert.ok(g90Axes.includes("X"));
    assert.ok(g90Axes.includes("Y"));

    // Case 3: Relative moves after G92 exceed +X and -Y physical bounds before G90 returns inside
    const relOverflow = [
      "; printer_model = Creality Ender-3 V2",
      "G28",
      "G90",
      "G1 X150 Y140 Z0.2",
      "G91",
      "G92 X0 Y0",
      "G1 X80 Y-145", // physical (230, -5)
      "G90",
      "G1 X0 Y0", // physical (150, 140)
      "M84",
      "",
    ].join("\n");

    const aRelOver = await analyzeGcodeStream(Readable.from([relOverflow]));
    assert.equal(aRelOver.metadata.bounds.maxX, 230);
    assert.equal(aRelOver.metadata.bounds.minY, -5);
    const rRelOver = validateGcodeForPrinter(aRelOver, ENDER3_V2_PROFILE);
    assert.equal(rRelOver.ok, false);
    const relBoundsErrors = rRelOver.errors.filter(
      (e) => e.code === "GCODE_BOUNDS_EXCEEDED",
    );
    assert.ok(
      relBoundsErrors.some(
        (e) => e.params?.["axis"] === "X" && e.params?.["value"] === 230,
      ),
    );
    assert.ok(
      relBoundsErrors.some(
        (e) =>
          e.params?.["axis"] === "Y" &&
          e.params?.["value"] === -5 &&
          e.params?.["limit"] === -2,
      ),
    );
  });

  it("T22-02: enforces exact vs +0.01 thermal and positive/negative physical tolerance boundaries", async () => {
    const buildGcode = (lines: string[]): string =>
      [
        "; printer_model = Creality Ender-3 V2",
        "G28",
        "G90",
        ...lines,
        "M104 S0",
        "M140 S0",
        "M84",
        "",
      ].join("\n");

    // Exact maximum limits & exact tolerances (nozzle=250, bed=100, X/Y in [-2, 222], Z in [-1, 251]) MUST pass
    const exactOk = await analyzeGcodeStream(
      Readable.from([
        buildGcode([
          "M104 S250",
          "M140 S100",
          "G1 X-2 Y-2 Z-1",
          "G1 X222 Y222 Z251",
        ]),
      ]),
    );
    const exactRes = validateGcodeForPrinter(exactOk, ENDER3_V2_PROFILE);
    assert.equal(exactRes.ok, true, `Exact boundaries should pass: ${JSON.stringify(exactRes.errors)}`);
    assert.equal(exactRes.errors.length, 0);

    // Nozzle +0.01 over maxNozzleTemp (250.01 > 250)
    const nozzleOver = validateGcodeForPrinter(
      await analyzeGcodeStream(
        Readable.from([buildGcode(["M104 S250.01", "G1 X10 Y10 Z0.2"])]),
      ),
      ENDER3_V2_PROFILE,
    );
    assert.equal(nozzleOver.ok, false);
    assert.ok(
      nozzleOver.errors.some(
        (e) => e.code === "GCODE_TEMP_EXCEEDED" && e.params?.["target"] === "nozzle",
      ),
    );

    // Bed +0.01 over maxBedTemp (100.01 > 100)
    const bedOver = validateGcodeForPrinter(
      await analyzeGcodeStream(
        Readable.from([buildGcode(["M140 S100.01", "G1 X10 Y10 Z0.2"])]),
      ),
      ENDER3_V2_PROFILE,
    );
    assert.equal(bedOver.ok, false);
    assert.ok(
      bedOver.errors.some(
        (e) => e.code === "GCODE_TEMP_EXCEEDED" && e.params?.["target"] === "bed",
      ),
    );

    // Positive +0.01 over XY_TOLERANCE_MM (222.01) and Z_TOLERANCE_MM (251.01)
    for (const [move, axis, value, limit] of [
      ["G1 X222.01 Y10 Z0.2", "X", 222.01, 220],
      ["G1 X10 Y222.01 Z0.2", "Y", 222.01, 220],
      ["G1 X10 Y10 Z251.01", "Z", 251.01, 250],
    ] as const) {
      const res = validateGcodeForPrinter(
        await analyzeGcodeStream(Readable.from([buildGcode([move])])),
        ENDER3_V2_PROFILE,
      );
      assert.equal(res.ok, false, `${move} must fail`);
      assert.ok(
        res.errors.some(
          (e) =>
            e.code === "GCODE_BOUNDS_EXCEEDED" &&
            e.params?.["axis"] === axis &&
            e.params?.["value"] === value &&
            e.params?.["limit"] === limit,
        ),
        `Expected positive GCODE_BOUNDS_EXCEEDED for ${axis}=${value}`,
      );
    }

    // Negative branch `minVal < -tolerance`: -2.01 on X/Y and -1.01 on Z
    for (const [move, axis, value, limit] of [
      ["G1 X-2.01 Y10 Z0.2", "X", -2.01, -2],
      ["G1 X10 Y-2.01 Z0.2", "Y", -2.01, -2],
      ["G1 X10 Y10 Z-1.01", "Z", -1.01, -1],
    ] as const) {
      const res = validateGcodeForPrinter(
        await analyzeGcodeStream(Readable.from([buildGcode([move])])),
        ENDER3_V2_PROFILE,
      );
      assert.equal(res.ok, false, `${move} must fail`);
      assert.ok(
        res.errors.some(
          (e) =>
            e.code === "GCODE_BOUNDS_EXCEEDED" &&
            e.params?.["axis"] === axis &&
            e.params?.["value"] === value &&
            e.params?.["limit"] === limit,
        ),
        `Expected negative GCODE_BOUNDS_EXCEEDED for ${axis}=${value} limit=${limit}`,
      );
    }
  });
});
