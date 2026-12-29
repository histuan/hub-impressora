import { HubApiError } from "../../api/types.js";
import { STRINGS } from "../../strings/pt-br.js";

/** The request may have reached the printer or the queue, whatever the answer said. */
export function mayHaveBeenSent(err: unknown): boolean {
  if (!(err instanceof HubApiError)) return true;
  const sent = err.details?.["sentToPrinter"];
  return typeof sent === "boolean" ? sent : err.statusCode === 0 || err.statusCode >= 500;
}

/**
 * After this answer the picked file may already be printing or queued. A preview used or in use
 * was sent before, even if this page never saw that answer. A printer busy starting something
 * else answers PRINTER_START_CONFLICT too, but names no preview: nothing was sent.
 */
export function leavesDoubt(err: unknown): boolean {
  if (mayHaveBeenSent(err)) return true;
  if (!(err instanceof HubApiError)) return false;
  return (
    err.code === "STAGED_UPLOAD_USED" ||
    (err.code === "PRINTER_START_CONFLICT" && err.details?.["stagedUploadId"] !== undefined)
  );
}

/** Nothing was sent, because the printer cannot take this file as it is now. */
export function refusesTheFile(err: unknown): boolean {
  return (
    err instanceof HubApiError &&
    (err.statusCode === 422 || err.code === "GCODE_MODEL_UNKNOWN") &&
    !leavesDoubt(err)
  );
}

/** It may have been sent and nothing proves that the print did not start. */
function isUnconfirmedOutcome(err: unknown): boolean {
  const refusedByPrinter =
    err instanceof HubApiError && err.details?.["preStartConfirmedNotStarted"] === true;
  return mayHaveBeenSent(err) && !refusedByPrinter;
}

/**
 * What to tell the person. A message about this very failure says more than `unconfirmedText`.
 * Null when only the preview was refused, because the report already says how to go on.
 */
export function sendErrorMessage(err: unknown, unconfirmedText: string): string | null {
  if (!(err instanceof HubApiError)) return unconfirmedText;
  if (err.code === "STAGED_UPLOAD_USED" || err.code === "STAGED_UPLOAD_EXPIRED") return null;
  const generic = err.userMessage === STRINGS.errors[err.code];
  return generic && isUnconfirmedOutcome(err) ? unconfirmedText : err.userMessage;
}

/**
 * What stands in the way of the picked file until the person picks it again.
 * - `unconfirmed`: an attempt may have worked, and the Hub can still say about the same preview.
 * - `used`: an attempt may have worked, and asking again can only repeat the refusal.
 * - `expired`: the preview is gone and this page sent nothing with it.
 */
export type PreviewProblem = "unconfirmed" | "used" | "expired";

/** The Hub can only repeat the refusal, so the person has to pick the file again. */
export function mustPickAgain(problem: PreviewProblem | null): boolean {
  return problem === "used" || problem === "expired";
}

/** The preview was released or expired. */
export function previewProblemWhenGone(current: PreviewProblem | null): PreviewProblem {
  return current === null || current === "expired" ? "expired" : "used";
}

export function previewProblemAfter(
  err: unknown,
  current: PreviewProblem | null,
  hadPreview: boolean,
): PreviewProblem | null {
  const answer = err instanceof HubApiError ? err : null;
  if (answer?.code === "STAGED_UPLOAD_EXPIRED") return previewProblemWhenGone(current);
  if (!leavesDoubt(err)) {
    return current === "unconfirmed" && refusesTheFile(err) ? "used" : current;
  }
  const hubMayStillAccept =
    hadPreview &&
    (current === null || current === "unconfirmed") &&
    answer?.code !== "STAGED_UPLOAD_USED" &&
    answer?.details?.["sentToPrinter"] !== true;
  return hubMayStillAccept ? "unconfirmed" : "used";
}

/**
 * The analysis the page shows for the picked file, given the one it would ask for now. A new
 * analysis sends the whole file, so it waits while a send is on its way, and it is not worth
 * asking for once the person has to pick the file again.
 */
export function analysisToShow(
  latest: string,
  shown: string,
  sending: boolean,
  problem: PreviewProblem | null,
): string {
  return sending || problem !== null ? shown : latest;
}

/**
 * Sends the picked file once, to print or to the queue, by its preview when there is one.
 *
 * It never sends again by itself. After an attempt that may have worked, only the same preview
 * can be tried, because the Hub knows whether it was used. The Hub would take the file, or a new
 * preview of it, for another copy, and asking for one means picking the file again.
 */
export class PickedFileSender {
  /** The attempt that may have worked, with its preview if it had one. */
  private attempt: { stagedUploadId: string | null } | null = null;

  /** The person picked a file, so whatever is sent next is what they want. */
  reset(): void {
    this.attempt = null;
  }

  async send<T>(input: {
    stagedUploadId: string | null;
    sendStaged: (stagedUploadId: string) => Promise<T>;
    sendFile: () => Promise<T>;
  }): Promise<T> {
    const { stagedUploadId } = input;
    const previous = this.attempt;
    if (previous && (!stagedUploadId || previous.stagedUploadId !== stagedUploadId)) {
      throw new HubApiError("STAGED_UPLOAD_USED", 409);
    }
    this.attempt = { stagedUploadId };
    try {
      return await (stagedUploadId ? input.sendStaged(stagedUploadId) : input.sendFile());
    } catch (err) {
      if (!leavesDoubt(err)) {
        this.attempt = previous;
      }
      throw err;
    }
  }
}
