import {
  matchesMoonrakerLapinFilename,
  type MoonrakerRawPrintState,
  type MoonrakerStatusPatch,
} from "./moonraker-protocol.js";

export interface MoonrakerPrintOwnershipState {
  readonly activeHubJobId: string | null;
  readonly activeHubFilename: string | null;
  readonly startingHubJob: boolean;
  readonly hubJobConfirmedPrinting: boolean;
  readonly hubJobFilenameObserved: boolean;
  readonly hubJobTerminalObservedDuringStart: boolean;
  readonly attachedJobAwaitingFilename: boolean;
  readonly cancelRequested: boolean;
  readonly externalPrintActive: boolean;
}

export interface MoonrakerPrintOwnershipNotice {
  readonly reportedRawState: MoonrakerRawPrintState | undefined;
  readonly prevRawState: MoonrakerRawPrintState | null;
  readonly patchFilename: string | null | undefined;
  readonly prevFilename: string | null;
  readonly currentFilename: string | null;
  readonly lastObservedFilename: string | null;
}

export type MoonrakerPrintFailureCause =
  | "printer_error"
  | "unexpected_standby";

export type MoonrakerPrintOwnershipEvent =
  | { readonly type: "external"; readonly filename: string }
  | { readonly type: "paused"; readonly jobId: string }
  | { readonly type: "resumed"; readonly jobId: string }
  | { readonly type: "completed"; readonly jobId: string }
  | { readonly type: "canceled"; readonly jobId: string }
  | {
      readonly type: "failed";
      readonly jobId: string;
      readonly cause: MoonrakerPrintFailureCause;
    };

export interface MoonrakerPrintOwnershipTransition {
  readonly state: MoonrakerPrintOwnershipState;
  readonly event: MoonrakerPrintOwnershipEvent | null;
  readonly releasedActiveJob: boolean;
  readonly abortUpload: boolean;
}

export interface ReleaseHubJobOwnershipOptions {
  readonly clearStart?: boolean;
  readonly clearCancelRequested?: boolean;
  readonly clearExternalPrint?: boolean;
}

/** What the printer says about its current or last print in one complete answer. */
export interface MoonrakerPrintReading {
  readonly rawPrintState: MoonrakerRawPrintState;
  readonly filename: string | null | undefined;
  readonly printDurationSec: number | undefined;
  readonly totalDurationSec: number | undefined;
}

export const EMPTY_PRINT_OWNERSHIP_STATE: MoonrakerPrintOwnershipState =
  Object.freeze({
    activeHubJobId: null,
    activeHubFilename: null,
    startingHubJob: false,
    hubJobConfirmedPrinting: false,
    hubJobFilenameObserved: false,
    hubJobTerminalObservedDuringStart: false,
    attachedJobAwaitingFilename: false,
    cancelRequested: false,
    externalPrintActive: false,
  });

/** Null when the answer does not say what the printer is doing. */
export function readPrint(patch: MoonrakerStatusPatch | null): MoonrakerPrintReading | null {
  if (patch?.rawPrintState === undefined) return null;
  const { rawPrintState, filename, printDurationSec, totalDurationSec } = patch;
  return { rawPrintState, filename, printDurationSec, totalDurationSec };
}

/**
 * Whether a print ended between two answers that both show nothing printing. Klipper keeps the
 * state, the name and the durations of an end until the next print or a reset, so the same end
 * reads the same however often it is asked, and any difference is another end. It does not tell
 * which request that print came from. With no answer at the confirmation, or with the last print
 * cleared since, there is nothing to compare.
 */
export function endedSince(
  confirmed: MoonrakerPrintReading | null,
  now: MoonrakerPrintReading | null,
): boolean {
  if (confirmed === null || now === null || now.rawPrintState === "standby") return false;
  return (
    now.rawPrintState !== confirmed.rawPrintState ||
    now.filename !== confirmed.filename ||
    now.printDurationSec !== confirmed.printDurationSec ||
    now.totalDurationSec !== confirmed.totalDurationSec
  );
}

export function releaseHubJobOwnership(
  state: MoonrakerPrintOwnershipState,
  options: ReleaseHubJobOwnershipOptions = {},
): MoonrakerPrintOwnershipState {
  return {
    activeHubJobId: null,
    activeHubFilename: null,
    startingHubJob: options.clearStart ? false : state.startingHubJob,
    hubJobConfirmedPrinting: false,
    hubJobFilenameObserved: false,
    hubJobTerminalObservedDuringStart: options.clearStart
      ? false
      : state.hubJobTerminalObservedDuringStart,
    attachedJobAwaitingFilename: false,
    cancelRequested: options.clearCancelRequested
      ? false
      : state.cancelRequested,
    externalPrintActive: options.clearExternalPrint
      ? false
      : state.externalPrintActive,
  };
}

export function attachHubJobOwnership(
  jobId: string,
  safeFilename: string | null,
  confirmedPrinting: boolean,
): MoonrakerPrintOwnershipState {
  return {
    activeHubJobId: jobId,
    activeHubFilename: safeFilename,
    startingHubJob: false,
    hubJobConfirmedPrinting: confirmedPrinting,
    hubJobFilenameObserved: confirmedPrinting,
    hubJobTerminalObservedDuringStart: false,
    attachedJobAwaitingFilename: !confirmedPrinting && safeFilename !== null,
    cancelRequested: false,
    externalPrintActive: false,
  };
}

export function reserveHubJobStart(
  state: MoonrakerPrintOwnershipState,
  jobId: string,
  safeFilename: string,
): MoonrakerPrintOwnershipState {
  return {
    activeHubJobId: jobId,
    activeHubFilename: safeFilename,
    startingHubJob: true,
    hubJobConfirmedPrinting: false,
    hubJobFilenameObserved: false,
    hubJobTerminalObservedDuringStart: false,
    attachedJobAwaitingFilename: false,
    cancelRequested: false,
    externalPrintActive: state.externalPrintActive,
  };
}

export function completeHubJobStart(
  state: MoonrakerPrintOwnershipState,
): MoonrakerPrintOwnershipState {
  return {
    ...state,
    startingHubJob: false,
    hubJobTerminalObservedDuringStart: false,
    externalPrintActive: false,
  };
}

export function clearExternalPrintOwnership(
  state: MoonrakerPrintOwnershipState,
): MoonrakerPrintOwnershipState {
  if (!state.externalPrintActive) {
    return state;
  }
  return {
    ...state,
    externalPrintActive: false,
  };
}

export function evaluatePrintOwnershipTransition(
  state: MoonrakerPrintOwnershipState,
  notice: MoonrakerPrintOwnershipNotice,
): MoonrakerPrintOwnershipTransition {
  const { activeHubJobId, activeHubFilename, startingHubJob } = state;
  let hubJobConfirmedPrinting = state.hubJobConfirmedPrinting;
  let hubJobFilenameObserved = state.hubJobFilenameObserved;
  let hubJobTerminalObservedDuringStart =
    state.hubJobTerminalObservedDuringStart;
  let attachedJobAwaitingFilename = state.attachedJobAwaitingFilename;
  let cancelRequested = state.cancelRequested;
  let externalPrintActive = state.externalPrintActive;

  let event: MoonrakerPrintOwnershipEvent | null = null;
  let releasedActiveJob = false;
  let abortUpload = false;

  const patchMatchesActiveFile =
    activeHubFilename !== null &&
    notice.patchFilename !== undefined &&
    matchesMoonrakerLapinFilename(notice.patchFilename, activeHubFilename);
  if (patchMatchesActiveFile) {
    hubJobFilenameObserved = true;
    attachedJobAwaitingFilename = false;
  }

  const lastObservedMatchesActiveFile =
    activeHubFilename !== null &&
    notice.lastObservedFilename !== null &&
    matchesMoonrakerLapinFilename(
      notice.lastObservedFilename,
      activeHubFilename,
    );
  if (lastObservedMatchesActiveFile) {
    attachedJobAwaitingFilename = false;
  }

  // Any patch explicitly naming a different non-empty file (including case-only differences
  // on Linux), or a filename-omitted delta after observing a foreign filename, is always foreign
  // even after printing has been confirmed for the active Hub job.
  // Empty filename (null) is treated as residual only before confirmation so firmware macros
  // clearing filename alongside terminal states still finalize a confirmed job cleanly.
  const hasForeignExplicitFilename =
    activeHubFilename !== null &&
    (notice.patchFilename !== undefined
      ? notice.patchFilename !== null && !patchMatchesActiveFile
      : notice.lastObservedFilename !== null && !lastObservedMatchesActiveFile);

  const isResidualPreviousFileState =
    hasForeignExplicitFilename ||
    (!hubJobConfirmedPrinting &&
      activeHubFilename !== null &&
      (notice.patchFilename !== undefined
        ? !patchMatchesActiveFile
        : notice.lastObservedFilename !== null &&
          !lastObservedMatchesActiveFile));

  const hasActiveFileEvidence =
    !hasForeignExplicitFilename &&
    (hubJobConfirmedPrinting ||
      patchMatchesActiveFile ||
      hubJobFilenameObserved ||
      lastObservedMatchesActiveFile);

  const canConfirmHubPrinting =
    !isResidualPreviousFileState &&
    (!attachedJobAwaitingFilename || hasActiveFileEvidence);

  const canProcessTerminalDuringStart =
    !startingHubJob ||
    hubJobConfirmedPrinting ||
    patchMatchesActiveFile ||
    hubJobFilenameObserved;

  const markTerminalObservedIfStarting = (): void => {
    if (startingHubJob && (patchMatchesActiveFile || hubJobFilenameObserved)) {
      hubJobTerminalObservedDuringStart = true;
    }
  };

  const isPreviousActiveOrStandby =
    notice.prevRawState === "standby" ||
    notice.prevRawState === "printing" ||
    notice.prevRawState === "paused";

  switch (notice.reportedRawState) {
    case "printing":
    case "paused": {
      cancelRequested = false;
      if (activeHubJobId !== null || startingHubJob) {
        if (canConfirmHubPrinting) {
          hubJobConfirmedPrinting = true;
          if (activeHubJobId !== null) {
            if (
              notice.reportedRawState === "printing" &&
              notice.prevRawState === "paused"
            ) {
              event = { type: "resumed", jobId: activeHubJobId };
            } else if (
              notice.reportedRawState === "paused" &&
              notice.prevRawState !== "paused"
            ) {
              event = { type: "paused", jobId: activeHubJobId };
            }
          }
        } else if (
          isResidualPreviousFileState &&
          startingHubJob &&
          notice.prevRawState !== "printing" &&
          notice.prevRawState !== "paused"
        ) {
          externalPrintActive = true;
          event = {
            type: "external",
            filename:
              notice.lastObservedFilename ??
              notice.currentFilename ??
              "external.gcode",
          };
          abortUpload = true;
        }
      } else if (!externalPrintActive) {
        externalPrintActive = true;
        event = {
          type: "external",
          filename:
            notice.lastObservedFilename ??
            notice.currentFilename ??
            "external.gcode",
        };
      }
      break;
    }

    case "complete": {
      const hadExternalPrint = externalPrintActive;
      externalPrintActive = false;
      cancelRequested = false;
      const isSameStateResidualDuringStart =
        startingHubJob &&
        !hubJobConfirmedPrinting &&
        notice.prevRawState === "complete";
      if (
        activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        !isResidualPreviousFileState &&
        !isSameStateResidualDuringStart &&
        hasActiveFileEvidence
      ) {
        markTerminalObservedIfStarting();
        event = { type: "completed", jobId: activeHubJobId };
        releasedActiveJob = true;
      } else if (
        activeHubJobId === null &&
        !startingHubJob &&
        (hadExternalPrint ||
          isPreviousActiveOrStandby ||
          (notice.prevRawState === "complete" &&
            notice.patchFilename !== undefined &&
            notice.patchFilename !== null &&
            notice.prevFilename !== null &&
            notice.patchFilename !== notice.prevFilename))
      ) {
        event = {
          type: "external",
          filename: notice.currentFilename ?? "external.gcode",
        };
      }
      break;
    }

    case "error": {
      const hadExternalPrint = externalPrintActive;
      externalPrintActive = false;
      cancelRequested = false;
      if (
        activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        !isResidualPreviousFileState
      ) {
        markTerminalObservedIfStarting();
        event = {
          type: "failed",
          jobId: activeHubJobId,
          cause: "printer_error",
        };
        releasedActiveJob = true;
      } else if (
        activeHubJobId === null &&
        !startingHubJob &&
        (hadExternalPrint || isPreviousActiveOrStandby)
      ) {
        event = {
          type: "external",
          filename: notice.currentFilename ?? "external.gcode",
        };
      }
      break;
    }

    case "cancelled": {
      const hadExternalPrint = externalPrintActive;
      const wasCancelRequested = cancelRequested;
      externalPrintActive = false;
      const isSameStateResidualDuringStart =
        startingHubJob &&
        !hubJobConfirmedPrinting &&
        notice.prevRawState === "cancelled";
      if (wasCancelRequested && !hasForeignExplicitFilename) {
        cancelRequested = false;
        releasedActiveJob = true;
      } else if (
        !wasCancelRequested &&
        activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        !isResidualPreviousFileState &&
        !isSameStateResidualDuringStart
      ) {
        markTerminalObservedIfStarting();
        event = { type: "canceled", jobId: activeHubJobId };
        releasedActiveJob = true;
      } else if (
        activeHubJobId === null &&
        !startingHubJob &&
        (hadExternalPrint || isPreviousActiveOrStandby)
      ) {
        event = {
          type: "external",
          filename: notice.currentFilename ?? "external.gcode",
        };
      }
      break;
    }

    case "standby": {
      externalPrintActive = false;
      cancelRequested = false;
      if (
        activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        hubJobConfirmedPrinting &&
        !hasForeignExplicitFilename &&
        notice.prevRawState !== "standby"
      ) {
        markTerminalObservedIfStarting();
        event = {
          type: "failed",
          jobId: activeHubJobId,
          cause: "unexpected_standby",
        };
        releasedActiveJob = true;
      }
      break;
    }

    case undefined:
      break;
  }

  const nextState: MoonrakerPrintOwnershipState = {
    activeHubJobId,
    activeHubFilename,
    startingHubJob,
    hubJobConfirmedPrinting,
    hubJobFilenameObserved,
    hubJobTerminalObservedDuringStart,
    attachedJobAwaitingFilename,
    cancelRequested,
    externalPrintActive,
  };

  return {
    state: releasedActiveJob ? releaseHubJobOwnership(nextState) : nextState,
    event,
    releasedActiveJob,
    abortUpload,
  };
}
