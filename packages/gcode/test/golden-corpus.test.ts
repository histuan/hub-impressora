import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  analyzeGcodeFile,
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

function realFixturePath(filename: string): string {
  return path.resolve(
    import.meta.dirname,
    "..",
    "test",
    "fixtures",
    "real",
    filename,
  );
}

describe("@lapin/gcode Golden Corpus (real lab slicer profiles)", () => {
  const cases: Array<{
    file: string;
    matchingProfile: PrinterValidationProfile;
    mismatchingProfile: PrinterValidationProfile;
    expectedSlicer: string;
    expectedFilament: string;
    expectedNozzleTemp: number;
    expectedBedTemp: number;
  }> = [
    {
      file: "k1-max-orcaslicer-pla.gcode",
      matchingProfile: K1_MAX_PROFILE,
      mismatchingProfile: ENDER3_V2_PROFILE,
      expectedSlicer: "orcaslicer",
      expectedFilament: "PLA",
      expectedNozzleTemp: 220,
      expectedBedTemp: 60,
    },
    {
      file: "k1-max-creality-print-abs.gcode",
      matchingProfile: K1_MAX_PROFILE,
      mismatchingProfile: ENDER3_V2_PROFILE,
      expectedSlicer: "creality-print",
      expectedFilament: "ABS",
      expectedNozzleTemp: 260,
      expectedBedTemp: 100,
    },
    {
      file: "ender3v2-orcaslicer-pla.gcode",
      matchingProfile: ENDER3_V2_PROFILE,
      mismatchingProfile: K1_MAX_PROFILE,
      expectedSlicer: "orcaslicer",
      expectedFilament: "PLA",
      expectedNozzleTemp: 205,
      expectedBedTemp: 60,
    },
    {
      file: "ender3v2-cura-petg.gcode",
      matchingProfile: ENDER3_V2_PROFILE,
      mismatchingProfile: K1_MAX_PROFILE,
      expectedSlicer: "cura",
      expectedFilament: "PETG",
      expectedNozzleTemp: 235,
      expectedBedTemp: 80,
    },
  ];

  for (const tc of cases) {
    it(`accepts ${tc.file} on ${tc.matchingProfile.model} with zero false positives and rejects it on ${tc.mismatchingProfile.model}`, async () => {
      const analysis = await analyzeGcodeFile(realFixturePath(tc.file));

      assert.equal(analysis.isBinary, false);
      assert.equal(analysis.dangerousCommands, undefined);
      assert.equal(analysis.metadata.slicer, tc.expectedSlicer);
      assert.equal(analysis.metadata.filamentType, tc.expectedFilament);
      assert.equal(analysis.metadata.maxNozzleTemp, tc.expectedNozzleTemp);
      assert.equal(analysis.metadata.maxBedTemp, tc.expectedBedTemp);
      assert.equal(analysis.metadata.hasEndCommand, true);

      const okResult = validateGcodeForPrinter(analysis, tc.matchingProfile);
      assert.equal(
        okResult.ok,
        true,
        `expected ${tc.file} to pass on ${tc.matchingProfile.model}, got errors: ${JSON.stringify(okResult.errors)}`,
      );
      assert.equal(okResult.requiresConfirmation, false);
      assert.equal(okResult.errors.length, 0);
      assert.equal(okResult.warnings.length, 0);

      const mismatchResult = validateGcodeForPrinter(
        analysis,
        tc.mismatchingProfile,
      );
      assert.equal(mismatchResult.ok, false);
      assert.ok(
        mismatchResult.errors.some((e) => e.code === "GCODE_PRINTER_MISMATCH"),
      );
    });
  }
});
