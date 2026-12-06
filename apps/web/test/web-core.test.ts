import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ERROR_CODES, type PrinterProfile, type PrinterStatus } from "@lapam/shared";
import {
  computeBedFootprint,
  formatDuration,
  formatFileSize,
  getInitials,
} from "../src/core/formatters.js";
import {
  canStartNewPrint,
  computeThermalBarPercent,
  deriveCardVisualState,
  formatEtaSummary,
  matchesPrinterFilter,
} from "../src/core/printer-view-model.js";
import { buildRoutePath, parseRoute } from "../src/core/routes.js";
import { formatErrorCodeMessage, STRINGS } from "../src/strings/pt-br.js";

const SAMPLE_PROFILE: PrinterProfile = {
  id: "mock-k1-max",
  name: "Creality K1 Max",
  model: "Creality K1 Max",
  adapterType: "mock",
  connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
  bedX: 300,
  bedY: 300,
  bedZ: 300,
  maxNozzleTemp: 300,
  maxBedTemp: 100,
  cameraUrl: null,
  bedState: "clear_confirmed",
  bedConfirmedBy: "John Doe",
  bedConfirmedAt: "2026-12-04T20:00:00.000Z",
  maintenanceMode: false,
  createdAt: "2026-12-01T12:00:00.000Z",
};

const SAMPLE_STATUS: PrinterStatus = {
  printerId: "mock-k1-max",
  state: "idle",
  temperatures: {
    nozzleCurrent: 26,
    nozzleTarget: 0,
    bedCurrent: 25,
    bedTarget: 0,
  },
  progress: 0,
  currentFilename: null,
  printDurationSec: 0,
  estimatedTotalSec: null,
  message: null,
  updatedAt: "2026-12-04T20:05:00.000Z",
};

describe("@lapam/web pure core and pt-BR strings", () => {
  it("parses and builds SPA routes safely", () => {
    assert.deepEqual(parseRoute("/"), { name: "dashboard" });
    assert.deepEqual(parseRoute("/upload", "?printer=mock-k1-max"), {
      name: "upload",
      preselectPrinterId: "mock-k1-max",
    });
    assert.deepEqual(parseRoute("/printers/mock%20id/"), {
      name: "printer-detail",
      printerId: "mock id",
    });
    assert.deepEqual(parseRoute("/history"), { name: "history" });
    assert.deepEqual(parseRoute("/admin"), { name: "admin" });
    assert.deepEqual(parseRoute("/unknown/path"), { name: "dashboard" });

    assert.equal(
      buildRoutePath({ name: "upload", preselectPrinterId: "mock-k1-max" }),
      "/upload?printer=mock-k1-max",
    );
    assert.equal(
      buildRoutePath({ name: "printer-detail", printerId: "mock-ender-3-v2" }),
      "/printers/mock-ender-3-v2",
    );
  });

  it("formats durations, sizes, and initials cleanly", () => {
    assert.equal(formatDuration(45), "45 s");
    assert.equal(formatDuration(1560), "26 min");
    assert.equal(formatDuration(5400), "1 h 30 min");
    assert.equal(formatDuration(null), "—");

    assert.equal(formatFileSize(512), "512 B");
    assert.equal(formatFileSize(1536), "1,5 KB");
    assert.equal(formatFileSize(5 * 1024 * 1024), "5,0 MB");

    assert.equal(getInitials("John Doe"), "JD");
    assert.equal(getInitials("Ana Maria Souza"), "AS");
    assert.equal(getInitials("Admin"), "AD");
  });

  it("computes bed footprint fits and overflows accurately", () => {
    const inside = computeBedFootprint(
      { minX: 20, maxX: 140, minY: 30, maxY: 110, minZ: 0.2, maxZ: 40 },
      220,
      220,
      250,
    );
    assert.equal(inside.fits, true);
    assert.equal(inside.widthMm, 120);
    assert.equal(inside.depthMm, 80);
    assert.equal(inside.marginX, 100);
    assert.equal(inside.overflowX, 0);

    const overflow = computeBedFootprint(
      { minX: 10, maxX: 272, minY: 20, maxY: 200, minZ: 0.2, maxZ: 48 },
      220,
      220,
      250,
    );
    assert.equal(overflow.fits, false);
    assert.equal(overflow.fitsX, false);
    assert.equal(overflow.overflowX, 52);
  });

  it("derives printer card visual state, filters, and print readiness", () => {
    assert.equal(deriveCardVisualState(SAMPLE_PROFILE, SAMPLE_STATUS), "ready");
    assert.equal(canStartNewPrint(SAMPLE_PROFILE, SAMPLE_STATUS), true);

    const occupied = { ...SAMPLE_PROFILE, bedState: "occupied" as const };
    assert.equal(deriveCardVisualState(occupied, SAMPLE_STATUS), "attention");
    assert.equal(canStartNewPrint(occupied, SAMPLE_STATUS), false);
    assert.equal(matchesPrinterFilter("attention", "attention"), true);

    const printing: PrinterStatus = {
      ...SAMPLE_STATUS,
      state: "printing",
      progress: 0.5,
      printDurationSec: 600,
      estimatedTotalSec: 1200,
    };
    assert.equal(deriveCardVisualState(SAMPLE_PROFILE, printing), "printing");
    assert.equal(matchesPrinterFilter("paused", "printing"), true);
    assert.equal(computeThermalBarPercent(220, 220, 300), 100);

    const eta = formatEtaSummary(printing, Date.parse("2026-12-04T20:00:00.000Z"));
    assert.equal(eta.main, "10 min restantes");
  });

  it("provides Brazilian Portuguese messages for every ErrorCode", () => {
    for (const code of ERROR_CODES) {
      const msg = STRINGS.errors[code];
      assert.ok(msg && msg.length > 5, `Missing pt-BR error message for ${code}`);
    }

    const tempMsg = formatErrorCodeMessage("GCODE_TEMP_EXCEEDED", {
      target: "nozzle",
      value: 275,
      limit: 250,
    });
    assert.match(tempMsg, /do bico/);
    assert.match(tempMsg, /275 °C/);
    assert.match(tempMsg, /250 °C/);

    const bedMsg = formatErrorCodeMessage("GCODE_TEMP_EXCEEDED", {
      target: "bed",
      value: 115,
      limit: 100,
    });
    assert.match(bedMsg, /da mesa/);

    const mismatchMsg = formatErrorCodeMessage("GCODE_PRINTER_MISMATCH", {
      gcodeModel: "Creality K1 Max",
      printerModel: "Creality Ender-3 V2",
    });
    assert.match(mismatchMsg, /Creality K1 Max/);
    assert.match(mismatchMsg, /Creality Ender-3 V2/);
  });
});
