import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMPTY_PRINT_OWNERSHIP_STATE,
  attachHubJobOwnership,
  clearExternalPrintOwnership,
  completeHubJobStart,
  endedSince,
  evaluatePrintOwnershipTransition,
  readPrint,
  releaseHubJobOwnership,
  reserveHubJobStart,
  type MoonrakerPrintOwnershipEvent,
  type MoonrakerPrintOwnershipNotice,
  type MoonrakerPrintOwnershipState,
  type MoonrakerPrintReading,
  type ReleaseHubJobOwnershipOptions,
} from "../../dist/adapters/moonraker-print-ownership.js";
import type { MoonrakerStatusPatch } from "../../dist/adapters/moonraker-protocol.js";

function makeState(
  overrides: Partial<MoonrakerPrintOwnershipState> = {},
): MoonrakerPrintOwnershipState {
  return Object.freeze({
    ...EMPTY_PRINT_OWNERSHIP_STATE,
    ...overrides,
  });
}

function makeNotice(
  overrides: Partial<MoonrakerPrintOwnershipNotice> = {},
): MoonrakerPrintOwnershipNotice {
  return {
    reportedRawState: undefined,
    prevRawState: null,
    patchFilename: undefined,
    prevFilename: null,
    currentFilename: null,
    lastObservedFilename: null,
    ...overrides,
  };
}

describe("moonraker-print-ownership (pure, no network)", () => {
  it("releases the five base marks and varies start, cancel and external marks per caller", () => {
    const busy = makeState({
      activeHubJobId: "job-1",
      activeHubFilename: "part.gcode",
      startingHubJob: true,
      hubJobConfirmedPrinting: true,
      hubJobFilenameObserved: true,
      hubJobTerminalObservedDuringStart: true,
      attachedJobAwaitingFilename: true,
      cancelRequested: true,
      externalPrintActive: true,
    });

    const cases: ReadonlyArray<{
      name: string;
      options?: ReleaseHubJobOwnershipOptions;
      expected: MoonrakerPrintOwnershipState;
    }> = [
      {
        name: "notice terminal release keeps start flags, cancelRequested and externalPrintActive",
        expected: makeState({
          startingHubJob: true,
          hubJobTerminalObservedDuringStart: true,
          cancelRequested: true,
          externalPrintActive: true,
        }),
      },
      {
        name: "startPrint error clears start flags but keeps cancelRequested and externalPrintActive",
        options: { clearStart: true },
        expected: makeState({
          cancelRequested: true,
          externalPrintActive: true,
        }),
      },
      {
        name: "detachActiveJob clears start flags and cancelRequested but keeps externalPrintActive",
        options: { clearStart: true, clearCancelRequested: true },
        expected: makeState({
          externalPrintActive: true,
        }),
      },
      {
        name: "cancel success and Klippy shutdown clear start flags and externalPrintActive but keep cancelRequested",
        options: { clearStart: true, clearExternalPrint: true },
        expected: makeState({
          cancelRequested: true,
        }),
      },
    ];

    for (const c of cases) {
      assert.deepEqual(
        releaseHubJobOwnership(busy, c.options),
        c.expected,
        c.name,
      );
    }
  });

  it("handles attach, start reservation/completion and external clearing transitions cleanly", () => {
    assert.deepEqual(
      attachHubJobOwnership("job-1", "part.gcode", false),
      makeState({
        activeHubJobId: "job-1",
        activeHubFilename: "part.gcode",
        attachedJobAwaitingFilename: true,
      }),
      "unconfirmed attach with filename awaits filename confirmation",
    );
    assert.deepEqual(
      attachHubJobOwnership("job-1", "part.gcode", true),
      makeState({
        activeHubJobId: "job-1",
        activeHubFilename: "part.gcode",
        hubJobConfirmedPrinting: true,
        hubJobFilenameObserved: true,
      }),
      "confirmed attach marks printing and filename observed",
    );
    assert.deepEqual(
      attachHubJobOwnership("job-1", null, false),
      makeState({
        activeHubJobId: "job-1",
      }),
      "unconfirmed attach without filename does not await filename",
    );

    const reserved = reserveHubJobStart(
      makeState({ externalPrintActive: true, cancelRequested: true }),
      "job-2",
      "part.gcode",
    );
    assert.deepEqual(
      reserved,
      makeState({
        activeHubJobId: "job-2",
        activeHubFilename: "part.gcode",
        startingHubJob: true,
        externalPrintActive: true,
      }),
      "startPrint reservation preserves externalPrintActive until upload succeeds",
    );

    assert.deepEqual(
      completeHubJobStart(
        makeState({
          activeHubJobId: "job-2",
          activeHubFilename: "part.gcode",
          startingHubJob: true,
          hubJobConfirmedPrinting: true,
          hubJobFilenameObserved: true,
          hubJobTerminalObservedDuringStart: true,
          cancelRequested: true,
          externalPrintActive: true,
        }),
      ),
      makeState({
        activeHubJobId: "job-2",
        activeHubFilename: "part.gcode",
        hubJobConfirmedPrinting: true,
        hubJobFilenameObserved: true,
        cancelRequested: true,
      }),
      "accepted upload clears start flags and externalPrintActive without losing active job marks",
    );

    const withExternal = makeState({
      activeHubJobId: "job-2",
      cancelRequested: true,
      externalPrintActive: true,
    });
    assert.deepEqual(
      clearExternalPrintOwnership(withExternal),
      makeState({
        activeHubJobId: "job-2",
        cancelRequested: true,
      }),
      "disconnect clears only externalPrintActive",
    );
    assert.equal(
      clearExternalPrintOwnership(EMPTY_PRINT_OWNERSHIP_STATE),
      EMPTY_PRINT_OWNERSHIP_STATE,
    );
  });

  it("evaluates ownership transitions across the state table without mutating input", () => {
    const activeConfirmed = makeState({
      activeHubJobId: "job-1",
      activeHubFilename: "part.gcode",
      hubJobConfirmedPrinting: true,
      hubJobFilenameObserved: true,
    });

    const startingJob = makeState({
      activeHubJobId: "job-1",
      activeHubFilename: "part.gcode",
      startingHubJob: true,
    });

    const acceptedJob = makeState({
      activeHubJobId: "job-1",
      activeHubFilename: "part.gcode",
    });

    const rows: ReadonlyArray<{
      name: string;
      state: MoonrakerPrintOwnershipState;
      notice: MoonrakerPrintOwnershipNotice;
      expectedState: MoonrakerPrintOwnershipState;
      expectedEvent: MoonrakerPrintOwnershipEvent | null;
      releasedActiveJob?: boolean;
      abortUpload?: boolean;
    }> = [
      {
        name: "Hub cancel echo with no active job still clears cancelRequested and bumps release signal",
        state: makeState({ cancelRequested: true }),
        notice: makeNotice({
          reportedRawState: "cancelled",
          prevRawState: "cancelled",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: EMPTY_PRINT_OWNERSHIP_STATE,
        expectedEvent: null,
        releasedActiveJob: true,
      },
      {
        name: "Hub cancel echo while active job still attached releases silently",
        state: makeState({
          ...activeConfirmed,
          cancelRequested: true,
        }),
        notice: makeNotice({
          reportedRawState: "cancelled",
          prevRawState: "printing",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: EMPTY_PRINT_OWNERSHIP_STATE,
        expectedEvent: null,
        releasedActiveJob: true,
      },
      {
        name: "Hub cancel echo with foreign explicit filename keeps cancelRequested and active job",
        state: makeState({
          ...activeConfirmed,
          cancelRequested: true,
        }),
        notice: makeNotice({
          reportedRawState: "cancelled",
          prevRawState: "printing",
          patchFilename: "other.gcode",
          currentFilename: "other.gcode",
          lastObservedFilename: "other.gcode",
        }),
        expectedState: makeState({
          ...activeConfirmed,
          cancelRequested: true,
        }),
        expectedEvent: null,
      },
      {
        name: "printer-side cancel without cancelRequested emits canceled and releases job",
        state: activeConfirmed,
        notice: makeNotice({
          reportedRawState: "cancelled",
          prevRawState: "printing",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: EMPTY_PRINT_OWNERSHIP_STATE,
        expectedEvent: { type: "canceled", jobId: "job-1" },
        releasedActiveJob: true,
      },
      {
        name: "foreign printing during startPrint from standby marks external and aborts upload",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "standby",
          patchFilename: "screen.gcode",
          currentFilename: "screen.gcode",
          lastObservedFilename: "screen.gcode",
        }),
        expectedState: makeState({
          ...startingJob,
          externalPrintActive: true,
        }),
        expectedEvent: { type: "external", filename: "screen.gcode" },
        abortUpload: true,
      },
      {
        name: "foreign paused during startPrint from standby marks external and aborts upload",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "paused",
          prevRawState: "standby",
          patchFilename: "screen.gcode",
          currentFilename: "screen.gcode",
          lastObservedFilename: "screen.gcode",
        }),
        expectedState: makeState({
          ...startingJob,
          externalPrintActive: true,
        }),
        expectedEvent: { type: "external", filename: "screen.gcode" },
        abortUpload: true,
      },
      {
        name: "foreign printing during startPrint while already printing does not re-abort upload",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "printing",
          patchFilename: "screen.gcode",
          currentFilename: "screen.gcode",
          lastObservedFilename: "screen.gcode",
        }),
        expectedState: startingJob,
        expectedEvent: null,
      },
      {
        name: "filename-omitted printing during startPrint with foreign lastObservedFilename aborts upload",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "cancelled",
          patchFilename: undefined,
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/previous.gcode",
        }),
        expectedState: makeState({
          ...startingJob,
          externalPrintActive: true,
        }),
        expectedEvent: { type: "external", filename: "lapin/previous.gcode" },
        abortUpload: true,
      },
      {
        name: "complete with matching file during startPrint preserves startingHubJob and sets terminal marker",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "complete",
          prevRawState: "standby",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: makeState({
          startingHubJob: true,
          hubJobTerminalObservedDuringStart: true,
        }),
        expectedEvent: { type: "completed", jobId: "job-1" },
        releasedActiveJob: true,
      },
      {
        name: "cancelled with matching file during startPrint preserves startingHubJob and sets terminal marker",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "cancelled",
          prevRawState: "standby",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: makeState({
          startingHubJob: true,
          hubJobTerminalObservedDuringStart: true,
        }),
        expectedEvent: { type: "canceled", jobId: "job-1" },
        releasedActiveJob: true,
      },
      {
        name: "error with matching file during startPrint processes even when prevRawState was error",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "error",
          prevRawState: "error",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: makeState({
          startingHubJob: true,
          hubJobTerminalObservedDuringStart: true,
        }),
        expectedEvent: {
          type: "failed",
          jobId: "job-1",
          cause: "printer_error",
        },
        releasedActiveJob: true,
      },
      {
        name: "same-state complete residual during unconfirmed startPrint does not finish job",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "complete",
          prevRawState: "complete",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: makeState({
          ...startingJob,
          hubJobFilenameObserved: true,
        }),
        expectedEvent: null,
      },
      {
        name: "same-state cancelled residual during unconfirmed startPrint does not cancel job",
        state: startingJob,
        notice: makeNotice({
          reportedRawState: "cancelled",
          prevRawState: "cancelled",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: makeState({
          ...startingJob,
          hubJobFilenameObserved: true,
        }),
        expectedEvent: null,
      },
      {
        name: "filename swap while already in complete with no active job flags external print",
        state: EMPTY_PRINT_OWNERSHIP_STATE,
        notice: makeNotice({
          reportedRawState: "complete",
          prevRawState: "complete",
          patchFilename: "second.gcode",
          prevFilename: "first.gcode",
          currentFilename: "second.gcode",
          lastObservedFilename: "second.gcode",
        }),
        expectedState: EMPTY_PRINT_OWNERSHIP_STATE,
        expectedEvent: { type: "external", filename: "second.gcode" },
      },
      {
        name: "same filename while already in complete with no active job is ignored",
        state: EMPTY_PRINT_OWNERSHIP_STATE,
        notice: makeNotice({
          reportedRawState: "complete",
          prevRawState: "complete",
          patchFilename: "first.gcode",
          prevFilename: "first.gcode",
          currentFilename: "first.gcode",
          lastObservedFilename: "first.gcode",
        }),
        expectedState: EMPTY_PRINT_OWNERSHIP_STATE,
        expectedEvent: null,
      },
      {
        name: "confirmed Hub print returning unexpectedly to standby fails job",
        state: activeConfirmed,
        notice: makeNotice({
          reportedRawState: "standby",
          prevRawState: "printing",
          patchFilename: null,
          currentFilename: null,
          lastObservedFilename: null,
        }),
        expectedState: EMPTY_PRINT_OWNERSHIP_STATE,
        expectedEvent: {
          type: "failed",
          jobId: "job-1",
          cause: "unexpected_standby",
        },
        releasedActiveJob: true,
      },
      ...[startingJob, acceptedJob].map((state) => ({
        name: state.startingHubJob
          ? "standby during upload does not fail an unconfirmed job"
          : "standby after acceptance does not fail an unconfirmed job",
        state,
        notice: makeNotice({
          reportedRawState: "standby",
          prevRawState: "printing",
          patchFilename: null,
          currentFilename: null,
          lastObservedFilename: null,
        }),
        expectedState: state,
        expectedEvent: null,
      })),
      {
        name: "confirmed Hub print seeing standby from standby does not fail",
        state: activeConfirmed,
        notice: makeNotice({
          reportedRawState: "standby",
          prevRawState: "standby",
          patchFilename: null,
          currentFilename: null,
          lastObservedFilename: null,
        }),
        expectedState: activeConfirmed,
        expectedEvent: null,
      },
      {
        name: "empty filename before confirmation is residual and blocks printing confirmation",
        state: makeState({
          activeHubJobId: "job-1",
          activeHubFilename: "part.gcode",
        }),
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "standby",
          patchFilename: null,
          currentFilename: null,
          lastObservedFilename: null,
        }),
        expectedState: makeState({
          activeHubJobId: "job-1",
          activeHubFilename: "part.gcode",
        }),
        expectedEvent: null,
      },
      {
        name: "empty filename after confirmation still allows terminal completion",
        state: activeConfirmed,
        notice: makeNotice({
          reportedRawState: "complete",
          prevRawState: "printing",
          patchFilename: null,
          currentFilename: null,
          lastObservedFilename: null,
        }),
        expectedState: EMPTY_PRINT_OWNERSHIP_STATE,
        expectedEvent: { type: "completed", jobId: "job-1" },
        releasedActiveJob: true,
      },
      {
        name: "case-only filename difference is foreign even after confirmation",
        state: activeConfirmed,
        notice: makeNotice({
          reportedRawState: "complete",
          prevRawState: "printing",
          patchFilename: "lapin/PART.gcode",
          currentFilename: "lapin/PART.gcode",
          lastObservedFilename: "lapin/PART.gcode",
        }),
        expectedState: activeConfirmed,
        expectedEvent: null,
      },
      {
        name: "re-attached unconfirmed job ignores filename-less printing delta until file is observed",
        state: attachHubJobOwnership("job-1", "part.gcode", false),
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "standby",
          patchFilename: undefined,
          currentFilename: null,
          lastObservedFilename: null,
        }),
        expectedState: attachHubJobOwnership("job-1", "part.gcode", false),
        expectedEvent: null,
      },
      {
        name: "state-less patch with matching filename records filename evidence and clears awaiting flag",
        state: attachHubJobOwnership("job-1", "part.gcode", false),
        notice: makeNotice({
          reportedRawState: undefined,
          prevRawState: "standby",
          patchFilename: "lapin/part.gcode",
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: makeState({
          activeHubJobId: "job-1",
          activeHubFilename: "part.gcode",
          hubJobFilenameObserved: true,
          attachedJobAwaitingFilename: false,
        }),
        expectedEvent: null,
      },
      {
        name: "confirmed Hub job emits paused on printing->paused and resumed on paused->printing",
        state: activeConfirmed,
        notice: makeNotice({
          reportedRawState: "paused",
          prevRawState: "printing",
          patchFilename: undefined,
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: activeConfirmed,
        expectedEvent: { type: "paused", jobId: "job-1" },
      },
      {
        name: "confirmed Hub job emits resumed on paused->printing",
        state: activeConfirmed,
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "paused",
          patchFilename: undefined,
          currentFilename: "lapin/part.gcode",
          lastObservedFilename: "lapin/part.gcode",
        }),
        expectedState: activeConfirmed,
        expectedEvent: { type: "resumed", jobId: "job-1" },
      },
      {
        name: "idle external printing sets externalPrintActive once and suppresses duplicate",
        state: EMPTY_PRINT_OWNERSHIP_STATE,
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "standby",
          patchFilename: "usb.gcode",
          currentFilename: "usb.gcode",
          lastObservedFilename: "usb.gcode",
        }),
        expectedState: makeState({ externalPrintActive: true }),
        expectedEvent: { type: "external", filename: "usb.gcode" },
      },
      {
        name: "repeated external printing while externalPrintActive is true emits nothing",
        state: makeState({ externalPrintActive: true }),
        notice: makeNotice({
          reportedRawState: "printing",
          prevRawState: "printing",
          patchFilename: "usb.gcode",
          currentFilename: "usb.gcode",
          lastObservedFilename: "usb.gcode",
        }),
        expectedState: makeState({ externalPrintActive: true }),
        expectedEvent: null,
      },
    ];

    for (const row of rows) {
      const before = structuredClone(row.state);
      const result = evaluatePrintOwnershipTransition(row.state, row.notice);
      assert.deepEqual(row.state, before, `${row.name}: input state mutated`);
      assert.deepEqual(result.state, row.expectedState, `${row.name}: state`);
      assert.deepEqual(result.event, row.expectedEvent, `${row.name}: event`);
      assert.equal(
        result.releasedActiveJob,
        row.releasedActiveJob ?? false,
        `${row.name}: releasedActiveJob`,
      );
      assert.equal(
        result.abortUpload,
        row.abortUpload ?? false,
        `${row.name}: abortUpload`,
      );
    }
  });
});

describe("a print that ended since the bed was confirmed (pure, no network)", () => {
  const nothingYet: MoonrakerPrintReading = {
    rawPrintState: "standby",
    filename: null,
    printDurationSec: 0,
    totalDurationSec: 0,
  };
  const ended: MoonrakerPrintReading = {
    rawPrintState: "complete",
    filename: "lapin/part.gcode",
    printDurationSec: 590.5,
    totalDurationSec: 612.25,
  };

  const cases: ReadonlyArray<{
    name: string;
    confirmed: MoonrakerPrintReading | null;
    now: MoonrakerPrintReading | null;
    expected: boolean;
  }> = [
    { name: "a first end", confirmed: nothingYet, now: ended, expected: true },
    { name: "a canceled print", confirmed: nothingYet, now: { ...ended, rawPrintState: "cancelled" }, expected: true },
    { name: "the same end read again", confirmed: ended, now: { ...ended }, expected: false },
    { name: "the same file, longer in total", confirmed: ended, now: { ...ended, totalDurationSec: 612.5 }, expected: true },
    { name: "the same file, longer while extruding", confirmed: ended, now: { ...ended, printDurationSec: 590.75 }, expected: true },
    { name: "another file", confirmed: ended, now: { ...ended, filename: "other.gcode" }, expected: true },
    { name: "the same file, now canceled", confirmed: ended, now: { ...ended, rawPrintState: "cancelled" }, expected: true },
    { name: "an end cleared on the printer", confirmed: ended, now: nothingYet, expected: false },
    { name: "a file picked and not started", confirmed: nothingYet, now: { ...nothingYet, filename: "other.gcode" }, expected: false },
    { name: "a printer that was not asked at the confirmation", confirmed: null, now: ended, expected: false },
    { name: "a printer that was not asked before the start", confirmed: ended, now: null, expected: false },
  ];
  for (const { name, confirmed, now, expected } of cases) {
    it(`${expected ? "sees" : "does not see"} a new end: ${name}`, () => {
      assert.equal(endedSince(confirmed, now), expected);
    });
  }

  it("reads nothing from an answer without a known print state", () => {
    assert.equal(readPrint(null), null);
    assert.equal(readPrint({ filename: "lapin/part.gcode", totalDurationSec: 612.25 }), null);
    assert.deepEqual(readPrint({ ...nothingYet, progress: 0, nozzleCurrent: 27 } as MoonrakerStatusPatch), nothingYet);
  });
});
