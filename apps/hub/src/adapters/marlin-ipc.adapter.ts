import http, { type ClientRequest, type IncomingMessage } from "node:http";
import net from "node:net";
import {
  AppError,
  PrinterStatusSchema,
  type AdapterStartPrintRequest,
  type CameraSource,
  type MarlinSerialConnectionConfig,
  type PrinterAdapter,
  type PrinterProfile,
  type PrinterStatus,
} from "@lapin/shared";
import { markSentToPrinter } from "../core/sent-to-printer.js";
import type { MockAdapterCallbacks } from "./mock.adapter.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_HANDSHAKE_REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_RECONCILE_STATUS_TIMEOUT_MS = 3_000;
const DEFAULT_OFFLINE_RECONNECT_COOLDOWN_MS = 5_000;
const CANCEL_REQUEST_TIMEOUT_MS = 35_000;
// Aligned with lapin-serial-daemon ipc-server.ts (240s /pause waiting for G28/G29, 600s /resume for M190+M109).
export const MARLIN_PAUSE_REQUEST_TIMEOUT_MS = 245_000;
export const MARLIN_RESUME_REQUEST_TIMEOUT_MS = 605_000;
const DEFAULT_SSE_INACTIVITY_TIMEOUT_MS = 45_000;
const MAX_IPC_RESPONSE_BYTES = 256 * 1024;
const MAX_SSE_BUFFER_BYTES = 128 * 1024;
const SSE_RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000] as const;
const MAX_TRACKED_TERMINAL_JOBS = 32;

export interface SerialDaemonClientConfig {
  ipcPath?: string;
  daemonUrl?: string;
  ipcToken?: string;
  requestTimeoutMs?: number;
  pauseTimeoutMs?: number;
  cancelTimeoutMs?: number;
  resumeTimeoutMs?: number;
  sseInactivityTimeoutMs?: number;
  offlineReconnectCooldownMs?: number;
}

export type ResolvedIpcTarget =
  | { kind: "unix"; socketPath: string; allowOperatorToken: boolean }
  | {
      kind: "tcp";
      hostname: string;
      port: number;
      allowOperatorToken: boolean;
    };

export interface TerminalJobPayload {
  jobId: string;
  outcome: "completed" | "failed" | "canceled";
  reason: string | null;
  finishedAt: string;
}

export interface DaemonSnapshotPayload {
  printerId: string;
  activeJobId: string | null;
  lastTerminalJob: TerminalJobPayload | null;
  status: PrinterStatus;
}

interface PollContext {
  generation: number;
  externalRev: number;
  pollSeq: number;
}

interface DaemonStatusPayload {
  ok?: boolean;
  printers?: DaemonSnapshotPayload[];
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (lower === "localhost") {
    return true;
  }
  const bare =
    lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  if (bare === "::1" || bare === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (net.isIPv4(bare)) {
    return bare.startsWith("127.");
  }
  return false;
}

function parseLoopbackHttpUrl(
  rawUrl: string,
  allowOperatorToken: boolean,
): ResolvedIpcTarget {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "invalid_serial_daemon_url",
    });
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !isLoopbackHostname(parsed.hostname)
  ) {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "serial_daemon_url_must_be_loopback_http",
    });
  }
  const port = parsed.port !== "" ? Number.parseInt(parsed.port, 10) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "invalid_serial_daemon_port",
    });
  }
  const rawHost =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  // Pin "localhost" directly to 127.0.0.1 to prevent DNS/hosts rebinding.
  const hostname =
    rawHost.toLowerCase() === "localhost" ? "127.0.0.1" : rawHost;
  return { kind: "tcp", hostname, port, allowOperatorToken };
}

/**
 * Resolves the local IPC endpoint for lapin-serial-daemon.
 * Precedence matches lapin-serial-daemon and keeps operator env authoritative:
 *   1. Operator `LAPIN_SERIAL_IPC_PATH` (UNIX socket)
 *   2. Operator `LAPIN_SERIAL_DAEMON_URL` (loopback HTTP)
 *   3. Printer-level `connectionConfig.daemonUrl` (loopback HTTP ONLY, NEVER receives operator token)
 *   4. Platform default (`ipc.sock` on POSIX, `127.0.0.1:3001` on Windows)
 */
export function resolveSerialIpcTarget(
  connectionConfig: MarlinSerialConnectionConfig,
  clientConfig: SerialDaemonClientConfig = {},
): ResolvedIpcTarget {
  // Always validate printer-supplied daemonUrl if present (reject SSRF early).
  const validatedPrinterTarget = connectionConfig.daemonUrl
    ? parseLoopbackHttpUrl(connectionConfig.daemonUrl, false)
    : null;

  if (clientConfig.ipcPath) {
    return {
      kind: "unix",
      socketPath: clientConfig.ipcPath,
      allowOperatorToken: true,
    };
  }

  if (clientConfig.daemonUrl) {
    return parseLoopbackHttpUrl(clientConfig.daemonUrl, true);
  }

  if (validatedPrinterTarget) {
    return validatedPrinterTarget;
  }

  if (process.platform !== "win32") {
    return {
      kind: "unix",
      socketPath: "/run/lapin-serial-daemon/ipc.sock",
      allowOperatorToken: true,
    };
  }
  return {
    kind: "tcp",
    hostname: "127.0.0.1",
    port: 3001,
    allowOperatorToken: true,
  };
}

export class MarlinIpcAdapter implements PrinterAdapter {
  public readonly printerId: string;
  private readonly profile: PrinterProfile;
  private readonly connectionConfig: MarlinSerialConnectionConfig;
  private readonly clientConfig: SerialDaemonClientConfig;
  private readonly callbacks: MockAdapterCallbacks;
  private readonly target: ResolvedIpcTarget;
  private cameraUrl: string | null;

  private lastStatus: PrinterStatus;
  private knownActiveJobId: string | null = null;
  private controlGeneration = 0;
  private statusExternalRev = 0;
  private nextPollSeq = 0;
  private lastAppliedPollSeq = 0;
  private recoveringPoll: PollContext | null = null;
  private localStatusRev = 0;
  private registered = false;
  private lastOfflineEnsureAttemptMs = 0;
  private ensurePromise: Promise<DaemonSnapshotPayload> | null = null;
  private ensureOrigin: Pick<PollContext, "generation" | "externalRev"> | null = null;
  private sseStarted = false;
  private sseRequest: ClientRequest | null = null;
  private sseResponse: IncomingMessage | null = null;
  private sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sseInactivityTimer: ReturnType<typeof setTimeout> | null = null;
  private sseReconnectAttempt = 0;
  private disposed = false;
  private readonly activeAbortableRequests = new Set<() => void>();

  private readonly emittedTerminalJobs = new Set<string>();
  private readonly emittedTerminalOrder: string[] = [];

  constructor(
    profile: PrinterProfile,
    callbacks: MockAdapterCallbacks = {},
    clientConfig: SerialDaemonClientConfig = {},
  ) {
    if (profile.connectionConfig.type !== "marlin-serial") {
      throw new AppError("VALIDATION_ERROR", 400, {
        reason: "expected_marlin_serial_connection",
      });
    }
    this.printerId = profile.id;
    this.profile = profile;
    this.connectionConfig = profile.connectionConfig;
    this.clientConfig = clientConfig;
    this.callbacks = callbacks;
    this.target = resolveSerialIpcTarget(this.connectionConfig, clientConfig);
    this.cameraUrl = profile.cameraUrl;
    this.lastStatus = this.stampObserved({
      printerId: profile.id,
      state: "offline",
      temperatures: {
        nozzleCurrent: 0,
        nozzleTarget: 0,
        bedCurrent: 0,
        bedTarget: 0,
      },
      temperaturesAvailable: false,
      temperaturesUpdatedAt: null,
      nozzleTempAvailable: false,
      bedTempAvailable: false,
      nozzleTempUpdatedAt: null,
      bedTempUpdatedAt: null,
      progress: 0,
      currentFilename: null,
      printDurationSec: 0,
      estimatedTotalSec: null,
      message: null,
      updatedAt: new Date().toISOString(),
    });
  }

  async getStatus(): Promise<PrinterStatus> {
    this.assertNotDisposed();
    const pollContext = {
      generation: this.controlGeneration,
      externalRev: this.statusExternalRev,
      pollSeq: ++this.nextPollSeq,
    };
    const snapshot = await this.fetchCurrentSnapshot(pollContext);
    this.assertNotDisposed();
    if (!snapshot || this.isStalePoll(pollContext)) {
      this.ensureSseConnected();
      return this.cloneLastStatus();
    }
    this.lastAppliedPollSeq = pollContext.pollSeq;
    this.reconcileSnapshotJobState(snapshot);
    this.ensureSseConnected();
    const prevState = this.lastStatus.state;
    this.updateCachedStatus(snapshot.status, false);
    if (!this.disposed && this.lastStatus.state !== prevState) {
      this.callbacks.onStatusChange?.(this.cloneLastStatus());
    }
    return this.cloneLastStatus();
  }

  /**
   * Returns full reconciliation state (`activeJobId`, `lastTerminalJob`, `status`)
   * so `PrintService.reconcileInterruptedJobsOnStartup()` accurately handles prints that
   * continued, completed, failed, or were canceled during a Hub restart.
   *
   * Uses lightweight `GET /status` first so boot reconciliation NEVER triggers a blocking
   * `POST /ensure` / DTR handshake when the printer is powered off or unplugged.
   */
  async getReconciliationSnapshot(): Promise<DaemonSnapshotPayload> {
    this.assertNotDisposed();
    const statusTimeoutMs = Math.min(
      this.clientConfig.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      DEFAULT_RECONCILE_STATUS_TIMEOUT_MS,
    );
    let snapshot: DaemonSnapshotPayload;
    try {
      const body = await this.requestJson(
        "GET",
        `/v1/printers/${encodeURIComponent(this.printerId)}/status`,
        undefined,
        statusTimeoutMs,
        { abortOnDispose: true },
      );
      this.registered = true;
      snapshot = parseSnapshotEnvelope(body);
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 404) {
        // Daemon is reachable and has no session for this printer -> definitively no active job.
        this.registered = false;
        this.assertNotDisposed();
        this.ensureSseConnected();
        return {
          printerId: this.printerId,
          activeJobId: null,
          lastTerminalJob: null,
          status: {
            ...this.lastStatus,
            state: "offline",
            updatedAt: new Date().toISOString(),
            temperatures: { ...this.lastStatus.temperatures },
          },
        };
      }
      throw err;
    }
    this.assertNotDisposed();
    this.ensureSseConnected();
    this.updateCachedStatus(snapshot.status, false);
    if (snapshot.activeJobId !== null) {
      this.knownActiveJobId = snapshot.activeJobId;
    }
    return {
      ...snapshot,
      status: this.cloneLastStatus(),
    };
  }

  async startPrint(request: AdapterStartPrintRequest): Promise<void> {
    this.assertNotDisposed();
    this.controlGeneration += 1;
    const startGen = this.controlGeneration;
    // Runs strictly before POST /v1/printers/:id/print is sent.
    try {
      await this.ensureRegisteredOnDaemon();
    } catch (err) {
      throw markSentToPrinter(markPreStartConfirmedNotStarted(err), false);
    }
    this.assertNotDisposed();
    this.ensureSseConnected();

    const body = await this.requestJson(
      "POST",
      `/v1/printers/${encodeURIComponent(this.printerId)}/print`,
      {
        jobId: request.jobId,
        filename: request.filename,
        filePath: request.filePath,
        sha256: request.sha256,
      },
      this.clientConfig.requestTimeoutMs ?? DEFAULT_HANDSHAKE_REQUEST_TIMEOUT_MS,
    );
    this.assertNotDisposed();

    const snapshot = parseSnapshotEnvelope(body);
    // Avoid reverting state if a fast SSE terminal event (or cancel/reset) already resolved
    // this job before HTTP returned, even if a transient callback failure rolled back emittedTerminalJobs.
    if (
      this.controlGeneration === startGen &&
      !this.emittedTerminalJobs.has(request.jobId)
    ) {
      this.knownActiveJobId = request.jobId;
      this.reconcileSnapshotJobState(snapshot);
      this.updateCachedStatus(snapshot.status);
      this.callbacks.onStatusChange?.(this.cloneLastStatus());
    }
  }

  async pause(): Promise<void> {
    this.assertNotDisposed();
    const generation = this.controlGeneration;
    const jobId = this.knownActiveJobId;
    await this.ensureRegisteredOnDaemon();
    this.assertNotDisposed();
    const body = await this.requestJson(
      "POST",
      `/v1/printers/${encodeURIComponent(this.printerId)}/pause`,
      undefined,
      this.clientConfig.pauseTimeoutMs ??
        this.clientConfig.cancelTimeoutMs ??
        MARLIN_PAUSE_REQUEST_TIMEOUT_MS,
    );
    this.assertNotDisposed();
    if (
      this.controlGeneration !== generation ||
      (jobId !== null && this.knownActiveJobId !== jobId)
    ) {
      return;
    }
    const snapshot = parseSnapshotEnvelope(body);
    this.updateCachedStatus(snapshot.status);
    this.callbacks.onStatusChange?.(this.cloneLastStatus());
  }

  async resume(): Promise<void> {
    this.assertNotDisposed();
    const generation = this.controlGeneration;
    const jobId = this.knownActiveJobId;
    await this.ensureRegisteredOnDaemon();
    this.assertNotDisposed();
    const body = await this.requestJson(
      "POST",
      `/v1/printers/${encodeURIComponent(this.printerId)}/resume`,
      undefined,
      this.clientConfig.resumeTimeoutMs ??
        this.clientConfig.cancelTimeoutMs ??
        MARLIN_RESUME_REQUEST_TIMEOUT_MS,
    );
    this.assertNotDisposed();
    if (
      this.controlGeneration !== generation ||
      (jobId !== null && this.knownActiveJobId !== jobId)
    ) {
      return;
    }
    const snapshot = parseSnapshotEnvelope(body);
    this.updateCachedStatus(snapshot.status);
    this.callbacks.onStatusChange?.(this.cloneLastStatus());
  }

  async cancel(): Promise<void> {
    this.assertNotDisposed();
    this.controlGeneration += 1;
    await this.ensureRegisteredOnDaemon();
    this.assertNotDisposed();
    const body = await this.requestJson(
      "POST",
      `/v1/printers/${encodeURIComponent(this.printerId)}/cancel`,
      undefined,
      this.clientConfig.cancelTimeoutMs ?? CANCEL_REQUEST_TIMEOUT_MS,
    );
    this.assertNotDisposed();
    const snapshot = parseSnapshotEnvelope(body);
    if (
      snapshot.status.state === "error" ||
      snapshot.lastTerminalJob?.outcome === "failed"
    ) {
      this.reconcileSnapshotJobState(snapshot);
      this.updateCachedStatus(snapshot.status);
      this.callbacks.onStatusChange?.(this.cloneLastStatus());
      throw new AppError("ADAPTER_ERROR", 502, {
        reason:
          snapshot.lastTerminalJob?.reason ??
          snapshot.status.message ??
          "MARLIN_CANCEL_UNCONFIRMED",
      });
    }
    if (
      this.knownActiveJobId !== null &&
      snapshot.lastTerminalJob?.jobId === this.knownActiveJobId
    ) {
      this.reconcileSnapshotJobState(snapshot);
    } else {
      this.knownActiveJobId = null;
    }
    this.updateCachedStatus(snapshot.status);
    this.callbacks.onStatusChange?.(this.cloneLastStatus());
  }

  async resetError(): Promise<void> {
    this.assertNotDisposed();
    this.controlGeneration += 1;
    await this.ensureRegisteredOnDaemon();
    this.assertNotDisposed();
    const body = await this.requestJson(
      "POST",
      `/v1/printers/${encodeURIComponent(this.printerId)}/reset`,
      undefined,
      this.clientConfig.requestTimeoutMs ?? DEFAULT_HANDSHAKE_REQUEST_TIMEOUT_MS,
    );
    this.assertNotDisposed();
    const snapshot = parseSnapshotEnvelope(body);
    this.updateCachedStatus(snapshot.status);
    this.callbacks.onStatusChange?.(this.cloneLastStatus());
  }

  /**
   * Explicitly releases the printer's devicePath on lapin-serial-daemon.
   * Called ONLY on admin printer deletion or adapter-type switch, NEVER on Hub shutdown/dispose.
   */
  async unregisterFromDaemon(): Promise<void> {
    try {
      await this.requestJson(
        "DELETE",
        `/v1/printers/${encodeURIComponent(this.printerId)}`,
        undefined,
        this.clientConfig.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      );
      this.registered = false;
    } catch (err) {
      if (
        err instanceof AppError &&
        (err.code === "SERIAL_DAEMON_UNAVAILABLE" || err.statusCode === 404)
      ) {
        return;
      }
      throw err;
    }
  }

  /**
   * Synchronizes live `profile.cameraUrl` updates without tearing down an active SSE/print session.
   */
  setCameraUrl(cameraUrl: string | null): void {
    this.cameraUrl = cameraUrl;
  }

  async getCameraSource(): Promise<CameraSource | null> {
    if (!this.cameraUrl) {
      return null;
    }
    return {
      streamUrl: this.cameraUrl,
      snapshotUrl: this.cameraUrl,
    };
  }

  /**
   * Tears down Hub-side SSE and timers ONLY.
   * NEVER cancels or deletes the printer on lapin-serial-daemon so Hub restarts
   * preserve active USB prints uninterrupted (AGENTS.md Rule 3).
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.sseStarted = false;
    this.clearSseTimers();
    if (this.sseResponse) {
      this.sseResponse.destroy();
      this.sseResponse = null;
    }
    if (this.sseRequest) {
      this.sseRequest.destroy();
      this.sseRequest = null;
    }
    const abortHandlers = Array.from(this.activeAbortableRequests);
    this.activeAbortableRequests.clear();
    for (const abortReq of abortHandlers) {
      abortReq();
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new AppError("ADAPTER_ERROR", 500, { reason: "adapter_disposed" });
    }
  }

  private isStalePoll(context: PollContext): boolean {
    return (
      this.controlGeneration !== context.generation ||
      this.statusExternalRev !== context.externalRev ||
      context.pollSeq < this.lastAppliedPollSeq
    );
  }

  /**
   * Uses lightweight `GET /v1/printers/:id/status` once registered;
   * automatically falls back to `POST /ensure` on initial connect, after daemon restart (404),
   * or with a short cooldown when the printer is currently `offline` (e.g. Ender-3 V2 powered on
   * after the Pi booted). NEVER auto-calls `/ensure` when `state === "error"`.
   */
  private async fetchCurrentSnapshot(
    context: PollContext,
  ): Promise<DaemonSnapshotPayload | null> {
    // Join only a poll's reconnect. Control commands and SSE also use /ensure.
    if (
      this.recoveringPoll &&
      this.ensurePromise &&
      !this.isStalePoll(this.recoveringPoll)
    ) {
      return this.ensurePromise;
    }
    if (!this.registered) {
      // A new poll must not adopt a handshake superseded by SSE or a control command.
      if (
        this.ensurePromise &&
        (this.ensureOrigin?.generation !== context.generation ||
          this.ensureOrigin.externalRev !== context.externalRev)
      ) {
        return null;
      }
      this.lastOfflineEnsureAttemptMs = Date.now();
      return this.ensureRegisteredOnDaemon();
    }

    let snapshot: DaemonSnapshotPayload | null = null;
    try {
      const body = await this.requestJson(
        "GET",
        `/v1/printers/${encodeURIComponent(this.printerId)}/status`,
        undefined,
        this.clientConfig.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        { abortOnDispose: true },
      );
      snapshot = parseSnapshotEnvelope(body);
      const cooldownMs =
        this.clientConfig.offlineReconnectCooldownMs ??
        DEFAULT_OFFLINE_RECONNECT_COOLDOWN_MS;
      if (
        snapshot.status.state !== "offline" ||
        snapshot.activeJobId !== null ||
        this.ensurePromise !== null ||
        Date.now() - this.lastOfflineEnsureAttemptMs < cooldownMs
      ) {
        return snapshot;
      }
    } catch (err) {
      if (!(err instanceof AppError && err.statusCode === 404)) throw err;
    }

    if (this.disposed || this.isStalePoll(context)) return null;
    if (!snapshot) this.registered = false;
    // Fence every GET already in flight, including ones started after this GET.
    // Check the original sequence first so a delayed 404 cannot promote itself.
    context.pollSeq = ++this.nextPollSeq;
    this.lastAppliedPollSeq = context.pollSeq;
    this.propagateObservedOfflineBeforeEnsure(snapshot?.status ?? this.sessionLostStatus());
    this.lastOfflineEnsureAttemptMs = Date.now();
    this.recoveringPoll = context;
    try {
      return await this.ensureRegisteredOnDaemon();
    } finally {
      if (this.recoveringPoll === context) this.recoveringPoll = null;
    }
  }

  private sessionLostStatus(): PrinterStatus {
    return {
      ...this.lastStatus,
      temperatures: { ...this.lastStatus.temperatures },
      state: "offline",
      message: "Serial daemon session lost",
      updatedAt: new Date().toISOString(),
    };
  }

  private propagateObservedOfflineBeforeEnsure(offlineStatus: PrinterStatus): void {
    const prevState = this.lastStatus.state;
    this.updateCachedStatus(offlineStatus, false);
    if (prevState !== "offline") {
      this.callbacks.onStatusChange?.(this.cloneLastStatus());
    }
  }

  private async ensureRegisteredOnDaemon(): Promise<DaemonSnapshotPayload> {
    if (this.ensurePromise) {
      return this.ensurePromise;
    }
    this.ensureOrigin = {
      generation: this.controlGeneration,
      externalRev: this.statusExternalRev,
    };
    this.ensurePromise = this.requestJson(
      "POST",
      `/v1/printers/${encodeURIComponent(this.printerId)}/ensure`,
      {
        devicePath: this.connectionConfig.devicePath,
        baudRate: this.connectionConfig.baudRate,
        limits: {
          bedX: this.profile.bedX,
          bedY: this.profile.bedY,
          bedZ: this.profile.bedZ,
        },
      },
      this.clientConfig.requestTimeoutMs ?? DEFAULT_HANDSHAKE_REQUEST_TIMEOUT_MS,
      { abortOnDispose: true },
    )
      .then((body) => {
        this.registered = true;
        return parseSnapshotEnvelope(body);
      })
      .finally(() => {
        // Stamp cooldown at completion so a slow ~13s failing handshake never expires its own 5s cooldown.
        this.lastOfflineEnsureAttemptMs = Date.now();
        this.ensurePromise = null;
        this.ensureOrigin = null;
      });
    return this.ensurePromise;
  }

  private buildRequestOptions(
    method: string,
    path: string,
    headers: Record<string, string>,
  ): http.RequestOptions {
    const finalHeaders: Record<string, string> = { ...headers };
    if (this.target.allowOperatorToken && this.clientConfig.ipcToken) {
      finalHeaders["x-lapin-ipc-token"] = this.clientConfig.ipcToken;
    }
    if (this.target.kind === "unix") {
      return {
        socketPath: this.target.socketPath,
        path,
        method,
        headers: finalHeaders,
      };
    }
    return {
      hostname: this.target.hostname,
      port: this.target.port,
      path,
      method,
      headers: finalHeaders,
    };
  }

  private requestJson(
    method: string,
    path: string,
    payload: unknown,
    timeoutMs: number,
    options?: { abortOnDispose?: boolean },
  ): Promise<unknown> {
    const abortOnDispose = options?.abortOnDispose === true;
    if (abortOnDispose && this.disposed) {
      return Promise.reject(
        new AppError("ADAPTER_ERROR", 500, { reason: "adapter_disposed" }),
      );
    }

    const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (bodyStr !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(bodyStr, "utf8"));
    }

    const reqOptions = this.buildRequestOptions(method, path, headers);

    return new Promise<unknown>((resolve, reject) => {
      if (abortOnDispose && this.disposed) {
        reject(
          new AppError("ADAPTER_ERROR", 500, { reason: "adapter_disposed" }),
        );
        return;
      }

      let settled = false;
      let activeRes: IncomingMessage | null = null;
      let abortHandler: (() => void) | null = null;

      const done = (err: unknown, result?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (abortHandler) {
          this.activeAbortableRequests.delete(abortHandler);
          abortHandler = null;
        }
        if (err) reject(err);
        else resolve(result);
      };

      const req = http.request(reqOptions, (res) => {
        activeRes = res;
        if (abortOnDispose && this.disposed) {
          res.destroy();
          req.destroy();
          done(
            new AppError("ADAPTER_ERROR", 500, { reason: "adapter_disposed" }),
          );
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_IPC_RESPONSE_BYTES) {
            res.destroy();
            req.destroy();
            done(
              new AppError("ADAPTER_ERROR", 502, {
                reason: "ipc_response_too_large",
              }),
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          const statusCode = res.statusCode ?? 502;
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          if (text.length > 0) {
            try {
              parsed = JSON.parse(text);
            } catch {
              done(
                new AppError("ADAPTER_ERROR", 502, {
                  reason: "ipc_invalid_json",
                }),
              );
              return;
            }
          }

          if (statusCode >= 200 && statusCode < 300) {
            done(null, parsed);
            return;
          }

          done(mapIpcHttpError(statusCode, parsed));
        });

        res.on("error", () => {
          done(new AppError("SERIAL_DAEMON_UNAVAILABLE", 503));
        });
      });

      const timer = setTimeout(() => {
        activeRes?.destroy();
        req.destroy();
        done(
          new AppError("SERIAL_DAEMON_UNAVAILABLE", 503, {
            reason: "ipc_timeout",
          }),
        );
      }, timeoutMs);
      timer.unref();

      if (abortOnDispose) {
        abortHandler = () => {
          activeRes?.destroy();
          req.destroy();
          done(
            new AppError("ADAPTER_ERROR", 500, { reason: "adapter_disposed" }),
          );
        };
        this.activeAbortableRequests.add(abortHandler);
      }

      req.on("error", () => {
        done(new AppError("SERIAL_DAEMON_UNAVAILABLE", 503));
      });

      if (bodyStr !== undefined) {
        req.write(bodyStr, "utf8");
      }
      req.end();
    });
  }

  private ensureSseConnected(): void {
    if (this.disposed || this.sseStarted) {
      return;
    }
    this.sseStarted = true;
    this.connectSse();
  }

  private connectSse(): void {
    if (this.disposed) {
      return;
    }

    const reqOptions = this.buildRequestOptions("GET", "/v1/events", {
      accept: "text/event-stream",
    });

    let disconnected = false;
    const handleDisconnected = () => {
      if (disconnected) return;
      disconnected = true;
      this.clearSseInactivityTimer();
      this.registered = false;
      this.sseResponse = null;
      this.sseRequest = null;
      if (!this.disposed) {
        const offlineMessage = "Serial daemon disconnected";
        const alreadyOffline =
          this.lastStatus.state === "offline" &&
          this.lastStatus.message === offlineMessage;
        this.updateCachedStatus({
          ...this.lastStatus,
          state: "offline",
          temperatures: { ...this.lastStatus.temperatures },
          message: offlineMessage,
          updatedAt: new Date().toISOString(),
        });
        if (!alreadyOffline) {
          this.callbacks.onStatusChange?.(this.cloneLastStatus());
        }
        this.scheduleSseReconnect();
      }
    };

    const req = http.request(reqOptions, (res) => {
      if (this.disposed) {
        res.destroy();
        return;
      }
      if ((res.statusCode ?? 500) !== 200) {
        res.resume();
        res.destroy();
        handleDisconnected();
        return;
      }

      this.sseReconnectAttempt = 0;
      this.sseResponse = res;
      this.resetSseInactivityTimer(res);
      res.setEncoding("utf8");
      let buffer = "";

      res.on("data", (chunk: string) => {
        if (this.disposed) return;
        this.resetSseInactivityTimer(res);
        buffer = (buffer + chunk).replace(/\r\n/g, "\n");
        if (buffer.length > MAX_SSE_BUFFER_BYTES) {
          buffer = "";
          res.destroy();
          handleDisconnected();
          return;
        }

        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.handleSseFrame(rawEvent);
          boundary = buffer.indexOf("\n\n");
        }
      });

      res.on("end", handleDisconnected);
      res.on("close", handleDisconnected);
      res.on("error", handleDisconnected);
    });

    this.sseRequest = req;
    req.on("error", handleDisconnected);
    req.on("close", () => {
      if (!this.sseResponse) {
        handleDisconnected();
      }
    });
    // Guard against a wedged daemon accepting TCP without ever sending HTTP response headers.
    this.armSsePreHeadersTimeout(req);
    req.end();
  }

  private armSsePreHeadersTimeout(req: ClientRequest): void {
    this.clearSseInactivityTimer();
    const timeoutMs =
      this.clientConfig.sseInactivityTimeoutMs ??
      DEFAULT_SSE_INACTIVITY_TIMEOUT_MS;
    if (timeoutMs <= 0) return;
    this.sseInactivityTimer = setTimeout(() => {
      this.sseInactivityTimer = null;
      if (!this.disposed && this.sseRequest === req && !this.sseResponse) {
        req.destroy();
      }
    }, timeoutMs);
    this.sseInactivityTimer.unref();
  }

  private resetSseInactivityTimer(res: IncomingMessage): void {
    this.clearSseInactivityTimer();
    const timeoutMs =
      this.clientConfig.sseInactivityTimeoutMs ??
      DEFAULT_SSE_INACTIVITY_TIMEOUT_MS;
    if (timeoutMs <= 0) return;
    this.sseInactivityTimer = setTimeout(() => {
      this.sseInactivityTimer = null;
      if (!this.disposed && this.sseResponse === res) {
        res.destroy();
      }
    }, timeoutMs);
    this.sseInactivityTimer.unref();
  }

  private clearSseInactivityTimer(): void {
    if (this.sseInactivityTimer) {
      clearTimeout(this.sseInactivityTimer);
      this.sseInactivityTimer = null;
    }
  }

  private clearSseTimers(): void {
    this.clearSseInactivityTimer();
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
  }

  private scheduleSseReconnect(): void {
    if (this.disposed || this.sseReconnectTimer) {
      return;
    }
    const idx = Math.min(
      this.sseReconnectAttempt,
      SSE_RECONNECT_DELAYS_MS.length - 1,
    );
    const delayMs = SSE_RECONNECT_DELAYS_MS[idx]!;
    this.sseReconnectAttempt += 1;

    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = null;
      if (this.disposed) return;
      void this.ensureRegisteredOnDaemon()
        .then((snapshot) => {
          if (this.disposed) return;
          this.reconcileSnapshotJobState(snapshot);
          this.updateCachedStatus(snapshot.status);
          this.callbacks.onStatusChange?.(this.cloneLastStatus());
        })
        .catch(() => {
          // Daemon still unavailable; connectSse will retry with backoff.
        })
        .finally(() => {
          if (!this.disposed) {
            this.connectSse();
          }
        });
    }, delayMs);
    this.sseReconnectTimer.unref();
  }

  private handleSseFrame(rawFrame: string): void {
    const parsed = parseSseFrame(rawFrame, this.printerId);
    if (!parsed) {
      return;
    }

    if (parsed.kind === "daemon.snapshot") {
      if (parsed.matched) {
        this.registered = true;
        if (parsed.status) {
          this.updateCachedStatus(parsed.status);
          this.callbacks.onStatusChange?.(this.cloneLastStatus());
        }
        this.reconcileSnapshotJobState({
          printerId: this.printerId,
          activeJobId: parsed.activeJobId,
          lastTerminalJob: parsed.lastTerminalJob,
          status: parsed.status ?? this.lastStatus,
        });
      } else {
        // Daemon restarted without this printer registered yet -> re-register and reconcile lost job!
        this.registered = false;
        const recovery = {
          generation: this.controlGeneration,
          externalRev: ++this.statusExternalRev,
          pollSeq: this.nextPollSeq,
        };
        this.propagateObservedOfflineBeforeEnsure(this.sessionLostStatus());
        void this.ensureRegisteredOnDaemon()
          .then((snapshot) => {
            if (this.disposed || this.isStalePoll(recovery)) return;
            this.reconcileSnapshotJobState(snapshot);
            this.updateCachedStatus(snapshot.status);
            this.callbacks.onStatusChange?.(this.cloneLastStatus());
          })
          .catch(() => {});
      }
      return;
    }

    if (parsed.kind === "printer.status") {
      const prevState = this.lastStatus.state;
      this.updateCachedStatus(parsed.status);
      this.callbacks.onStatusChange?.(this.cloneLastStatus());
      const activeJobId = parsed.activeJobId ?? this.knownActiveJobId;
      if (activeJobId) {
        try {
          if (parsed.status.state === "paused" && prevState !== "paused") {
            this.callbacks.onJobPaused?.(this.printerId, activeJobId);
          } else if (
            (parsed.status.state === "printing" ||
              parsed.status.state === "heating") &&
            prevState === "paused"
          ) {
            this.callbacks.onJobResumed?.(this.printerId, activeJobId);
          }
        } catch (err) {
          console.error(
            `[marlin-ipc] Pause/resume job callback failed (${parsed.status.state} ${activeJobId} on ${this.printerId})`,
            err,
          );
        }
      }
      return;
    }

    if (parsed.kind === "job.completed") {
      this.controlGeneration += 1;
      this.emitTerminalJobOnce(parsed.jobId, "completed");
      return;
    }

    if (parsed.kind === "job.failed") {
      this.controlGeneration += 1;
      this.emitTerminalJobOnce(parsed.jobId, "failed", parsed.reason);
      return;
    }

    if (parsed.kind === "job.canceled") {
      this.controlGeneration += 1;
      this.emitTerminalJobOnce(parsed.jobId, "canceled");
    }
  }

  private reconcileSnapshotJobState(snapshot: DaemonSnapshotPayload): void {
    if (this.disposed) {
      return;
    }
    if (snapshot.activeJobId !== null) {
      this.knownActiveJobId = snapshot.activeJobId;
      return;
    }
    if (this.knownActiveJobId === null) {
      return;
    }

    const trackedJobId = this.knownActiveJobId;
    const terminal = snapshot.lastTerminalJob;
    if (terminal && terminal.jobId === trackedJobId) {
      this.emitTerminalJobOnce(
        terminal.jobId,
        terminal.outcome,
        terminal.reason ?? "serial_print_failed",
      );
      return;
    }

    // Daemon restarted/crashed mid-print and no longer has this active job or terminal outcome.
    this.emitTerminalJobOnce(trackedJobId, "failed", "serial_daemon_job_lost");
  }

  private emitTerminalJobOnce(
    jobId: string,
    outcome: "completed" | "failed" | "canceled",
    reason?: string,
  ): void {
    const wasTrackedActive = this.knownActiveJobId === jobId;
    if (wasTrackedActive) {
      this.knownActiveJobId = null;
    }
    if (!this.markTerminalJobOnce(jobId)) {
      return;
    }
    try {
      if (outcome === "completed") {
        this.callbacks.onJobCompleted?.(this.printerId, jobId);
      } else if (outcome === "canceled") {
        this.callbacks.onJobCanceled?.(this.printerId, jobId);
      } else {
        this.callbacks.onJobFailed?.(
          this.printerId,
          jobId,
          reason ?? "serial_print_failed",
        );
      }
    } catch (err) {
      // Roll back terminal dedup and restore active-job tracking (unless a newer job
      // already took ownership) so the next snapshot/reconciliation redelivers the outcome.
      this.unmarkTerminalJob(jobId);
      if (this.knownActiveJobId === null) {
        this.knownActiveJobId = jobId;
      }
      console.error(
        `[marlin-ipc] Terminal job callback failed (${outcome} ${jobId} on ${this.printerId}); will retry on next snapshot`,
        err,
      );
    }
  }

  private markTerminalJobOnce(jobId: string): boolean {
    if (this.emittedTerminalJobs.has(jobId)) {
      return false;
    }
    this.emittedTerminalJobs.add(jobId);
    this.emittedTerminalOrder.push(jobId);
    while (this.emittedTerminalOrder.length > MAX_TRACKED_TERMINAL_JOBS) {
      const oldest = this.emittedTerminalOrder.shift();
      if (oldest) {
        this.emittedTerminalJobs.delete(oldest);
      }
    }
    return true;
  }

  private unmarkTerminalJob(jobId: string): void {
    this.emittedTerminalJobs.delete(jobId);
    const idx = this.emittedTerminalOrder.indexOf(jobId);
    if (idx !== -1) {
      this.emittedTerminalOrder.splice(idx, 1);
    }
  }

  private stampObserved(status: PrinterStatus): PrinterStatus {
    if (this.callbacks.stampObservedStatus) {
      return this.callbacks.stampObservedStatus(status);
    }
    this.localStatusRev += 1;
    return {
      ...status,
      temperatures: { ...status.temperatures },
      statusRev: this.localStatusRev,
    };
  }

  private cloneLastStatus(): PrinterStatus {
    if (this.callbacks.cloneTrustedStatus) {
      return this.callbacks.cloneTrustedStatus(this.lastStatus);
    }
    return {
      ...this.lastStatus,
      temperatures: { ...this.lastStatus.temperatures },
    };
  }

  private updateCachedStatus(
    status: PrinterStatus,
    authoritative = true,
  ): void {
    if (authoritative) {
      this.statusExternalRev += 1;
    }
    // Never fabricate thermal availability or substitute snapshot `updatedAt` for missing readings (A02).
    // When transitioning from `offline` to an online state, never inherit stale offline thermal
    // availability or timestamps if a payload omits explicit fields.
    const reconnectedFromOffline =
      this.lastStatus.state === "offline" && status.state !== "offline";
    const hasExplicitPerSensor =
      status.nozzleTempAvailable !== undefined ||
      status.bedTempAvailable !== undefined;
    const nozzleTempAvailable = hasExplicitPerSensor
      ? (status.nozzleTempAvailable ?? false)
      : status.temperaturesAvailable !== undefined
        ? status.temperaturesAvailable
        : reconnectedFromOffline
          ? false
          : (this.lastStatus.nozzleTempAvailable ??
            this.lastStatus.temperaturesAvailable ??
            false);
    const bedTempAvailable = hasExplicitPerSensor
      ? (status.bedTempAvailable ?? false)
      : status.temperaturesAvailable !== undefined
        ? status.temperaturesAvailable
        : reconnectedFromOffline
          ? false
          : (this.lastStatus.bedTempAvailable ??
            this.lastStatus.temperaturesAvailable ??
            false);
    const temperaturesAvailable =
      status.temperaturesAvailable !== undefined
        ? status.temperaturesAvailable && nozzleTempAvailable && bedTempAvailable
        : nozzleTempAvailable && bedTempAvailable;
    const nozzleTempUpdatedAt = !nozzleTempAvailable
      ? null
      : status.nozzleTempUpdatedAt !== undefined
        ? status.nozzleTempUpdatedAt
        : reconnectedFromOffline
          ? (status.temperaturesUpdatedAt ?? null)
          : (status.temperaturesUpdatedAt ??
            this.lastStatus.nozzleTempUpdatedAt ??
            this.lastStatus.temperaturesUpdatedAt ??
            null);
    const bedTempUpdatedAt = !bedTempAvailable
      ? null
      : status.bedTempUpdatedAt !== undefined
        ? status.bedTempUpdatedAt
        : reconnectedFromOffline
          ? (status.temperaturesUpdatedAt ?? null)
          : (status.temperaturesUpdatedAt ??
            this.lastStatus.bedTempUpdatedAt ??
            this.lastStatus.temperaturesUpdatedAt ??
            null);
    const latestPerSensorUpdatedAt =
      nozzleTempUpdatedAt !== null && bedTempUpdatedAt !== null
        ? nozzleTempUpdatedAt >= bedTempUpdatedAt
          ? nozzleTempUpdatedAt
          : bedTempUpdatedAt
        : (nozzleTempUpdatedAt ?? bedTempUpdatedAt);
    const temperaturesUpdatedAt =
      !nozzleTempAvailable && !bedTempAvailable
        ? null
        : status.temperaturesUpdatedAt !== undefined
          ? status.temperaturesUpdatedAt
          : reconnectedFromOffline
            ? latestPerSensorUpdatedAt
            : (latestPerSensorUpdatedAt ??
              this.lastStatus.temperaturesUpdatedAt ??
              null);

    const normalized: PrinterStatus = {
      ...status,
      temperaturesAvailable,
      temperaturesUpdatedAt,
      nozzleTempAvailable,
      bedTempAvailable,
      nozzleTempUpdatedAt,
      bedTempUpdatedAt,
    };
    this.lastStatus = this.stampObserved(normalized);
  }
}

type ParsedSseFrame =
  | {
      kind: "daemon.snapshot";
      matched: false;
    }
  | {
      kind: "daemon.snapshot";
      matched: true;
      status: PrinterStatus | null;
      activeJobId: string | null;
      lastTerminalJob: TerminalJobPayload | null;
    }
  | {
      kind: "printer.status";
      status: PrinterStatus;
      activeJobId: string | null;
    }
  | {
      kind: "job.completed";
      jobId: string;
    }
  | {
      kind: "job.failed";
      jobId: string;
      reason: string;
    }
  | {
      kind: "job.canceled";
      jobId: string;
    };

function parseSseFrame(
  rawFrame: string,
  printerId: string,
): ParsedSseFrame | null {
  try {
    const lines = rawFrame.split("\n");
    let eventName = "";
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith(":") || line.length === 0) {
        continue;
      }
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) {
      return null;
    }

    const payload: unknown = JSON.parse(dataLines.join("\n"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return null;
    }

    if (eventName === "daemon.snapshot") {
      const data = payload as DaemonStatusPayload;
      if (!Array.isArray(data.printers)) {
        return null;
      }
      const match = data.printers.find(
        (p): p is DaemonSnapshotPayload =>
          p !== null &&
          typeof p === "object" &&
          (p as { printerId?: unknown }).printerId === printerId,
      );
      if (!match) {
        return { kind: "daemon.snapshot", matched: false };
      }
      const parsed = PrinterStatusSchema.safeParse(match.status);
      return {
        kind: "daemon.snapshot",
        matched: true,
        status: parsed.success ? parsed.data : null,
        activeJobId:
          typeof match.activeJobId === "string" ? match.activeJobId : null,
        lastTerminalJob: parseTerminalJob(
          (match as unknown as Record<string, unknown>)["lastTerminalJob"],
        ),
      };
    }

    const record = payload as Record<string, unknown>;
    if (eventName === "printer.status") {
      const rawSnapshot = record["snapshot"];
      const snapshot =
        rawSnapshot &&
        typeof rawSnapshot === "object" &&
        !Array.isArray(rawSnapshot)
          ? (rawSnapshot as Record<string, unknown>)
          : undefined;
      if (!snapshot || snapshot["printerId"] !== printerId) {
        return null;
      }
      const parsed = PrinterStatusSchema.safeParse(snapshot["status"]);
      if (!parsed.success) {
        return null;
      }
      return {
        kind: "printer.status",
        status: parsed.data,
        activeJobId:
          typeof snapshot["activeJobId"] === "string"
            ? snapshot["activeJobId"]
            : null,
      };
    }

    if (eventName === "job.completed") {
      if (
        record["printerId"] === printerId &&
        typeof record["jobId"] === "string"
      ) {
        return { kind: "job.completed", jobId: record["jobId"] };
      }
      return null;
    }

    if (eventName === "job.failed") {
      if (
        record["printerId"] === printerId &&
        typeof record["jobId"] === "string"
      ) {
        const reason =
          typeof record["reason"] === "string"
            ? record["reason"].slice(0, 160)
            : "serial_print_failed";
        return { kind: "job.failed", jobId: record["jobId"], reason };
      }
      return null;
    }

    if (eventName === "job.canceled") {
      if (
        record["printerId"] === printerId &&
        typeof record["jobId"] === "string"
      ) {
        return { kind: "job.canceled", jobId: record["jobId"] };
      }
      return null;
    }

    return null;
  } catch {
    // Ignore malformed SSE frames so live telemetry keeps flowing.
    return null;
  }
}

function parseSnapshotEnvelope(body: unknown): DaemonSnapshotPayload {
  if (!body || typeof body !== "object") {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "invalid_daemon_response",
    });
  }
  const snapshot = (body as Record<string, unknown>)["snapshot"];
  if (!snapshot || typeof snapshot !== "object") {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "missing_daemon_snapshot",
    });
  }
  const snapRecord = snapshot as Record<string, unknown>;
  const parsedStatus = PrinterStatusSchema.safeParse(snapRecord["status"]);
  if (typeof snapRecord["printerId"] !== "string" || !parsedStatus.success) {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "invalid_daemon_status",
    });
  }
  return {
    printerId: snapRecord["printerId"],
    activeJobId:
      typeof snapRecord["activeJobId"] === "string"
        ? snapRecord["activeJobId"]
        : null,
    lastTerminalJob: parseTerminalJob(snapRecord["lastTerminalJob"]),
    status: parsedStatus.data,
  };
}

function parseTerminalJob(raw: unknown): TerminalJobPayload | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const outcome = rec["outcome"];
  if (
    typeof rec["jobId"] !== "string" ||
    (outcome !== "completed" &&
      outcome !== "failed" &&
      outcome !== "canceled") ||
    typeof rec["finishedAt"] !== "string"
  ) {
    return null;
  }
  return {
    jobId: rec["jobId"],
    outcome,
    reason:
      typeof rec["reason"] === "string" ? rec["reason"].slice(0, 160) : null,
    finishedAt: rec["finishedAt"],
  };
}

function mapIpcHttpError(statusCode: number, body: unknown): AppError {
  const errCode =
    body &&
    typeof body === "object" &&
    typeof (body as Record<string, unknown>)["error"] === "string"
      ? ((body as Record<string, unknown>)["error"] as string)
      : "";

  if (statusCode === 401 || statusCode === 403) {
    return new AppError("SERIAL_DAEMON_UNAVAILABLE", 503, {
      reason: "ipc_auth_failed",
    });
  }
  if (statusCode === 404) {
    return new AppError("PRINTER_NOT_FOUND", 404, {
      reason: errCode || "printer_not_registered",
    });
  }
  if (statusCode === 409) {
    return new AppError("PRINTER_BUSY", 409, {
      reason: errCode || "printer_busy",
    });
  }
  if (statusCode === 503 && errCode === "PRINTER_OFFLINE") {
    return new AppError("PRINTER_OFFLINE", 503);
  }
  if (statusCode === 503 && errCode === "DAEMON_SHUTTING_DOWN") {
    return new AppError("SERIAL_DAEMON_UNAVAILABLE", 503, {
      reason: "daemon_shutting_down",
    });
  }
  if (statusCode === 422 && errCode === "GCODE_CHECKSUM_MISMATCH") {
    return new AppError("GCODE_CHECKSUM_MISMATCH", 422);
  }
  if (statusCode === 400) {
    return new AppError("VALIDATION_ERROR", 400, {
      reason: errCode || "invalid_serial_request",
    });
  }
  return new AppError("ADAPTER_ERROR", 502, {
    reason: errCode || "serial_daemon_error",
  });
}

function markPreStartConfirmedNotStarted(err: unknown): unknown {
  if (!(err instanceof AppError)) {
    return err;
  }
  if (
    err.details?.["preStartConfirmedNotStarted"] === false ||
    err.details?.["preStartConfirmedNotStarted"] === true
  ) {
    return err;
  }
  return new AppError(err.code, err.statusCode, {
    ...(err.details ?? {}),
    preStartConfirmedNotStarted: true,
  });
}
