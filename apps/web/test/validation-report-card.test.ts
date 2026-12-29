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
  reportOutdated: false,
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
const words = (markup: string) => markup.replace(/<[^>]*>/g, "");
function show(change: Partial<ValidationReportCardProps>) {
  const html = renderToStaticMarkup(createElement(ValidationReportCard, { ...READY, ...change }));
  const isOn = (attributes: string) => !attributes.includes('disabled=""');
  const [, ...verdicts] = html.split('<div class="verdict ');
  const lastVerdict = verdicts.at(-1) ?? "";
  return {
    text: words(html),
    times: (text: string) => html.split(text).length - 1,
    /** Every button that can be pressed and every field that can be changed, from top to bottom. */
    buttons: [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/g)]
      .filter(([, attributes]) => isOn(attributes!))
      .map(([, , label]) => words(label!)),
    fields: [...html.matchAll(/<input([^>]*)>/g)].filter(([, attributes]) => isOn(attributes!)).length,
    checkboxes: html.split('type="checkbox"').length - 1,
    /** How the card ends: its tone and its words, buttons included. */
    verdict: {
      tone: lastVerdict.split('"')[0]!.trim(),
      text: words(lastVerdict.slice(lastVerdict.indexOf(">") + 1)),
    },
  };
}

const MODES = [upload.modePrintNow, upload.modeEnqueue];
const SEND = { print: upload.startPrintBtn, queue: upload.enqueueBtn } as const;
const ATTEMPTED = [upload.sendAttemptedTitle, upload.sendAttemptedDesc] as const;
const HINTS = {
  unconfirmed: ATTEMPTED,
  used: ATTEMPTED,
  expired: [upload.previewExpiredTitle, upload.previewExpiredDesc],
} as const;

const withProfile = (change: Partial<PrinterWithStatus["profile"]>): Partial<ValidationReportCardProps> => ({
  targetPrinter: { ...printer, profile: { ...printer.profile, ...change } },
});
const withState = (state: PrinterWithStatus["status"]["state"]): Partial<ValidationReportCardProps> => ({
  targetPrinter: { ...printer, status: { ...printer.status, state } },
});
const blocked = { ...match, validation: { ...match.validation, ok: false } };
const needsConfirmation = {
  activeMatch: { ...match, validation: { ...match.validation, requiresConfirmation: true } },
};
/** Print mode for each state of the printer: how the card ends, its last button and what it asks for. */
const PRINTER_STATES: Record<
  string,
  { state: Partial<ValidationReportCardProps>; tone: string; title: string; button: string | null; steps: string[] }
> = {
  "bed not confirmed": {
    state: withProfile({ bedState: "unknown" }),
    tone: "warn",
    title: upload.verdictBedTitle,
    button: STRINGS.printerCard.confirmBed,
    steps: [upload.verdictBedDesc, upload.checkBedPendingSub],
  },
  "bed confirmation expired": {
    state: { bedExpired: true },
    tone: "warn",
    title: upload.verdictBedExpiredTitle,
    button: STRINGS.printerCard.confirmBed,
    steps: [upload.verdictBedExpiredDesc],
  },
  "busy": {
    state: withState("printing"),
    tone: "warn",
    title: upload.verdictBusyTitle("A"),
    button: upload.modeEnqueue,
    steps: [upload.verdictBusyDesc],
  },
  "offline": {
    state: withState("offline"),
    tone: "err",
    title: upload.verdictOfflineTitle("A"),
    button: upload.modeEnqueue,
    steps: [upload.verdictOfflineDesc],
  },
  "maintenance": {
    state: withProfile({ maintenanceMode: true }),
    tone: "warn",
    title: upload.verdictMaintenanceTitle("A"),
    button: upload.modeEnqueue,
    steps: [upload.verdictMaintenanceDesc],
  },
  "queue paused": {
    state: { ...withProfile({ queuePaused: true }), activeMatch: { ...match, availability: "queue_paused" } },
    tone: "warn",
    title: upload.verdictQueuePausedTitle("A"),
    button: upload.modeEnqueue,
    steps: [upload.verdictQueuePausedDesc],
  },
  "items ahead in the queue": {
    state: { activeMatch: { ...match, availability: "queued_ahead", queueLengthAhead: 2 }, isAdmin: true },
    tone: "warn",
    title: upload.verdictQueuedAheadTitle("A", 2),
    button: upload.modeEnqueue,
    steps: [upload.verdictQueuedAheadDesc, upload.overrideQueueLabel],
  },
};
const SENDABLE = {
  "ready": {},
  "warnings to confirm": { ...needsConfirmation, confirmWarnings: true },
  "recent copy to confirm": { duplicateConflict: true, allowDuplicate: true },
  "already in the queue": { analysis: { ...analysis, duplicateInQueuePosition: 1 } },
};

describe("the report card with a file that can be sent", () => {
  for (const submitMode of ["print", "queue"] as const) {
    it(`offers a ready preview: ${submitMode}`, () => {
      const card = show({ submitMode });
      assert.equal(card.times(upload.stagedActiveHint), 1);
      assert.deepEqual(card.buttons, [...MODES, SEND[submitMode]]);
    });

    it(`warns that a file without a preview is sent on confirming: ${submitMode}`, () => {
      const card = show({ submitMode, analysis: { ...analysis, stagedUploadId: null } });
      assert.equal(card.times(upload.stagedUnavailableCapacityHint), 1);
      assert.deepEqual(card.buttons, [...MODES, SEND[submitMode]]);
    });
  }

  it("ends with readiness, or with the queue target", () => {
    assert.deepEqual(show({}).verdict, {
      tone: "ok",
      text: upload.verdictReadyTitle("A") + upload.verdictReadyDesc + upload.startPrintBtn,
    });
    assert.deepEqual(show({ submitMode: "queue" }).verdict, {
      tone: "ok",
      text: upload.scopeAnyModel("Creality K1 Max") + upload.copiesHint + upload.enqueueBtn,
    });
    assert.deepEqual(show(needsConfirmation).verdict, {
      tone: "ok",
      text: upload.verdictWarningsTitle("A") + upload.verdictWarningsDesc + upload.startPrintBtn,
    });
  });

  it("asks for the confirmations before the button works", () => {
    assert.equal(show({}).checkboxes, 0);
    for (const [asked, given] of [
      [needsConfirmation, { confirmWarnings: true }],
      [{ duplicateConflict: true }, { allowDuplicate: true }],
    ] as const) {
      assert.equal(show(asked).checkboxes, 1);
      assert.deepEqual(show(asked).buttons, MODES);
      assert.deepEqual(show({ ...asked, ...given }).buttons, [...MODES, SEND.print]);
    }
    assert.equal(show(PRINTER_STATES["items ahead in the queue"]!.state).checkboxes, 1);
  });

  it("says that another copy can be queued", () => {
    const card = show(SENDABLE["already in the queue"]);
    assert.equal(card.times(upload.duplicateInQueueWarn(1)), 1);
    assert.equal(card.times(upload.duplicateCanAddAnother), 1);
  });

  it("still offers another analysis when nothing was sent", () => {
    const card = show({ validationRequestError: "failed", analysis: null, activeMatch: null });
    assert.deepEqual(card.buttons, [upload.retryValidationBtn]);
  });

  for (const [name, { state, tone, title, button, steps }] of Object.entries(PRINTER_STATES)) {
    it(`says what the printer needs, even in doubt: ${name}`, () => {
      for (const previewProblem of [null, "unconfirmed"] as const) {
        const card = show({ ...state, previewProblem });
        assert.equal(card.verdict.tone, tone);
        assert.equal(card.verdict.text.startsWith(title), true, card.verdict.text);
        assert.deepEqual(card.buttons, [...MODES, button]);
        for (const step of steps) assert.notEqual(card.times(step), 0, step);
      }
    });
  }
});

describe("the report card after an attempt that was not confirmed", () => {
  for (const [name, state] of Object.entries(SENDABLE)) {
    it(`lets the same preview be tried without calling it ready: ${name}`, () => {
      for (const submitMode of ["print", "queue"] as const) {
        const card = show({ ...state, submitMode, previewProblem: "unconfirmed" });
        const steps = name === "warnings to confirm" ? ` ${upload.verdictWarningsDesc}` : "";
        assert.deepEqual(card.verdict, {
          tone: "warn",
          text: upload.sendUnconfirmedTitle + upload.sendUnconfirmedDesc + steps + SEND[submitMode],
        });
        assert.deepEqual(card.buttons, [...MODES, SEND[submitMode]]);
        assert.doesNotMatch(card.text, /pronto/i);
        assert.equal(card.times(upload.duplicateCanAddAnother), 0);
        for (const text of ATTEMPTED) assert.equal(card.times(text), 1);
      }
    });
  }
});

describe("the report card once the file must be picked again", () => {
  const states: Record<string, Partial<ValidationReportCardProps>> = {
    ...SENDABLE,
    ...Object.fromEntries(Object.entries(PRINTER_STATES).map(([name, { state }]) => [name, state])),
    "no preview": { analysis: { ...analysis, stagedUploadId: null } },
    "warnings and a recent copy not confirmed yet": { ...needsConfirmation, duplicateConflict: true },
    "file blocked, with another printer to try": {
      activeMatch: blocked,
      alternativePrinter: { ...printer, profile: { ...printer.profile, id: "b", name: "B" } },
    },
  };
  const steps = [
    ...Object.values(PRINTER_STATES).flatMap((state) => state.steps),
    upload.verdictWarningsDesc,
    upload.confirmWarningsLabel,
    upload.allowDuplicateLabel,
    upload.duplicateCanAddAnother,
    upload.stagedActiveHint,
    upload.stagedUnavailableCapacityHint,
  ];
  for (const [name, state] of Object.entries(states)) {
    it(`only says how to go on: ${name}`, () => {
      for (const submitMode of ["print", "queue"] as const) {
        for (const previewProblem of ["used", "expired"] as const) {
          const card = show({ ...state, submitMode, previewProblem });
          const [title, desc] = HINTS[previewProblem];
          assert.deepEqual(card.verdict, { tone: "warn", text: title + desc });
          assert.equal(card.times(title), 1);
          assert.equal(card.times(desc), 1);
          assert.deepEqual(card.buttons, []);
          assert.equal(card.fields, 0);
          assert.doesNotMatch(card.text, /pronto/i);
          for (const step of steps) assert.equal(card.times(step), 0, step);
        }
      }
    });
  }
});

describe("the report card when the printer changed after the analysis", () => {
  // The file asks for 220 °C and was analyzed when the printer still allowed 300 °C.
  const changed = { ...withProfile({ maxNozzleTemp: 200 }), reportOutdated: true };
  const oldResults: Record<string, Partial<ValidationReportCardProps>> = {
    "approved": {},
    "with warnings already confirmed": { ...needsConfirmation, confirmWarnings: true },
    "with warnings": needsConfirmation,
    "blocked": {
      activeMatch: {
        ...match,
        compatible: false,
        canEnqueue: false,
        validation: {
          ...match.validation,
          ok: false,
          errors: [{ code: "GCODE_BOUNDS_EXCEEDED", severity: "error", params: { axis: "X", value: 60, limit: 50 } }],
        },
      },
    },
  };
  const refused = STRINGS.errors.GCODE_TEMP_EXCEEDED;
  const OLD_CLAIMS = [
    upload.badgeApproved,
    upload.badgeWarnings,
    upload.badgeBlocked,
    upload.checkTempOk,
    upload.checkTempWithinLimits("A"),
    "°C</b>",
    'class="temp-meter',
    upload.checkBoundsOk,
    upload.checkBoundsErr,
    "300 × 300 × 300 mm",
    upload.bedClearance(260, 260),
    ">40 × 40<",
    upload.checkModelOk,
    upload.checkModelCompatible("Creality K1 Max"),
    upload.verdictBlockedTitle("A"),
    upload.verdictBedTitle,
    upload.verdictBedDesc,
    upload.confirmWarningsLabel,
    upload.verdictWarningsDesc,
  ];
  const assertOldResultGone = (card: ReturnType<typeof show>) => {
    for (const claim of OLD_CLAIMS) assert.equal(card.times(claim), 0, claim);
    assert.doesNotMatch(card.text, /pronto/i);
    assert.equal(card.times(upload.badgeOutdated), 1);
    assert.equal(card.times(upload.checkOutdatedSub), 1);
    // What the file itself says still holds.
    assert.equal(card.times(upload.checkIntegrityOk), 1);
    assert.match(card.text, /220° \/ 60 °C/);
  };

  it("shows the result while the printer is the one that was analyzed", () => {
    for (const previewProblem of [null, "unconfirmed", "used", "expired"] as const) {
      const card = show({ previewProblem });
      for (const claim of [
        upload.badgeApproved,
        upload.checkTempWithinLimits("A"),
        upload.checkBoundsOk,
        upload.bedClearance(260, 260),
        upload.checkModelCompatible("Creality K1 Max"),
      ]) {
        assert.equal(card.times(claim), 1, claim);
      }
      assert.equal(card.times(upload.badgeOutdated), 0);
      assert.equal(card.times(upload.checkOutdatedSub), 0);
    }
  });

  for (const [name, result] of Object.entries(oldResults)) {
    it(`drops the old result and still lets the Hub answer about the same preview: ${name}`, () => {
      for (const submitMode of ["print", "queue"] as const) {
        const card = show({ ...changed, ...result, submitMode, previewProblem: "unconfirmed" });
        assertOldResultGone(card);
        assert.deepEqual(card.verdict, {
          tone: "warn",
          text: `${upload.sendUnconfirmedTitle}${upload.sendUnconfirmedDesc} ${upload.verdictHubChecksDesc}${SEND[submitMode]}`,
        });
        assert.deepEqual(card.buttons, [...MODES, SEND[submitMode]]);
        assert.equal(card.checkboxes, 0);
      }
    });

    it(`drops the old result and keeps the refusal once the file must be picked again: ${name}`, () => {
      for (const submitMode of ["print", "queue"] as const) {
        for (const previewProblem of ["used", "expired"] as const) {
          const card = show({ ...changed, ...result, submitMode, previewProblem, startError: refused });
          assertOldResultGone(card);
          assert.equal(card.times(refused), 1);
          assert.deepEqual(card.verdict, { tone: "warn", text: HINTS[previewProblem].join("") });
          assert.deepEqual(card.buttons, []);
          assert.equal(card.fields, 0);
        }
      }
    });
  }

  for (const [name, { state, tone, button }] of Object.entries(PRINTER_STATES)) {
    it(`says what the printer needs without the old result: ${name}`, () => {
      const targetPrinter = state.targetPrinter ?? printer;
      const card = show({
        ...state,
        targetPrinter: { ...targetPrinter, profile: { ...targetPrinter.profile, maxNozzleTemp: 200 } },
        reportOutdated: true,
        previewProblem: "unconfirmed",
      });
      assertOldResultGone(card);
      assert.equal(card.verdict.tone, tone);
      assert.deepEqual(card.buttons, [...MODES, button]);
    });
  }

  it("does not call the file ready while it is being sent", () => {
    for (const submitMode of ["print", "queue"] as const) {
      const card = show({ ...changed, submitMode, starting: true });
      for (const claim of OLD_CLAIMS) assert.equal(card.times(claim), 0, claim);
      assert.equal(card.verdict.tone, "warn");
      assert.equal(card.verdict.text.startsWith(upload.checkOutdated("A") + upload.verdictHubChecksDesc), true);
      assert.deepEqual(card.buttons, []);
    }
  });
});

describe("the checks in the report card", () => {
  it("keep the facts about the printer when the file must be picked again", () => {
    const bedFreedBy = printer.profile.bedConfirmedBy!;
    assert.match(show({}).text, new RegExp(bedFreedBy));
    assert.match(show({ previewProblem: "used" }).text, new RegExp(bedFreedBy));
    const { state } = PRINTER_STATES["bed not confirmed"]!;
    assert.equal(show({ ...state, previewProblem: "used" }).times(upload.checkBedWarn), 1);
  });
});

describe("the report card without a report to show", () => {
  const noTarget = { targetPrinter: undefined, activeMatch: null };
  const states: Record<string, [Partial<ValidationReportCardProps>, buttons: string[]]> = {
    "printer added after the analysis": [{ activeMatch: null }, []],
    "printer removed": [noTarget, []],
    "failed analysis": [{ validationRequestError: "failed", analysis: null, activeMatch: null }, []],
    "no printers": [{ printersCount: 0, ...noTarget }, []],
    "printers not loaded": [
      { printersCount: 0, initialDataLoaded: false, dataError: "failed", ...noTarget },
      [STRINGS.dashboard.retryBtn],
    ],
  };
  for (const [name, [state, buttons]] of Object.entries(states)) {
    it(`keeps what the person has to do: ${name}`, () => {
      for (const previewProblem of ["unconfirmed", "used", "expired"] as const) {
        const card = show({ ...state, previewProblem });
        for (const text of HINTS[previewProblem]) assert.equal(card.times(text), 1, previewProblem);
        assert.deepEqual(card.buttons, buttons, previewProblem);
      }
    });
  }
});
