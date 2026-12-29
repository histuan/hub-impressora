import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GcodeMultiAnalyzeResponse, GcodePrinterMatch, PrinterProfile } from "@lapin/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PrinterWithStatus } from "../src/api/types.js";
import { TargetPrinterPicker } from "../src/pages/upload/TargetPrinterPicker.js";
import {
  findAlternativePrinter,
  findOutdatedPrinters,
  printerLimitsKey,
} from "../src/pages/upload/upload-view-model.js";
import { STRINGS } from "../src/strings/pt-br.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const { upload } = STRINGS;

function printer(id: string, change: Partial<PrinterProfile> = {}): PrinterWithStatus {
  return {
    profile: {
      id,
      name: id.toUpperCase(),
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
      ...change,
    },
    status: {
      printerId: id,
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
}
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
const match = (printerId: string, compatible = true): GcodePrinterMatch => ({
  printerId,
  printerName: printerId.toUpperCase(),
  printerModel: "Creality K1 Max",
  adapterType: "mock",
  compatible,
  validation: {
    ok: compatible,
    requiresConfirmation: false,
    errors: compatible
      ? []
      : [{ code: "GCODE_TEMP_EXCEEDED", severity: "error", params: { target: "nozzle", value: 220, limit: 200 } }],
    warnings: [],
    metadata,
  },
  availability: compatible ? "ready_now" : "incompatible",
  estimatedStartInSec: compatible ? 0 : null,
  etaIsLowerBound: false,
  queueLengthAhead: 0,
  canPrintNow: compatible,
  canEnqueue: compatible,
});
const analysis = (...matches: GcodePrinterMatch[]): GcodeMultiAnalyzeResponse => ({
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
  matches,
});

describe("printers that changed after the analysis", () => {
  const analyzed = [printer("a"), printer("b")];
  const limits = Object.fromEntries(analyzed.map(({ profile }) => [profile.id, printerLimitsKey(profile)]));
  const outdated = (...printers: PrinterWithStatus[]) => [...findOutdatedPrinters(limits, printers)];

  it("are the ones whose limits or model are not the analyzed ones", () => {
    const changes: Partial<PrinterProfile>[] = [
      { maxNozzleTemp: 200 },
      { maxBedTemp: 50 },
      { bedX: 100 },
      { bedY: 100 },
      { bedZ: 100 },
      { model: "Creality Ender-3 V2" },
    ];
    for (const change of changes) {
      assert.deepEqual(outdated(printer("a"), printer("b", change)), ["b"], JSON.stringify(change));
    }
    assert.deepEqual(outdated(printer("a"), printer("b"), printer("c")), ["c"]);
  });

  it("are none while the limits are the analyzed ones, whatever else changes", () => {
    assert.deepEqual(outdated(printer("b"), printer("a")), []);
    assert.deepEqual(
      outdated(printer("a", { name: "Other", bedState: "occupied", maintenanceMode: true, queuePaused: true })),
      [],
    );
  });
});

describe("choosing the printer for an analyzed file", () => {
  function options(printers: PrinterWithStatus[], result: GcodeMultiAnalyzeResponse, outdated: string[] = []) {
    const html = renderToStaticMarkup(
      createElement(TargetPrinterPicker, {
        printers,
        selectedPrinterId: "a",
        analysis: result,
        outdatedPrinterIds: new Set(outdated),
        queueSnapshot: null,
        nowMs: NOW,
        disabled: false,
        onSelect: () => undefined,
      }),
    );
    const [visible, collapsed = ""] = html.split("<details");
    const texts = (markup: string) =>
      [...markup.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(([, label]) => label!.replace(/<[^>]*>/g, " "));
    return { visible: texts(visible!), collapsed: texts(collapsed) };
  }
  const { ready, incompatible, notChecked, unavailable } = upload.matchTags;

  it("tells which printers can take it", () => {
    const { visible, collapsed } = options([printer("a"), printer("b")], analysis(match("a"), match("b", false)));
    assert.match(visible[0]!, new RegExp(ready));
    assert.match(collapsed[0]!, new RegExp(incompatible));
  });

  it("says nothing about a printer that changed, good or bad", () => {
    for (const wasCompatible of [true, false]) {
      const { visible, collapsed } = options(
        [printer("a"), printer("b", { maxNozzleTemp: 200 })],
        analysis(match("a"), match("b", wasCompatible)),
        ["b"],
      );
      assert.equal(collapsed.length, 0);
      assert.match(visible[0]!, new RegExp(ready));
      assert.match(visible[1]!, new RegExp(`${notChecked}.*${upload.targetNotChecked}`));
      assert.doesNotMatch(visible[1]!, new RegExp(`${ready}|${upload.targetBedReady}|${incompatible}`));
    }
  });

  it("still tells when a printer that changed cannot print at all", () => {
    const { collapsed } = options([printer("a"), printer("b", { maintenanceMode: true })], analysis(match("a"), match("b")), ["b"]);
    assert.match(collapsed[0]!, new RegExp(unavailable));
  });

  it("does not suggest a printer that changed", () => {
    const [a, b, c] = [printer("a"), printer("b"), printer("c")];
    const blocked = match("a", false);
    const suggest = (outdated: string[]) =>
      findAlternativePrinter(analysis(blocked, match("b"), match("c")), blocked.validation, a, [a!, b!, c!], new Set(outdated))
        ?.profile.id;
    assert.equal(suggest([]), "b");
    assert.equal(suggest(["b"]), "c");
    assert.equal(suggest(["b", "c"]), undefined);
  });
});
