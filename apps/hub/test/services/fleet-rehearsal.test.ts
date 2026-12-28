import assert from "node:assert/strict";
import { closeSync, openSync, readSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import {
  AppError,
  type AdapterStartPrintRequest,
  type BedState,
  type JobState,
  type PrinterAdapter,
  type PrinterProfile,
  type PrinterStatus,
  type QueueItemStatus,
  type SessionUser,
  type UserRole,
} from "@lapin/shared";
import type { MockAdapterCallbacks } from "../../dist/adapters/mock.adapter.js";
import { AdapterRegistry } from "../../dist/adapters/registry.js";
import { createHubServices, type HubServices } from "../../dist/composition.js";
import { loadHubConfig } from "../../dist/config.js";
import { openDatabase } from "../../dist/db/database.js";
import { PrintersRepository } from "../../dist/db/printers.repo.js";
import { PrintService } from "../../dist/services/print.service.js";

/*
 * Plays a fixed deck of changes and faults against one Hub database, in the order drawn from
 * SEED. After every step the queue, the saved rows, the machines and the starts they accepted
 * must match a small model of the fleet. A failure names the seed, the step and the printer.
 *
 * The machines implement PrinterAdapter in memory and outlive the Hub. The Moonraker and
 * Marlin adapters have their own tests.
 */
const SEED = 3;
const FIRST_PIECES = 8;
const K1 = "Creality K1 Max";
const ENDER = "Creality Ender-3 V2";
/** By id, the order in which the checks below read the printers back. */
const FLEET = { "ender-a": ENDER, "ender-b": ENDER, "k1-a": K1, "k1-b": K1 };

/** Every fixture names its piece on the first line, so the first bytes are enough. */
function pieceIn(filePath: string): string {
  const start = Buffer.alloc(64);
  const file = openSync(filePath, "r");
  try {
    readSync(file, start);
  } finally {
    closeSync(file);
  }
  return /^; piece (\S+)\n/.exec(start.toString("latin1"))![1]!;
}

class Machine implements PrinterAdapter {
  phase: "idle" | "printing" | "paused" = "idle";
  online = true;
  piece: string | null = null;
  jobId = "";
  previousJobId = "";
  /** What the next start meets. Any other start is accepted at once. */
  nextStart: ((accept: () => void) => void | Promise<void>) | null = null;
  refuseNextCancel = false;
  callbacks: MockAdapterCallbacks = {};

  constructor(
    readonly printerId: string,
    private readonly acceptedStarts: string[],
  ) {}

  async startPrint(request: AdapterStartPrintRequest): Promise<void> {
    const accept = () => {
      if (this.phase !== "idle") throw new AppError("PRINTER_BUSY", 409);
      this.piece = pieceIn(request.filePath);
      this.acceptedStarts.push(`${this.printerId} ${this.piece}`);
      this.previousJobId = this.jobId;
      this.jobId = request.jobId;
      this.enter("printing");
    };
    const script = this.nextStart;
    this.nextStart = null;
    if (script) await script(accept);
    else accept();
  }

  /** The print ends at the machine, whether or not a Hub is there to hear it. */
  end(outcome: "completed" | "failed"): void {
    this.piece = null;
    this.enter("idle");
    if (outcome === "completed") this.callbacks.onJobCompleted?.(this.printerId, this.jobId);
    else this.callbacks.onJobFailed?.(this.printerId, this.jobId, "Simulated fault");
  }

  async pause(): Promise<void> {
    this.enter("paused");
  }

  async resume(): Promise<void> {
    this.enter("printing");
  }

  async cancel(): Promise<void> {
    const refused = this.refuseNextCancel;
    this.refuseNextCancel = false;
    if (refused) throw new AppError("ADAPTER_ERROR", 502);
    this.piece = null;
    this.enter("idle");
  }

  setOnline(online: boolean): void {
    this.online = online;
    this.enter(this.phase);
  }

  private enter(phase: Machine["phase"]): void {
    this.phase = phase;
    this.callbacks.onStatusChange?.(this.status());
  }

  private status(): PrinterStatus {
    return {
      printerId: this.printerId,
      state: this.online ? this.phase : "offline",
      temperatures: { nozzleCurrent: 25, nozzleTarget: 0, bedCurrent: 25, bedTarget: 0 },
      progress: 0,
      currentFilename: this.piece,
      printDurationSec: 0,
      estimatedTotalSec: null,
      message: null,
      updatedAt: new Date().toISOString(),
    };
  }

  async getStatus(): Promise<PrinterStatus> {
    return this.status();
  }

  async getCameraSource(): Promise<null> {
    return null;
  }

  async dispose(): Promise<void> {
    this.callbacks = {};
  }
}

/** The model of a queue item, with one job per attempt to print it. */
interface Piece {
  name: string;
  itemId: string;
  owner: SessionUser;
  model: string;
  /** Set when the owner asked for one printer instead of any of that model. */
  onlyOn: string | null;
  status: QueueItemStatus;
  jobs: Array<{ on: string; state: JobState }>;
}

/** The model of a printer, next to the machine it is compared with. */
interface Printer {
  id: string;
  model: string;
  bed: BedState;
  holds: Piece | null;
  machine: Machine;
}

interface Card {
  name: string;
  times: number;
  /** The printers it can be played on now. */
  on: () => Printer[];
  play: (printer: Printer) => Promise<void>;
}
const card = (name: string, times: number, on: Card["on"], play: Card["play"]): Card => {
  return { name, times, on, play };
};

const gcodeFor = (piece: string, model: string) => `; piece ${piece}
; printer_model = ${model}
G28
G1 X20 Y20 Z0.2 F3000
G1 X120 Y120 E10 F1800
M84`;

/** mulberry32: a seed draws the same numbers everywhere. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onValue, onError) => {
    resolve = onValue;
    reject = onError;
  });
  return { promise, resolve, reject };
}

async function rehearse(t: TestContext, withFaults: boolean): Promise<void> {
  const random = randomFrom(SEED);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;

  const acceptedStarts: string[] = [];
  const fleet = Object.entries(FLEET).map(([id, model]): Printer => {
    return { id, model, bed: "unknown", holds: null, machine: new Machine(id, acceptedStarts) };
  });
  // Every other part of the registry stays real, including the callbacks it hands over.
  const registry = AdapterRegistry.prototype as unknown as {
    instantiate(profile: PrinterProfile): PrinterAdapter;
  };
  t.mock.method(
    registry,
    "instantiate",
    function (this: { callbacks: MockAdapterCallbacks }, profile: PrinterProfile) {
      const { machine } = fleet.find(({ id }) => id === profile.id)!;
      machine.callbacks = this.callbacks;
      return machine;
    },
  );

  /** Closes what each step opened, last first. A failure keeps none of the rest open. */
  const open: Array<() => unknown> = [];
  const closeDownTo = async (kept: number) => {
    const failures: unknown[] = [];
    while (open.length > kept) {
      try {
        await open.pop()!();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length > 0) throw failures[0];
  };
  t.after(() => closeDownTo(0));

  const dir = await mkdtemp(path.join(os.tmpdir(), "lapin-fleet-"));
  open.push(() => rm(dir, { recursive: true, force: true }));
  const config = loadHubConfig({
    LAPIN_DB_PATH: path.join(dir, "hub.db"),
    LAPIN_GCODE_DIR: path.join(dir, "gcodes"),
    LAPIN_SEED_MOCK_PRINTERS: "false",
  });
  const cleanups = t.mock.method(PrintService.prototype, "pruneStoredGcodeFiles");
  let db!: DatabaseSync;
  /** Reads only what the Hub has committed, which is all that the next Hub will find. */
  let saved!: DatabaseSync;
  let hub!: HubServices;
  const openHub = async () => {
    const own = openDatabase(config.dbPath);
    open.push(async () => {
      // Background cleanups still read the database that is about to close.
      await Promise.allSettled(cleanups.mock.calls.map(({ result }) => result));
      own.close();
    });
    const reader = new DatabaseSync(config.dbPath, { readOnly: true });
    open.push(() => reader.close());
    const services = await createHubServices(config, own, { onSessionsRevoked: () => {} });
    open.push(() => services.dispose());
    [db, saved, hub] = [own, reader, services];
  };
  await openHub();

  const signUp = (username: string, role: UserRole) =>
    hub.usersRepo.create({ username, displayName: username, passwordHash: "unused", role });
  const admin = signUp("admin", "admin");
  const members = ["alice", "bob", "carol"].map((name) => signUp(name, "member"));
  const anyone = () => pick([admin, ...members]);
  for (const { id, model } of fleet) {
    new PrintersRepository(db).create(
      {
        name: id,
        model,
        bedX: 220,
        bedY: 220,
        bedZ: 250,
        maxNozzleTemp: 250,
        maxBedTemp: 100,
        connectionConfig: { type: "mock", preset: "custom", speedMultiplier: 1 },
        cameraUrl: null,
        maintenanceMode: false,
      },
      id,
    );
  }

  // The model: every piece in queue order, the printers above and the starts due so far.
  const line: Piece[] = [];
  const dueStarts: string[] = [];

  const queued = () => line.filter(({ status }) => status === "queued");
  const nextFor = (printer: Printer) =>
    queued().find(({ onlyOn, model }) =>
      onlyOn ? onlyOn === printer.id : model === printer.model,
    );
  const twinOf = ({ id, model }: Printer) =>
    fleet.find((other) => other.model === model && other.id !== id)!;
  const setJob = (piece: Piece, state: JobState) => {
    piece.jobs.at(-1)!.state = state;
  };
  const isPaused = ({ holds }: Printer) => holds?.jobs.at(-1)?.state === "paused";

  async function verify() {
    const rows = (sql: string) =>
      saved.prepare(sql).all().map((row) => Object.values(row).join(" "));
    // Before the Hub is asked for anything, since its own reads retry an overdue bed change.
    const savedRows = {
      items: rows("SELECT filename, status FROM print_queue ORDER BY filename"),
      jobs: rows("SELECT filename, printer_id, state FROM jobs ORDER BY filename, rowid"),
      beds: rows("SELECT id, bed_state FROM printers ORDER BY id"),
    };
    const { items, nextByPrinterId } = await hub.queueService.getQueueSnapshot("member");
    const byName = [...line].sort((a, b) => (a.name < b.name ? -1 : 1));
    assert.deepEqual(
      {
        ...savedRows,
        queue: items.map(({ filename, status }) => `${filename} ${status}`),
        next: fleet.map(({ id }) => `${id} ${nextByPrinterId[id]?.filename}`),
        machines: fleet.map(({ id, machine }) => `${id} ${machine.phase} ${machine.piece}`),
        starts: acceptedStarts,
      },
      {
        queue: line
          .filter(({ status }) => status === "queued" || status === "dispatching")
          .map(({ name, status }) => `${name} ${status}`),
        next: fleet.map((printer) => `${printer.id} ${nextFor(printer)?.name}`),
        items: byName.map(({ name, status }) => `${name} ${status}`),
        jobs: byName.flatMap(({ name, jobs }) =>
          jobs.map(({ on, state }) => `${name} ${on} ${state}`),
        ),
        beds: fleet.map(({ id, bed }) => `${id} ${bed}`),
        machines: fleet.map((printer) => {
          const phase = isPaused(printer) ? "paused" : printer.holds ? "printing" : "idle";
          return `${printer.id} ${phase} ${printer.holds?.name ?? null}`;
        }),
        starts: dueStarts,
      },
    );
  }

  async function enqueue(printer: Printer) {
    const owner = pick(members);
    const onlyOn = random() < 0.25 ? printer.id : null;
    const name = `piece-${String(line.length + 1).padStart(2, "0")}`;
    const [item] = await hub.queueService.enqueueUploaded(
      owner,
      name,
      Readable.from([Buffer.from(gcodeFor(name, printer.model))]),
      {
        targetScope: onlyOn ? "printer" : "model",
        targetPrinterId: onlyOn,
        copies: 1,
        confirmWarnings: false,
      },
    );
    line.push({
      name,
      itemId: item!.id,
      owner,
      model: printer.model,
      onlyOn,
      status: "queued",
      jobs: [],
    });
  }

  async function anyQueued(printer: Printer): Promise<Piece> {
    if (queued().length === 0) await enqueue(printer);
    return pick(queued());
  }

  async function firstFor(printer: Printer): Promise<Piece> {
    if (!nextFor(printer)) await enqueue(printer);
    return nextFor(printer)!;
  }

  function promote(piece: Piece) {
    hub.queueService.promoteItem(admin, piece.itemId);
    line.unshift(...line.splice(line.indexOf(piece), 1));
  }

  async function confirmBed(printer: Printer) {
    await hub.printerService.confirmBedClear(anyone(), printer.id, {
      mode: "local",
      confirmedTwice: true,
    });
    printer.bed = "clear_confirmed";
  }

  const askToStart = (printer: Printer, piece: Piece) =>
    hub.queueService.startQueuedItem(anyone(), piece.itemId, {
      printerId: printer.id,
      confirmWarnings: false,
    });

  /** Sends the first piece to a confirmed bed. The model then waits for the machine's answer. */
  async function beginStart(printer: Printer) {
    const piece = await firstFor(printer);
    await confirmBed(printer);
    piece.status = "dispatching";
    piece.jobs.push({ on: printer.id, state: "starting" });
    printer.bed = "printing";
    const starting = askToStart(printer, piece);
    // Callers await it too. This keeps an earlier failed check from leaving it unhandled.
    starting.catch(() => {});
    return { piece, starting };
  }

  /** `state` is the recorded job, not a certainty about the machine, which is compared apart. */
  function machineTook(printer: Printer, piece: Piece, state: JobState) {
    dueStarts.push(`${printer.id} ${piece.name}`);
    printer.holds = piece;
    piece.status = "dispatched";
    setJob(piece, state);
  }

  function machineRefused(printer: Printer, piece: Piece) {
    piece.status = "queued";
    setJob(piece, "failed");
    printer.bed = "unknown";
  }

  function leaveBed(printer: Printer, bed: BedState = "occupied") {
    printer.holds = null;
    printer.bed = bed;
  }

  async function print(printer: Printer) {
    const { piece, starting } = await beginStart(printer);
    await starting;
    machineTook(printer, piece, "printing");
  }

  async function pause(printer: Printer) {
    await hub.printService.pausePrint(anyone(), printer.id);
    setJob(printer.holds!, "paused");
  }

  async function resume(printer: Printer) {
    await hub.printService.resumePrint(anyone(), printer.id);
    setJob(printer.holds!, "printing");
  }

  const askToCancel = (printer: Printer) => hub.printService.cancelPrint(anyone(), printer.id);

  async function cancel(printer: Printer) {
    await askToCancel(printer);
    setJob(printer.holds!, "canceled");
    leaveBed(printer);
  }

  async function reopenHub(whileClosed?: () => void) {
    // Everything but the folder.
    await closeDownTo(1);
    whileClosed?.();
    await openHub();
    for (const printer of fleet) {
      if (printer.bed === "clear_confirmed") printer.bed = "unknown";
    }
  }

  /** Stops with the piece reserved and the machine asked. The caller accepts and answers. */
  async function beginSlowStart(printer: Printer) {
    const asked = deferred<() => void>();
    const answer = deferred<void>();
    printer.machine.nextStart = (accept) => {
      asked.resolve(accept);
      return answer.promise;
    };
    const { piece, starting } = await beginStart(printer);
    await Promise.race([asked.promise, starting]);
    await verify();
    return { piece, starting, accept: await asked.promise, answer };
  }

  const refusal = new AppError("PRINTER_STORAGE_LOW", 409);

  const all = () => fleet;
  const busy = () => fleet.filter(({ holds }) => holds);
  const idle = () => fleet.filter(({ holds }) => !holds);
  const idleTwins = () => idle().filter((printer) => !twinOf(printer).holds);
  const busyAgain = () => busy().filter(({ machine }) => machine.previousJobId);
  const busyNotAll = () => (idle().length > 0 ? busy() : []);

  const changes: Card[] = [
    card("enqueue", 6, all, enqueue),
    card("withdraw", 2, all, async (printer) => {
      const piece = await anyQueued(printer);
      const stranger = pick(members.filter(({ id }) => id !== piece.owner.id));
      assert.throws(() => hub.queueService.deleteItem(stranger, piece.itemId), {
        code: "FORBIDDEN",
      });
      hub.queueService.deleteItem(piece.owner, piece.itemId);
      piece.status = "canceled";
    }),
    card("promote", 2, all, async (printer) => promote(await anyQueued(printer))),
    card("print", 14, idle, print),
    card("pause or resume", 2, busy, (printer) =>
      isPaused(printer) ? resume(printer) : pause(printer),
    ),
    card("finish", 8, busy, async (printer) => {
      if (isPaused(printer)) await resume(printer);
      const outcome = pick(["completed", "completed", "failed"] as const);
      printer.machine.end(outcome);
      setJob(printer.holds!, outcome);
      leaveBed(printer);
    }),
    card("cancel", 5, busy, cancel),
  ];

  const faults: Card[] = [
    card("start refused", 2, idle, async (printer) => {
      printer.machine.nextStart = () => Promise.reject(refusal);
      const { piece, starting } = await beginStart(printer);
      await assert.rejects(starting, refusal);
      machineRefused(printer, piece);
    }),
    card("answer lost after the machine started", 2, idle, async (printer) => {
      printer.machine.nextStart = (accept) => {
        accept();
        throw new Error("connection reset");
      };
      const { piece, starting } = await beginStart(printer);
      await assert.rejects(starting, /connection reset/);
      machineTook(printer, piece, "failed");
      printer.bed = "unknown";
      await verify();
      await assert.rejects(confirmBed(printer), { code: "PRINTER_BUSY" });
      await verify();
      await askToCancel(printer);
      leaveBed(printer);
    }),
    card("print over before its start is answered", 2, idle, async (printer) => {
      printer.machine.nextStart = (accept) => {
        accept();
        printer.machine.end("completed");
      };
      const { piece, starting } = await beginStart(printer);
      await starting;
      machineTook(printer, piece, "completed");
      leaveBed(printer);
    }),
    card("slow start while the twin starts", 1, idleTwins, async (printer) => {
      const { piece, starting, accept, answer } = await beginSlowStart(printer);
      await print(twinOf(printer));
      await assert.rejects(askToCancel(printer), { code: "PRINTER_START_CONFLICT" });
      accept();
      answer.resolve();
      await starting;
      machineTook(printer, piece, "printing");
    }),
    card("slow start refused after a promotion", 2, idleTwins, async (printer) => {
      // From the front of the line, so the later promotion has to go past it.
      promote(await firstFor(printer));
      const { piece, starting, answer } = await beginSlowStart(printer);
      await print(twinOf(printer));
      await enqueue(pick(fleet));
      promote(queued().at(-1)!);
      await verify();
      answer.reject(refusal);
      await assert.rejects(starting, refusal);
      machineRefused(printer, piece);
    }),
    card("cancel refused, then accepted", 3, busy, async (printer) => {
      printer.machine.refuseNextCancel = true;
      await assert.rejects(askToCancel(printer), { code: "ADAPTER_ERROR" });
      await verify();
      await cancel(printer);
    }),
    card("end of the previous print repeated", 2, busyAgain, async ({ id, machine }) => {
      machine.callbacks.onJobCompleted!(id, machine.previousJobId);
      machine.callbacks.onJobFailed!(id, machine.previousJobId, "Repeated");
      machine.callbacks.onJobCanceled!(id, machine.previousJobId);
    }),
    card("connection lost with the bed confirmed", 2, idle, async (printer) => {
      const piece = await firstFor(printer);
      await confirmBed(printer);
      await verify();
      printer.machine.setOnline(false);
      printer.bed = "unknown";
      await verify();
      await assert.rejects(askToStart(printer, piece), { code: "PRINTER_OFFLINE" });
      printer.machine.setOnline(true);
      await assert.rejects(askToStart(printer, piece), { code: "BED_NOT_CONFIRMED" });
    }),
    card("connection lost during a print", 1, busy, async ({ id, machine }) => {
      machine.setOnline(false);
      await verify();
      const { status } = await hub.printerService.getPrinterWithStatus(id);
      assert.equal(status.state, "offline");
      machine.setOnline(true);
    }),
    card("Hub reopened with a print paused", 2, busyNotAll, async (printer) => {
      if (!isPaused(printer)) await pause(printer);
      await confirmBed(pick(idle()));
      await verify();
      await reopenHub();
      await verify();
      await resume(printer);
    }),
    card("Hub gone while the machine takes a start", 2, idle, async (printer) => {
      const { piece, accept } = await beginSlowStart(printer);
      // It prints the whole piece, and the Hub closes before any answer can reach it.
      accept();
      await reopenHub(() => printer.machine.end("completed"));
      machineTook(printer, piece, "failed");
      leaveBed(printer, "unknown");
    }),
  ];

  const cards = withFaults ? [...changes, ...faults] : changes;
  const deck = cards.flatMap((each) => Array.from({ length: each.times }, () => each));
  const steps = deck.length;
  const played: Record<string, number> = {};
  for (let count = 0; count < FIRST_PIECES; count += 1) await enqueue(pick(fleet));
  await verify();

  for (let step = 1; step <= steps; step += 1) {
    const playable = deck.filter(({ on }) => on().length > 0);
    assert.ok(playable.length > 0, `Seed ${SEED}, step ${step}: no printer for "${deck[0]!.name}"`);
    const { name, on, play } = deck.splice(deck.indexOf(pick(playable)), 1)[0]!;
    const printer = pick(on());
    try {
      await play(printer);
      await verify();
    } catch (cause) {
      const where = `Seed ${SEED}, step ${step} of ${steps}, "${name}" on ${printer.id}`;
      throw new Error(`${where}: ${(cause as Error).message}`, { cause });
    }
    // Counted only here, after the checks inside the card and the comparison that follows it.
    played[name] = (played[name] ?? 0) + 1;
  }
  assert.deepEqual(played, Object.fromEntries(cards.map(({ name, times }) => [name, times])));
}

describe("Fleet rehearsal", () => {
  it("keeps queue, jobs, beds and machines in step without faults", { timeout: 30_000 }, (t) =>
    rehearse(t, false));

  it("keeps them in step through faults and Hub restarts", { timeout: 30_000 }, (t) =>
    rehearse(t, true));
});
