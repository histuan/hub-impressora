import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERROR_CODES,
  normalizePrinterModel,
  printerModelsMatch,
  type PrintJob,
  type PrinterProfile,
  type PrinterStatus,
} from "@lapin/shared";
import type { PrinterWithStatus, ValidateUploadResponse } from "../src/api/types.js";
import {
  computeBedFootprint,
  formatDuration,
  formatFileSize,
  getInitials,
  resolveBedPlan,
  selectPartBounds,
} from "../src/core/formatters.js";
import {
  DEFAULT_FONT_SCALE,
  FONT_SCALE_OPTIONS,
  FONT_SCALE_STORAGE_KEY,
  formatRootFontSizeCss,
  parseFontScale,
  readStoredFontScale,
  writeStoredFontScale,
} from "../src/core/font-scale.js";
import {
  buildPrinterSuggestions,
  canStartNewPrint,
  computeThermalBarPercent,
  DASHBOARD_FLEET_SEARCH_THRESHOLD,
  deriveCardVisualState,
  formatEtaSummary,
  isFleetSearchEnabled,
  matchesPrinterFilter,
  matchesPrinterSearch,
  PRINTER_SORT_KEYS,
  sortDashboardPrinters,
  splitHighlightSegments,
} from "../src/core/printer-view-model.js";
import { buildRoutePath, parseRoute } from "../src/core/routes.js";
import {
  applyLivePrinterStatus,
  clearWsRefreshOverlay,
  createWsRefreshOverlay,
  extractEventCursor,
  mergeJobsWithOverlay,
  mergePrintersWithOverlay,
  needsHelloReconcile,
  parseEventCursorHeaders,
  recordEventInOverlay,
  upsertJobInList,
} from "../src/core/ws-sync.js";
import {
  buildCreatePrinterPayload,
  buildPrinterDiffPatch,
  profileToForm,
} from "../src/pages/admin/printer-form-model.js";
import {
  classifyValidationIssues,
  findAlternativePrinter,
  getTargetPrinterHint,
} from "../src/pages/upload/upload-view-model.js";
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

describe("@lapin/web pure core and pt-BR strings", () => {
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
    assert.deepEqual(parseRoute("/profile"), { name: "profile" });
    assert.deepEqual(parseRoute("/admin"), { name: "admin" });
    assert.deepEqual(parseRoute("/unknown/path"), { name: "dashboard" });
    assert.equal(buildRoutePath({ name: "profile" }), "/profile");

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

    // Part dimensions prefer extruded printBounds over END_GCODE park bounds
    const withPark = {
      bounds: { minX: 10, maxX: 165.3, minY: 139.9, maxY: 290, minZ: 0.3, maxZ: 57.1 },
      printBounds: { minX: 134.7, maxX: 165.3, minY: 139.9, maxY: 160.1, minZ: 0.3, maxZ: 47.1 },
    };
    const partFp = computeBedFootprint(selectPartBounds(withPark), 300, 300, 300);
    assert.equal(partFp.widthMm, 31);
    assert.equal(partFp.depthMm, 20);
    assert.equal(partFp.heightMm, 47);

    // On a 300x300 bed, plan shows the centered 31x20 part
    const k1Plan = resolveBedPlan(withPark, 300, 300, 300);
    assert.equal(k1Plan.mode, "part");
    assert.deepEqual(k1Plan.bounds, withPark.printBounds);

    // On a 220x220 bed where the END_GCODE park (Y=290) overflows, plan exposes the machine travel overflow explicitly
    const enderPlan = resolveBedPlan(withPark, 220, 220, 250);
    assert.equal(enderPlan.mode, "machine_overflow");
    assert.deepEqual(enderPlan.bounds, withPark.bounds);

    // Z-only overflow in END_GCODE must keep 2D XY bed plan in "part" mode (never contradict XY clearance)
    const zOnlyOverflow = {
      bounds: { minX: 10, maxX: 165.3, minY: 139.9, maxY: 200, minZ: 0.3, maxZ: 320 },
      printBounds: { minX: 134.7, maxX: 165.3, minY: 139.9, maxY: 160.1, minZ: 0.3, maxZ: 47.1 },
    };
    const zPlan = resolveBedPlan(zOnlyOverflow, 300, 300, 300);
    assert.equal(zPlan.mode, "part");
    assert.deepEqual(zPlan.bounds, zOnlyOverflow.printBounds);

    // Negative minZ below -1mm tolerance must mark fitsZ/fits false (matching backend validator)
    const negZ = computeBedFootprint(
      { minX: 50, maxX: 100, minY: 50, maxY: 100, minZ: -5, maxZ: 10 },
      220,
      220,
      250,
    );
    assert.equal(negZ.fitsZ, false);
    assert.equal(negZ.fits, false);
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

    // Verify all 3 role tiers and CAMERA_NOT_CONFIGURED have localized pt-BR labels
    assert.equal(STRINGS.labels.role.master_admin, "Admin Mestre");
    assert.equal(STRINGS.labels.role.admin, "Administrador");
    assert.equal(STRINGS.labels.role.member, "Membro");
    assert.match(STRINGS.errors.CAMERA_NOT_CONFIGURED, /câmera/i);
  });

  it("normalizes printer models consistently via @lapin/shared", () => {
    assert.equal(normalizePrinterModel("Creality K1 Max 0.4mm nozzle"), "k1 max");
    assert.equal(normalizePrinterModel("Ender-3 V2"), "ender 3 v2");
    assert.equal(printerModelsMatch("Creality K1 Max 0.4mm", "K1 Max"), true);
    assert.equal(printerModelsMatch("Creality K1 Max", "Ender-3 V2"), false);
    assert.equal(printerModelsMatch("Creality", "Creality"), false);
  });

  it("builds minimal printer edit diff patches without clobbering untouched connectionConfig", () => {
    const moonrakerProfile: PrinterProfile = {
      ...SAMPLE_PROFILE,
      id: "mr-k1",
      adapterType: "moonraker",
      connectionConfig: {
        type: "moonraker",
        baseUrl: "http://192.168.50.10:7125",
        minFreeStorageMb: 500,
      },
    };
    const form = profileToForm(moonrakerProfile);
    // Changing only display name must NOT include connectionConfig in patch
    const renamedPayload = buildCreatePrinterPayload({
      ...form,
      name: "  K1 Max Bancada 01  ",
    });
    const diff = buildPrinterDiffPatch(moonrakerProfile, renamedPayload);
    assert.deepEqual(diff, { name: "K1 Max Bancada 01" });

    // Entering a new Moonraker API key includes connectionConfig explicitly
    const keyUpdatedPayload = buildCreatePrinterPayload({
      ...form,
      moonrakerApiKey: "secret-key-123",
    });
    const keyDiff = buildPrinterDiffPatch(moonrakerProfile, keyUpdatedPayload);
    assert.deepEqual(keyDiff.connectionConfig, {
      type: "moonraker",
      baseUrl: "http://192.168.50.10:7125",
      apiKey: "secret-key-123",
      minFreeStorageMb: 500,
    });
  });

  it("classifies upload validation issues and suggests alternatives safely", () => {
    const k1: PrinterWithStatus = { profile: SAMPLE_PROFILE, status: SAMPLE_STATUS };
    const ender: PrinterWithStatus = {
      profile: {
        ...SAMPLE_PROFILE,
        id: "mock-ender",
        name: "Ender-3 V2",
        model: "Creality Ender-3 V2",
        bedX: 220,
        bedY: 220,
        bedZ: 250,
        maxNozzleTemp: 250,
        bedState: "occupied",
      },
      status: { ...SAMPLE_STATUS, printerId: "mock-ender" },
    };

    assert.equal(getTargetPrinterHint(k1).tag.cls, "ok");
    assert.equal(getTargetPrinterHint(ender).tag.cls, "warn");

    const baseMeta: ValidateUploadResponse["validation"]["metadata"] = {
      slicer: "orcaslicer",
      printerModel: "Creality K1 Max 0.4mm nozzle",
      estimatedTimeSec: 1200,
      filamentType: "PLA",
      filamentGrams: 12,
      maxNozzleTemp: 220,
      maxBedTemp: 60,
      declaredBedX: 300,
      declaredBedY: 300,
      declaredBedZ: 300,
      bounds: { minX: 20, maxX: 260, minY: 20, maxY: 260, minZ: 0.2, maxZ: 40 },
      printBounds: { minX: 20, maxX: 260, minY: 20, maxY: 260, minZ: 0.2, maxZ: 40 },
      totalLines: 140,
      commandLines: 100,
      movementCommands: 80,
      hasEndCommand: true,
      thumbnail: null,
    };

    // Printer-specific mismatch on Ender suggests K1 Max
    const mismatchRes: ValidateUploadResponse = {
      filename: "part.gcode",
      sha256: "abc",
      validation: {
        ok: false,
        requiresConfirmation: false,
        errors: [
          {
            code: "GCODE_PRINTER_MISMATCH",
            severity: "error",
            params: { gcodeModel: "Creality K1 Max", printerModel: "Creality Ender-3 V2" },
          },
        ],
        warnings: [],
        metadata: baseMeta,
      },
    };
    const alt = findAlternativePrinter(mismatchRes, ender, [ender, k1]);
    assert.equal(alt?.profile.id, "mock-k1-max");

    // Adversarial: dangerous firmware command must NEVER suggest an alternative printer
    const dangerousRes: ValidateUploadResponse = {
      filename: "evil.gcode",
      sha256: "def",
      validation: {
        ok: false,
        requiresConfirmation: false,
        errors: [
          {
            code: "GCODE_DANGEROUS_COMMAND",
            severity: "error",
            params: { command: "M502" },
          },
        ],
        warnings: [],
        metadata: baseMeta,
      },
    };
    assert.equal(findAlternativePrinter(dangerousRes, ender, [ender, k1]), null);

    const classified = classifyValidationIssues(dangerousRes.validation);
    assert.equal(classified.extraIssues.length, 1);
    assert.equal(classified.extraIssues[0]?.code, "GCODE_DANGEROUS_COMMAND");
  });

  it("validates font scale allowlist and handles adversarial or blocked storage safely", () => {
    assert.equal(DEFAULT_FONT_SCALE, 100);
    assert.deepEqual([...FONT_SCALE_OPTIONS], [94, 100, 110]);
    assert.equal(parseFontScale(94), 94);
    assert.equal(parseFontScale("110"), 110);
    assert.equal(parseFontScale(" 94 "), 94);
    assert.equal(formatRootFontSizeCss(100), "");
    assert.equal(formatRootFontSizeCss(94), "94%");
    assert.equal(formatRootFontSizeCss(110), "110%");

    // Adversarial: reject out-of-range values, CSS injection payloads, and malformed strings
    const hostileValues: unknown[] = [
      0,
      -94,
      50,
      95,
      150,
      999,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      "   ",
      "94px",
      "110%",
      "110%; background:red",
      "110e0",
      null,
      undefined,
      { scale: 110 },
    ];
    for (const raw of hostileValues) {
      assert.equal(
        parseFontScale(raw),
        DEFAULT_FONT_SCALE,
        `Expected fallback for hostile font scale: ${String(raw)}`,
      );
    }

    // Persistence happy-path and storage error resilience
    const mem = new Map<string, string>();
    const okStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
    };
    assert.equal(readStoredFontScale(okStorage), 100);
    assert.equal(writeStoredFontScale(okStorage, 110), true);
    assert.equal(mem.get(FONT_SCALE_STORAGE_KEY), "110");
    assert.equal(readStoredFontScale(okStorage), 110);

    // Corrupted stored value falls back cleanly
    mem.set(FONT_SCALE_STORAGE_KEY, "250%;color:red");
    assert.equal(readStoredFontScale(okStorage), 100);

    // Blocked storage (e.g. private browsing / SecurityError / QuotaExceededError) must not throw
    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    assert.equal(readStoredFontScale(throwingStorage), 100);
    assert.equal(writeStoredFontScale(throwingStorage, 94), false);
    assert.equal(readStoredFontScale(null), 100);
    assert.equal(writeStoredFontScale(undefined, 110), false);

    // Every allowed font scale option has localized pt-BR labels and button copy
    for (const scale of FONT_SCALE_OPTIONS) {
      assert.ok(STRINGS.accountPopover.fontScaleLabels[scale].length > 3);
      assert.ok(STRINGS.accountPopover.fontScaleButtons[scale].short.length > 0);
      assert.ok(STRINGS.accountPopover.fontScaleButtons[scale].aria.length > 5);
    }
  });

  it("enables dashboard fleet search whenever 1+ printers exist and filters/sorts deterministically", () => {
    assert.equal(DASHBOARD_FLEET_SEARCH_THRESHOLD, 1);
    assert.equal(isFleetSearchEnabled(0), false);
    assert.equal(isFleetSearchEnabled(1), true);
    assert.equal(isFleetSearchEnabled(2), true);
    assert.equal(isFleetSearchEnabled(12), true);

    const enderProfile: PrinterProfile = {
      ...SAMPLE_PROFILE,
      id: "p2",
      name: "LAPIN Ender-3 V2",
      model: "Creality Ender-3 V2",
      adapterType: "marlin-serial",
      bedState: "occupied",
    };
    const enderStatus: PrinterStatus = {
      ...SAMPLE_STATUS,
      printerId: "p2",
      currentFilename: null,
    };
    const latestJob = {
      filename: "suporte-ação-v3.gcode",
      userDisplayName: "João Pereira",
    };

    // Matches by bay, model, adapter label, accent-insensitive filename, and job owner
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, ""), true);
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, "   "), true);
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, "02"), true);
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, "bancada 02"), true);
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, "marlin"), true);
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, "suporte-acao"), true);
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, "joao"), true);
    assert.equal(matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, "k1 max"), false);

    // Adversarial: regex metacharacters are matched literally without throwing or matching everything
    assert.equal(
      matchesPrinterSearch(enderProfile, enderStatus, "02", latestJob, ".*+?^${}()|[]\\"),
      false,
    );

    // Deterministic sorting across all sort keys without mutating source array
    const items = [
      { id: "a", bayIndex: "01", visualState: "ready" as const },
      { id: "b", bayIndex: "02", visualState: "printing" as const },
      { id: "c", bayIndex: "03", visualState: "attention" as const },
      { id: "d", bayIndex: "04", visualState: "offline" as const },
      { id: "e", bayIndex: "05", visualState: "paused" as const },
    ];
    const snapshot = [...items];

    assert.deepEqual(
      sortDashboardPrinters(items, "bay").map((x) => x.id),
      ["a", "b", "c", "d", "e"],
    );
    assert.deepEqual(
      sortDashboardPrinters(items, "attention").map((x) => x.id),
      ["c", "d", "b", "e", "a"],
    );
    assert.deepEqual(
      sortDashboardPrinters(items, "printing").map((x) => x.id),
      ["b", "e", "c", "d", "a"],
    );
    assert.deepEqual(
      sortDashboardPrinters(items, "ready").map((x) => x.id),
      ["a", "c", "d", "b", "e"],
    );
    assert.deepEqual(items, snapshot);

    for (const key of PRINTER_SORT_KEYS) {
      assert.ok(STRINGS.dashboard.sortOptions[key].length > 3);
    }

    // Autocomplete suggestions ranking, limit, empty state, and accent-safe highlighting
    const k1Entry = {
      profile: { ...SAMPLE_PROFILE, id: "p1", name: "LAPIN K1 Max", model: "Creality K1 Max" },
      status: { ...SAMPLE_STATUS, printerId: "p1", currentFilename: "peca-acao.gcode" },
    };
    const enderEntry = {
      profile: enderProfile,
      status: enderStatus,
    };
    const latestJobs = new Map([["p2", latestJob]]);

    assert.deepEqual(buildPrinterSuggestions([k1Entry, enderEntry], latestJobs, "   "), []);
    const byName = buildPrinterSuggestions([k1Entry, enderEntry], latestJobs, "ender");
    assert.equal(byName.length, 1);
    assert.equal(byName[0]?.printerId, "p2");
    assert.equal(byName[0]?.bayIndex, "02");

    const noMatch = buildPrinterSuggestions([k1Entry, enderEntry], latestJobs, "inexistente");
    assert.equal(noMatch.length, 0);

    const byFile = buildPrinterSuggestions([k1Entry, enderEntry], latestJobs, "suporte-acao");
    assert.equal(byFile.length, 1);
    assert.equal(byFile[0]?.matchedFilename, "suporte-ação-v3.gcode");

    // Highlight segments preserve original accents and spacing safely without HTML injection
    assert.deepEqual(splitHighlightSegments("LAPIN K1 Max", "k1 max"), [
      { text: "LAPIN ", match: false },
      { text: "K1 Max", match: true },
    ]);
    assert.deepEqual(splitHighlightSegments("suporte-ação-v3.gcode", "acao"), [
      { text: "suporte-", match: false },
      { text: "ação", match: true },
      { text: "-v3.gcode", match: false },
    ]);
    // NFD decomposed combining marks (e.g. macOS filenames) must remain attached to the match
    assert.deepEqual(splitHighlightSegments("cafe\u0301-peca.gcode", "cafe"), [
      { text: "cafe\u0301", match: true },
      { text: "-peca.gcode", match: false },
    ]);
    assert.deepEqual(splitHighlightSegments("<script>alert(1)</script>", "xyz"), [
      { text: "<script>alert(1)</script>", match: false },
    ]);
  });

  it("surfaces explicit heater-safety guidance for MARLIN_CANCEL_UNCONFIRMED and exposes error-reset strings", () => {
    const unconfirmed = formatErrorCodeMessage("ADAPTER_ERROR", {
      reason: "MARLIN_CANCEL_UNCONFIRMED: serial write failed",
    });
    assert.match(unconfirmed, /ATENÇÃO/);
    assert.match(unconfirmed, /aquecedores/i);
    assert.match(unconfirmed, /desligue/i);

    const genericAdapterErr = formatErrorCodeMessage("ADAPTER_ERROR", {
      reason: "timeout",
    });
    assert.equal(genericAdapterErr, STRINGS.errors.ADAPTER_ERROR);

    assert.ok(STRINGS.printerDetail.resetErrorBtn.length > 5);
    assert.ok(STRINGS.printerDetail.resetErrorModalNote.includes("mesa"));
    assert.ok(STRINGS.admin.fields.marlinDaemonUrlHint.includes("UNIX"));
    assert.match(STRINGS.toasts.errorReset("Ender-3 V2"), /Ender-3 V2/);

    const hubDiskMsg = formatErrorCodeMessage("PRINTER_STORAGE_LOW", {
      target: "hub",
    });
    assert.match(hubDiskMsg, /Raspberry Pi/i);
    assert.equal(
      formatErrorCodeMessage("PRINTER_STORAGE_LOW"),
      STRINGS.errors.PRINTER_STORAGE_LOW,
    );
  });

  it("merges HTTP snapshots with cursor-stamped WS overlays without stale overwrites, resurrections, or job misordering", () => {
    // 1. Header cursor parsing (valid and adversarial inputs)
    assert.deepEqual(parseEventCursorHeaders("boot-1", "0"), {
      bootId: "boot-1",
      seq: 0,
    });
    assert.deepEqual(parseEventCursorHeaders("  boot-1  ", " 42 "), {
      bootId: "boot-1",
      seq: 42,
    });
    for (const [b, s] of [
      [null, "10"],
      ["boot-1", null],
      ["   ", "10"],
      ["boot-1", ""],
      ["boot-1", "-1"],
      ["boot-1", "1.5"],
      ["boot-1", "10abc"],
      ["boot-1", "999999999999999999999999"],
    ] as const) {
      assert.equal(parseEventCursorHeaders(b, s), null);
    }

    // 2. Printer snapshot merge: newer WS (seq > cursor.seq) wins slow HTTP; stale WS (seq <= cursor.seq) loses (Attack 1)
    const overlay = createWsRefreshOverlay();
    const httpSnapshot: PrinterWithStatus[] = [
      {
        profile: { ...SAMPLE_PROFILE, id: "p1", bedState: "occupied", bedConfirmedBy: null, bedConfirmedAt: null },
        status: { ...SAMPLE_STATUS, printerId: "p1", state: "printing", progress: 0.42 },
        hasCamera: true,
      },
      {
        profile: { ...SAMPLE_PROFILE, id: "p2", bedState: "unknown", bedConfirmedBy: null, bedConfirmedAt: null },
        status: { ...SAMPLE_STATUS, printerId: "p2", state: "idle", progress: 0 },
        hasCamera: false,
      },
    ];

    // Stale WS event in flight (seq <= cursor.seq = 10) for p1 must NOT overwrite fresher HTTP poll status
    recordEventInOverlay(overlay, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 10,
      status: { ...SAMPLE_STATUS, printerId: "p1", state: "idle", progress: 0 },
    });
    // Newer WS events (seq > 10) for p2 must win over slow snapshot
    recordEventInOverlay(overlay, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 11,
      status: { ...SAMPLE_STATUS, printerId: "p2", state: "heating", progress: 0.05 },
    });
    recordEventInOverlay(overlay, {
      type: "printer.bed_state",
      bootId: "boot-A",
      seq: 12,
      printerId: "p2",
      bedState: "clear_confirmed",
      bedConfirmedBy: "John Doe",
      bedConfirmedAt: "2026-12-08T19:00:00.000Z",
    });
    // Deleted printer p-deleted present in overlay must NEVER be resurrected (Attack 4)
    recordEventInOverlay(overlay, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 15,
      status: { ...SAMPLE_STATUS, printerId: "p-deleted", state: "printing", progress: 0.9 },
    });
    // Event without cursor metadata must be ignored safely
    recordEventInOverlay(overlay, {
      type: "printer.status",
      status: { ...SAMPLE_STATUS, printerId: "p1", state: "error", progress: 0 },
    });

    const mergedPrinters = mergePrintersWithOverlay(
      httpSnapshot,
      { bootId: "boot-A", seq: 10 },
      overlay,
    );
    assert.equal(mergedPrinters.length, 2);
    assert.equal(mergedPrinters[0]?.profile.id, "p1");
    assert.equal(mergedPrinters[0]?.status.state, "printing");
    assert.equal(mergedPrinters[0]?.status.progress, 0.42);
    assert.equal(mergedPrinters[1]?.profile.id, "p2");
    assert.equal(mergedPrinters[1]?.status.state, "heating");
    assert.equal(mergedPrinters[1]?.profile.bedState, "clear_confirmed");
    assert.equal(mergedPrinters[1]?.profile.bedConfirmedBy, "John Doe");

    // Different bootId (Hub restarted) must ignore stale overlay from previous boot
    const mergedDifferentBoot = mergePrintersWithOverlay(
      httpSnapshot,
      { bootId: "boot-B", seq: 0 },
      overlay,
    );
    assert.equal(mergedDifferentBoot[1]?.status.state, "idle");
    assert.equal(mergedDifferentBoot[1]?.profile.bedState, "unknown");

    // Missing cursor (null) must not blindly apply overlay
    const mergedNullCursor = mergePrintersWithOverlay(httpSnapshot, null, overlay);
    assert.equal(mergedNullCursor[1]?.status.state, "idle");

    // Out-of-order lower seq on same bootId must not regress overlay, while new bootId replaces it
    recordEventInOverlay(overlay, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 9,
      status: { ...SAMPLE_STATUS, printerId: "p2", state: "offline", progress: 0 },
    });
    assert.equal(overlay.statusByPrinter.get("p2")?.payload.state, "heating");
    recordEventInOverlay(overlay, {
      type: "printer.status",
      bootId: "boot-B",
      seq: 1,
      status: { ...SAMPLE_STATUS, printerId: "p2", state: "paused", progress: 0.3 },
    });
    assert.equal(overlay.statusByPrinter.get("p2")?.bootId, "boot-B");
    assert.equal(overlay.statusByPrinter.get("p2")?.payload.state, "paused");

    // 3. Job snapshot merge: preserves chronological order before .slice(0, 100) (Attack 3)
    const makeJob = (id: string, createdAt: string, state: PrintJob["state"] = "completed"): PrintJob => ({
      id,
      printerId: "p1",
      printerName: "K1 Max",
      userId: "u1",
      userDisplayName: "John Doe",
      filename: `${id}.gcode`,
      sha256: "a".repeat(64),
      state,
      metadata: null,
      hasThumbnail: false,
      startedAt: createdAt,
      finishedAt: createdAt,
      errorCode: null,
      createdAt,
    });

    const jobOverlay = createWsRefreshOverlay();
    // Build 100 jobs ordered newest (idx 0) to oldest (idx 99)
    const snapshotJobs: PrintJob[] = Array.from({ length: 100 }, (_, i) => {
      const ts = new Date(Date.UTC(2026, 11, 8, 12, 0, 100 - i)).toISOString();
      return makeJob(`job-${String(i).padStart(3, "0")}`, ts, "completed");
    });

    // Stale WS update (seq <= cursor.seq = 20) must be ignored
    recordEventInOverlay(jobOverlay, {
      type: "job.updated",
      bootId: "boot-A",
      seq: 20,
      job: makeJob("job-000", snapshotJobs[0]!.createdAt, "printing"),
    });
    // Newer WS update for a middle job (job-050) must stay in its chronological slot, not jump to index 0
    recordEventInOverlay(jobOverlay, {
      type: "job.updated",
      bootId: "boot-A",
      seq: 21,
      job: makeJob("job-050", snapshotJobs[50]!.createdAt, "failed"),
    });
    // Newer WS update for a very old job (older than all 100 snapshot jobs) must be sliced out, not evict newest job
    recordEventInOverlay(jobOverlay, {
      type: "job.updated",
      bootId: "boot-A",
      seq: 22,
      job: makeJob("job-ancient", "2026-01-01T00:00:00.000Z", "canceled"),
    });
    // Brand new job created during slow refresh must land at index 0 and evict job-099
    const brandNewTs = new Date(Date.UTC(2026, 11, 8, 12, 5, 0)).toISOString();
    recordEventInOverlay(jobOverlay, {
      type: "job.updated",
      bootId: "boot-A",
      seq: 23,
      job: makeJob("job-newest", brandNewTs, "printing"),
    });

    const mergedJobs = mergeJobsWithOverlay(
      snapshotJobs,
      { bootId: "boot-A", seq: 20 },
      jobOverlay,
    );
    assert.equal(mergedJobs.length, 100);
    assert.equal(mergedJobs[0]?.id, "job-newest");
    assert.equal(mergedJobs[1]?.id, "job-000");
    assert.equal(mergedJobs[1]?.state, "completed"); // stale seq=20 did not revert
    assert.equal(mergedJobs[51]?.id, "job-050");
    assert.equal(mergedJobs[51]?.state, "failed");
    assert.equal(mergedJobs.some((j) => j.id === "job-ancient"), false);
    assert.equal(mergedJobs.some((j) => j.id === "job-099"), false);

    // Live upsertJobInList also preserves chronological order
    const upserted = upsertJobInList(
      [snapshotJobs[0]!, snapshotJobs[2]!],
      snapshotJobs[1]!,
    );
    assert.deepEqual(
      upserted.map((j) => j.id),
      ["job-000", "job-001", "job-002"],
    );

    clearWsRefreshOverlay(overlay);
    assert.equal(overlay.statusByPrinter.size, 0);
    assert.equal(overlay.bedByPrinter.size, 0);
    assert.equal(overlay.jobsById.size, 0);

    // 4. Boot hub.hello gap reconciliation check
    assert.deepEqual(
      extractEventCursor({
        type: "hub.hello",
        serverTime: "2026-12-08T19:00:00.000Z",
        bootId: "boot-A",
        seq: 6,
      }),
      { bootId: "boot-A", seq: 6 },
    );
    assert.equal(
      extractEventCursor({
        type: "hub.hello",
        serverTime: "2026-12-08T19:00:00.000Z",
      }),
      null,
    );
    assert.equal(
      needsHelloReconcile(
        { bootId: "boot-A", seq: 6 },
        [
          { bootId: "boot-A", seq: 6 },
          { bootId: "boot-A", seq: 5 },
        ],
      ),
      true,
    );
    assert.equal(
      needsHelloReconcile(
        { bootId: "boot-A", seq: 6 },
        [
          { bootId: "boot-A", seq: 6 },
          { bootId: "boot-A", seq: 7 },
        ],
      ),
      false,
    );
    assert.equal(
      needsHelloReconcile(
        { bootId: "boot-B", seq: 0 },
        [{ bootId: "boot-A", seq: 10 }],
      ),
      true,
    );
    assert.equal(needsHelloReconcile(null, [{ bootId: "boot-A", seq: 1 }]), false);
    assert.equal(needsHelloReconcile({ bootId: "boot-A", seq: 6 }, [null, null]), false);
  });

  it("D02: resolves HTTP vs WS printer status freshness via per-printer statusRev without wall-clock updatedAt", () => {
    const p1Profile: PrinterProfile = {
      ...SAMPLE_PROFILE,
      id: "p1",
      bedState: "printing",
    };
    const p2Profile: PrinterProfile = {
      ...SAMPLE_PROFILE,
      id: "p2",
      name: "LAPIN Ender-3 V2",
      bedState: "unknown",
      bedConfirmedBy: null,
      bedConfirmedAt: null,
    };

    // 1. Order A: WS 40% (seq=11, statusRev=1) arrived during probe, HTTP returned fresher 50% (statusRev=2)
    // Intentionally give WS a LATER wall-clock updatedAt to prove Date.parse(updatedAt) is NOT used.
    const overlayA = createWsRefreshOverlay();
    recordEventInOverlay(overlayA, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 11,
      status: {
        ...SAMPLE_STATUS,
        printerId: "p1",
        state: "printing",
        progress: 0.4,
        statusRev: 1,
        updatedAt: "2026-12-12T12:00:09.000Z",
      },
    });

    const snapshotA: PrinterWithStatus[] = [
      {
        profile: p1Profile,
        status: {
          ...SAMPLE_STATUS,
          printerId: "p1",
          state: "printing",
          progress: 0.5,
          statusRev: 2,
          updatedAt: "2026-12-12T12:00:01.000Z",
        },
        hasCamera: true,
      },
    ];

    const mergedA = mergePrintersWithOverlay(
      snapshotA,
      { bootId: "boot-A", seq: 10 },
      overlayA,
    );
    assert.equal(
      mergedA[0]?.status.progress,
      0.5,
      "Fresher HTTP status (statusRev=2) MUST NOT regress to older WS (statusRev=1) even when ws.seq > cursor.seq",
    );
    assert.equal(mergedA[0]?.status.statusRev, 2);

    // 2. Order B: HTTP 40% (statusRev=1) observed first, WS 50% (seq=11, statusRev=2) emitted afterward
    // Intentionally give HTTP a LATER wall-clock updatedAt to prove statusRev decides strictly.
    const overlayB = createWsRefreshOverlay();
    recordEventInOverlay(overlayB, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 11,
      status: {
        ...SAMPLE_STATUS,
        printerId: "p1",
        state: "printing",
        progress: 0.5,
        statusRev: 2,
        updatedAt: "2026-12-12T12:00:01.000Z",
      },
    });

    const snapshotB: PrinterWithStatus[] = [
      {
        profile: p1Profile,
        status: {
          ...SAMPLE_STATUS,
          printerId: "p1",
          state: "printing",
          progress: 0.4,
          statusRev: 1,
          updatedAt: "2026-12-12T12:00:09.000Z",
        },
        hasCamera: true,
      },
    ];

    const mergedB = mergePrintersWithOverlay(
      snapshotB,
      { bootId: "boot-A", seq: 10 },
      overlayB,
    );
    assert.equal(
      mergedB[0]?.status.progress,
      0.5,
      "Fresher WS status (statusRev=2) MUST win over older HTTP status (statusRev=1)",
    );
    assert.equal(mergedB[0]?.status.statusRev, 2);

    // 3. Multi-printer mixed orders in the same refresh + bed_state preserved on bootId + seq
    const overlayMulti = createWsRefreshOverlay();
    recordEventInOverlay(overlayMulti, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 11,
      status: {
        ...SAMPLE_STATUS,
        printerId: "p1",
        state: "printing",
        progress: 0.4,
        statusRev: 3,
      },
    });
    recordEventInOverlay(overlayMulti, {
      type: "printer.status",
      bootId: "boot-A",
      seq: 12,
      status: {
        ...SAMPLE_STATUS,
        printerId: "p2",
        state: "printing",
        progress: 0.5,
        statusRev: 8,
      },
    });
    recordEventInOverlay(overlayMulti, {
      type: "printer.bed_state",
      bootId: "boot-A",
      seq: 13,
      printerId: "p2",
      bedState: "clear_confirmed",
      bedConfirmedBy: "John Doe",
      bedConfirmedAt: "2026-12-12T12:00:05.000Z",
    });

    const snapshotMulti: PrinterWithStatus[] = [
      {
        profile: p1Profile,
        status: {
          ...SAMPLE_STATUS,
          printerId: "p1",
          state: "printing",
          progress: 0.5,
          statusRev: 4,
        },
        hasCamera: true,
      },
      {
        profile: p2Profile,
        status: {
          ...SAMPLE_STATUS,
          printerId: "p2",
          state: "printing",
          progress: 0.4,
          statusRev: 7,
        },
        hasCamera: false,
      },
    ];

    const mergedMulti = mergePrintersWithOverlay(
      snapshotMulti,
      { bootId: "boot-A", seq: 10 },
      overlayMulti,
    );
    assert.equal(mergedMulti[0]?.status.progress, 0.5);
    assert.equal(mergedMulti[0]?.status.statusRev, 4);
    assert.equal(mergedMulti[1]?.status.progress, 0.5);
    assert.equal(mergedMulti[1]?.status.statusRev, 8);
    assert.equal(mergedMulti[1]?.profile.bedState, "clear_confirmed");

    // 4. Boot change: stale overlay from previous bootId with huge statusRev MUST be ignored
    const overlayOldBoot = createWsRefreshOverlay();
    recordEventInOverlay(overlayOldBoot, {
      type: "printer.status",
      bootId: "boot-OLD",
      seq: 999,
      status: {
        ...SAMPLE_STATUS,
        printerId: "p1",
        state: "error",
        progress: 0.99,
        statusRev: 999,
      },
    });
    const mergedNewBoot = mergePrintersWithOverlay(
      [
        {
          profile: p1Profile,
          status: {
            ...SAMPLE_STATUS,
            printerId: "p1",
            state: "idle",
            progress: 0,
            statusRev: 1,
          },
          hasCamera: true,
        },
      ],
      { bootId: "boot-NEW", seq: 0 },
      overlayOldBoot,
    );
    assert.equal(mergedNewBoot[0]?.status.state, "idle");
    assert.equal(mergedNewBoot[0]?.status.statusRev, 1);

    // 5. Live WS printer.status updates ignore delayed older statusRev on same bootId,
    //    but accept lower statusRev after a Hub bootId switch
    const afterStaleLive = applyLivePrinterStatus(
      mergedA,
      {
        type: "printer.status",
        bootId: "boot-A",
        seq: 11,
        status: {
          ...SAMPLE_STATUS,
          printerId: "p1",
          state: "printing",
          progress: 0.4,
          statusRev: 1,
        },
      },
      "boot-A",
    );
    assert.equal(afterStaleLive[0]?.status.progress, 0.5);
    assert.equal(afterStaleLive[0]?.status.statusRev, 2);

    const afterNewBootLive = applyLivePrinterStatus(
      mergedA,
      {
        type: "printer.status",
        bootId: "boot-B",
        seq: 1,
        status: {
          ...SAMPLE_STATUS,
          printerId: "p1",
          state: "idle",
          progress: 0,
          statusRev: 1,
        },
      },
      "boot-A",
    );
    assert.equal(afterNewBootLive[0]?.status.state, "idle");
    assert.equal(afterNewBootLive[0]?.status.statusRev, 1);
  });
});
