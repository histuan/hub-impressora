const RETRY_DELAYS_MS = [250, 1_000, 5_000, 15_000] as const;
/** A write that finds the database locked can hold the process for 5 s before it fails. */
const SLOW_FAILURE_MS = 1_000;
/** A real printer stays far below this: one Hub job, its queue item, and one entry for each other file. */
const MAX_KEPT_PER_PRINTER = 10;

type Save = () => void;

export const jobEndEvent = (jobId: string): string => `job:${jobId}`;
export const queueItemEvent = (jobId: string): string => `queue:${jobId}`;
export const startRefusedEvent = (jobId: string): string => `refused:${jobId}`;
export const externalPrintEvent = (filename: string): string => `external:${filename}`;
export const failedCancelEvent = "cancel-failed";
/** One for each person, so a second one keeps an audit entry and repeated clicks add nothing. */
export const cancelWithoutJobEvent = (userId: string): string => `cancel:${userId}`;
/** One for each job and person, keeping separate audits without duplicating retries by the same person. */
export const cancelJobEvent = (jobId: string, userId: string): string => `cancel:${jobId}:${userId}`;

const isCancelOfJob = (event: string, jobId: string): boolean =>
  event.startsWith(`cancel:${jobId}:`);

const isJobTerminalEvent = (event: string, jobId: string): boolean =>
  event === jobEndEvent(jobId) ||
  event === startRefusedEvent(jobId) ||
  isCancelOfJob(event, jobId);

const belongsToJob = (event: string, jobId: string): boolean =>
  event === queueItemEvent(jobId) || isJobTerminalEvent(event, jobId);

/**
 * Printer events that the database has not accepted yet. An adapter reports the end of a print
 * or a print started at the machine only once, so a failed write is kept in memory and tried
 * again. The error stops here: thrown into an adapter, it would end the Hub process. The queue
 * item of a print that was sent, a start that was refused, and the result of a manual cancel
 * are kept the same way.
 *
 * A save must do its whole write in one transaction and throw only if nothing was written.
 */
export class PrinterEventDelivery {
  /** Printers in the order the next round tries them, each with its events in the order reported. */
  private readonly kept = new Map<string, Map<string, Save>>();
  private timer: NodeJS.Timeout | null = null;
  private failedRounds = 0;
  private lastReason = "";
  private disposed = false;

  /**
   * Saves the event now or keeps it. Behind an event of the same printer that is still kept, it
   * only takes its place in line: a try for each report could block the Hub again and again.
   */
  deliver(printerId: string, event: string, save: Save): void {
    if (!this.kept.has(printerId)) {
      try {
        save();
        return;
      } catch (err) {
        this.lastReason = reasonOf(err);
      }
    }
    this.keep(printerId, event, save);
  }

  /**
   * For a request that waits for the answer: saves what is kept for the printer and then this
   * event. If SQLite refuses, the event is kept and the error goes back to the request.
   */
  saveOrKeep(printerId: string, event: string, save: Save): void {
    try {
      this.flush(printerId);
      save();
    } catch (err) {
      this.lastReason = reasonOf(err);
      this.keep(printerId, event, save);
      throw err;
    }
  }

  /**
   * For a manual cancel of an active job: while no cancel for this job is already kept, tries to
   * save ahead of other kept reports so a manual cancel wins when SQLite accepts writes. Once a
   * cancel for this job is kept, flushes kept events of this job in order first (stopping once an
   * already-kept attempt by the same person succeeds) so the first effective end time and actor
   * order stand without flushing unrelated printer events. On refusal, keeps the cancel in line
   * without replacing an earlier attempt by the same person and rethrows.
   */
  saveJobCancelOrKeep(
    printerId: string,
    jobId: string,
    userId: string,
    save: Save,
  ): void {
    const event = cancelJobEvent(jobId, userId);
    try {
      const events = this.kept.get(printerId);
      const hasPendingJobCancel =
        events !== undefined &&
        Array.from(events.keys()).some((keptEvent) => isCancelOfJob(keptEvent, jobId));
      if (hasPendingJobCancel) {
        const alreadyKept = events.has(event);
        this.flushMatching(
          printerId,
          (keptEvent) => belongsToJob(keptEvent, jobId),
          alreadyKept ? event : undefined,
        );
        if (alreadyKept) return;
      }
      save();
    } catch (err) {
      this.lastReason = reasonOf(err);
      this.keep(printerId, event, save);
      throw err;
    }
  }

  /**
   * If this job already has an unsaved end (printer end, manual cancel, or refused start),
   * flushes kept events of this job in order and returns true. Leaves unrelated printer events
   * untouched and propagates any SQLite refusal.
   */
  flushPendingJobEnd(printerId: string, jobId: string): boolean {
    const events = this.kept.get(printerId);
    if (
      !events ||
      !Array.from(events.keys()).some((event) => isJobTerminalEvent(event, jobId))
    ) {
      return false;
    }
    this.flushMatching(printerId, (event) => belongsToJob(event, jobId));
    return true;
  }

  /** For a pause or a resume. Repeated late, it could undo a newer one, so it is only reported. */
  attempt(save: Save): void {
    try {
      save();
    } catch {
      console.error("[printer-events] A pause or resume was not saved");
    }
  }

  has(printerId: string, event?: string): boolean {
    const events = this.kept.get(printerId);
    return event === undefined ? events !== undefined : events?.has(event) === true;
  }

  /** Saves the events kept for a printer, or only the one given. Throws at the first failure. */
  flush(printerId: string, only?: string): void {
    this.flushMatching(
      printerId,
      only === undefined ? () => true : (event) => event === only,
    );
  }

  /** Stops retrying after one last try. Call it before the database closes. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.flushAll()) {
      console.error("[printer-events] The Hub stopped with printer events not saved");
    }
    this.kept.clear();
  }

  private flushMatching(
    printerId: string,
    predicate: (event: string) => boolean,
    stopAfter?: string,
  ): void {
    const events = this.kept.get(printerId);
    if (!events) return;
    for (const [event, save] of events) {
      if (!predicate(event)) continue;
      save();
      events.delete(event);
      if (event === stopAfter) break;
    }
    if (events.size === 0) this.kept.delete(printerId);
  }

  /** While an event is kept, later reports of it change nothing. */
  private keep(printerId: string, event: string, save: Save): void {
    const events = this.kept.get(printerId) ?? new Map<string, Save>();
    if (events.has(event) || events.size >= MAX_KEPT_PER_PRINTER) return;
    events.set(event, save);
    this.kept.set(printerId, events);
    console.error(
      events.size < MAX_KEPT_PER_PRINTER
        ? `[printer-events] A printer event was not saved and will be tried again: ${this.lastReason}`
        : `[printer-events] Too many events of one printer are not saved. Later ones will be lost: ${this.lastReason}`,
    );
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.disposed) return;
    const delay = RETRY_DELAYS_MS[Math.min(this.failedRounds, RETRY_DELAYS_MS.length - 1)];
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.flushAll()) {
        this.failedRounds = 0;
      } else {
        this.failedRounds += 1;
        this.schedule();
      }
    }, delay);
    this.timer.unref();
  }

  /**
   * Tries every printer, but gives up on the round once failing gets slow. Those that failed then
   * go behind those not tried, so a printer that always fails slowly cannot hold back the others.
   */
  private flushAll(): boolean {
    const startedAt = performance.now();
    const failed: string[] = [];
    for (const printerId of [...this.kept.keys()]) {
      try {
        this.flush(printerId);
      } catch {
        failed.push(printerId);
        if (performance.now() - startedAt >= SLOW_FAILURE_MS) {
          this.moveToEnd(failed);
          break;
        }
      }
    }
    return failed.length === 0;
  }

  /** Moves the printers that still have events, each with what it has left. */
  private moveToEnd(printerIds: string[]): void {
    for (const printerId of printerIds) {
      const events = this.kept.get(printerId);
      if (!events) continue;
      this.kept.delete(printerId);
      this.kept.set(printerId, events);
    }
  }
}

/** SQLite's own text for the error code. The message can carry names and paths. */
function reasonOf(err: unknown): string {
  return (err as { errstr?: string } | null)?.errstr ?? "unexpected error";
}
