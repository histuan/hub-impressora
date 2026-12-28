import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GcodeMultiAnalyzeResponse } from "@lapin/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PrinterWithStatus } from "../src/api/types.js";
import {
  ValidationReportCard,
  type ValidationReportCardProps,
} from "../src/pages/upload/ValidationReportCard.js";
import { STRINGS } from "../src/strings/pt-br.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const printer: PrinterWithStatus = {
  profile: {
    id: "a",
    name: "A",
    model: "Creality K1 Max",
    adapterType: "mock",
    connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 1 },
    bedX: 300,
    bedY: 300,
    bedZ: 300,
    maxNozzleTemp: 300,
    maxBedTemp: 100,
    cameraUrl: null,
    bedState: "clear_confirmed",
    bedConfirmedBy: "Someone",
    bedConfirmedAt: new Date(NOW).toISOString(),
    maintenanceMode: false,
    queuePaused: false,
    createdAt: new Date(NOW).toISOString(),
  },
  status: {
    printerId: "a",
    state: "idle",
    temperatures: { nozzleCurrent: 26, nozzleTarget: 0, bedCurrent: 25, bedTarget: 0 },
    progress: 0,
    currentFilename: null,
    printDurationSec: 0,
    estimatedTotalSec: null,
    message: null,
    updatedAt: new Date(NOW).toISOString(),
  },
};
const metadata = {
  slicer: "orcaslicer",
  printerModel: "Creality K1 Max",
  estimatedTimeSec: 1200,
  filamentType: "PLA",
  filamentGrams: 12,
  maxNozzleTemp: 220,
  maxBedTemp: 60,
  declaredBedX: 300,
  declaredBedY: 300,
  declaredBedZ: 300,
  bounds: { minX: 20, maxX: 60, minY: 20, maxY: 60, minZ: 0.2, maxZ: 40 },
  printBounds: { minX: 20, maxX: 60, minY: 20, maxY: 60, minZ: 0.2, maxZ: 40 },
  totalLines: 140,
  commandLines: 100,
  movementCommands: 80,
  hasEndCommand: true,
  thumbnail: null,
} as const;
const match: GcodeMultiAnalyzeResponse["matches"][number] = {
  printerId: "a",
  printerName: "A",
  printerModel: "Creality K1 Max",
  adapterType: "mock",
  compatible: true,
  validation: { ok: true, requiresConfirmation: false, errors: [], warnings: [], metadata },
  availability: "ready_now",
  estimatedStartInSec: 0,
  etaIsLowerBound: false,
  queueLengthAhead: 0,
  canPrintNow: true,
  canEnqueue: true,
};
const analysis: GcodeMultiAnalyzeResponse = {
  filename: "part.gcode",
  sha256: "a".repeat(64),
  sizeBytes: 1024,
  metadata,
  detectedModel: "creality k1 max",
  detectedModelLabel: "Creality K1 Max",
  duplicateInQueuePosition: null,
  stagedUploadId: "p1",
  stagedExpiresAt: new Date(NOW + 600_000).toISOString(),
  recommendedMode: "print_now",
  recommendedPrinterId: "a",
  matches: [match],
};
const ignore = () => undefined;
const READY: ValidationReportCardProps = {
  pickedFile: new File(["G28"], "part.gcode"),
  validating: false,
  printersCount: 1,
  initialDataLoaded: true,
  dataError: null,
  onRetryData: ignore,
  validationRequestError: null,
  onRetryValidation: ignore,
  analysis,
  activeMatch: match,
  queueSnapshot: null,
  queueLoaded: false,
  nowMs: NOW,
  isAdmin: false,
  targetPrinter: printer,
  alternativePrinter: null,
  submitMode: "print",
  onSubmitModeChange: ignore,
  targetScope: "model",
  onTargetScopeChange: ignore,
  copies: 1,
  onCopiesChange: ignore,
  note: "",
  onNoteChange: ignore,
  overrideQueue: false,
  onOverrideQueueChange: ignore,
  confirmWarnings: false,
  onConfirmWarningsChange: ignore,
  duplicateConflict: false,
  allowDuplicate: false,
  onAllowDuplicateChange: ignore,
  bedExpired: false,
  starting: false,
  startError: null,
  previewProblem: null,
  onSelectPrinter: ignore,
  onOpenBedModal: ignore,
  onStartPrint: ignore,
  onEnqueue: ignore,
};

const { upload } = STRINGS;
function show(change: Partial<ValidationReportCardProps>) {
  const html = renderToStaticMarkup(createElement(ValidationReportCard, { ...READY, ...change }));
  /** Whether the last button with this text can be pressed; null when there is none. */
  const canPress = (text: string) => {
    const found = [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)].filter((b) => b[2]!.includes(text));
    return found.length === 0 ? null : !found.at(-1)![1]!.includes("disabled");
  };
  return { has: (text: string) => html.includes(text), canPress };
}

const { startPrintBtn, enqueueBtn, retryValidationBtn } = upload;
const HINTS = {
  unconfirmed: upload.sendAttemptedHint,
  used: upload.sendAttemptedHint,
  expired: upload.previewExpiredHint,
} as const;

describe("the report card", () => {
  for (const [submitMode, button] of [["print", startPrintBtn], ["queue", enqueueBtn]] as const) {
    it(`offers a ready preview: ${submitMode}`, () => {
      const card = show({ submitMode });
      assert.equal(card.has(upload.stagedActiveHint), true);
      assert.equal(card.canPress(button), true);
    });

    it(`warns that a file without a preview is sent on confirming: ${submitMode}`, () => {
      const card = show({ submitMode, analysis: { ...analysis, stagedUploadId: null } });
      assert.equal(card.has(upload.stagedUnavailableCapacityHint), true);
      assert.equal(card.canPress(button), true);
    });

    it(`keeps only an action that can still work: ${submitMode}`, () => {
      assert.equal(show({ submitMode, previewProblem: "unconfirmed" }).canPress(button), true);
      assert.equal(show({ submitMode, previewProblem: "used" }).canPress(button), false);
      assert.equal(show({ submitMode, previewProblem: "expired" }).canPress(button), false);
    });
  }

  const blocked = { ...match, validation: { ...match.validation, ok: false } };
  const states: Record<string, Partial<ValidationReportCardProps>> = {
    "ready to print": {},
    "queue mode": { submitMode: "queue" },
    "no preview": { analysis: { ...analysis, stagedUploadId: null } },
    "file blocked on this printer": { activeMatch: blocked },
    "printer added after the analysis": { activeMatch: null },
    "printer removed": { targetPrinter: undefined, activeMatch: null },
    "failed analysis": { validationRequestError: "failed", analysis: null, activeMatch: null },
    "no printers": { printersCount: 0, targetPrinter: undefined, activeMatch: null },
    "printers not loaded": {
      printersCount: 0,
      initialDataLoaded: false,
      dataError: "failed",
      targetPrinter: undefined,
      activeMatch: null,
    },
  };
  for (const [name, state] of Object.entries(states)) {
    it(`keeps what the person has to do: ${name}`, () => {
      for (const [previewProblem, hint] of Object.entries(HINTS)) {
        const card = show({ ...state, previewProblem: previewProblem as keyof typeof HINTS });
        assert.equal(card.has(hint), true, previewProblem);
        assert.equal(card.has(upload.stagedActiveHint), false, previewProblem);
        assert.equal(card.has(upload.stagedUnavailableCapacityHint), false, previewProblem);
        assert.equal(card.canPress(retryValidationBtn) ?? false, name === "printers not loaded", previewProblem);
      }
    });
  }

  it("still offers another analysis when nothing was sent", () => {
    const card = show({ validationRequestError: "failed", analysis: null, activeMatch: null });
    assert.equal(card.canPress(retryValidationBtn), true);
  });
});
