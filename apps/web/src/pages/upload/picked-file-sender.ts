import { HubApiError } from "../../api/types.js";
import { STRINGS } from "../../strings/pt-br.js";

/** The request may have reached the printer or the queue, whatever the answer said. */
export function mayHaveBeenSent(err: unknown): boolean {
  if (!(err instanceof HubApiError)) return true;
  const sent = err.details?.["sentToPrinter"];
  return typeof sent === "boolean" ? sent : err.statusCode === 0 || err.statusCode >= 500;
}

/** It may have been sent and nothing proves that the print did not start. */
function isUnconfirmedOutcome(err: unknown): boolean {
  const refusedByPrinter =
    err instanceof HubApiError && err.details?.["preStartConfirmedNotStarted"] === true;
  return mayHaveBeenSent(err) && !refusedByPrinter;
}

/** What to tell the person. A message about this very failure says more than `unconfirmedText`. */
export function sendErrorMessage(err: unknown, unconfirmedText: string): string {
  if (!(err instanceof HubApiError)) return unconfirmedText;
  const generic = err.userMessage === STRINGS.errors[err.code];
  return generic && isUnconfirmedOutcome(err) ? unconfirmedText : err.userMessage;
}

/** Why the picked file needs to be picked again: an attempt may have worked, or its preview is gone. */
export type PreviewProblem = "attempted" | "expired";

export function previewProblemAfter(
  err: unknown,
  current: PreviewProblem | null,
): PreviewProblem | null {
  const code = err instanceof HubApiError ? err.code : null;
  if (current === "attempted" || code === "STAGED_UPLOAD_USED" || mayHaveBeenSent(err)) {
    return "attempted";
  }
  return code === "STAGED_UPLOAD_EXPIRED" ? "expired" : current;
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
      if (!mayHaveBeenSent(err)) {
        this.attempt = previous;
      }
      throw err;
    }
  }
}
