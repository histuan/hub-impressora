import net from "node:net";
import WsClient from "ws";
import {
  AppError,
  type AdapterStartPrintRequest,
  type CameraSource,
  type MoonrakerConnectionConfig,
  type PrinterAdapter,
  type PrinterOperationalState,
  type PrinterStatus,
  type StorageSpaceInfo,
} from "@lapin/shared";
import { markSentToPrinter } from "../core/sent-to-printer.js";
import {
  createPinnedLookup,
  validateUpstreamUrlWithDnsPinning,
  type UpstreamDnsLookup,
  type ValidatedUpstreamTarget,
} from "../net/upstream.js";
import {
  DEFAULT_MOONRAKER_MAX_RESPONSE_BYTES,
  DEFAULT_MOONRAKER_PAUSE_CANCEL_TIMEOUT_MS,
  DEFAULT_MOONRAKER_REQUEST_TIMEOUT_MS,
  DEFAULT_MOONRAKER_RESUME_TIMEOUT_MS,
  DEFAULT_MOONRAKER_UPLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_MOONRAKER_UPLOAD_TIMEOUT_MS,
  requestMoonrakerJson,
  uploadGcodeStreamToMoonraker,
} from "./moonraker-http.js";
import {
  asPlainRecord,
  assertValidSha256,
  buildMoonrakerHttpUrl,
  buildMoonrakerLapinPath,
  buildMoonrakerWsUrl,
  computeEstimatedTotalSec,
  mapMoonrakerOperationalState,
  matchesMoonrakerLapinFilename,
  normalizeMoonrakerBaseUrl,
  parseDiskUsageResponse,
  parseMoonrakerStatusPatch,
  parseOneshotTokenResponse,
  parseWebcamsListResponse,
  resolveMoonrakerCameraUrl,
  sanitizeMoonrakerText,
  sanitizeUploadFilename,
  type MoonrakerRawPrintState,
  type MoonrakerStatusPatch,
} from "./moonraker-protocol.js";

export interface MoonrakerAdapterCallbacks {
  onStatusChange?: (status: PrinterStatus) => void;
  onJobPaused?: (printerId: string, jobId: string) => void;
  onJobResumed?: (printerId: string, jobId: string) => void;
  onJobCompleted?: (printerId: string, jobId: string) => void;
  onJobFailed?: (printerId: string, jobId: string, reason: string) => void;
  onJobCanceled?: (printerId: string, jobId: string) => void;
  onExternalPrintDetected?: (printerId: string, filename: string) => void;
  stampObservedStatus?: (status: PrinterStatus) => PrinterStatus;
  cloneTrustedStatus?: (status: PrinterStatus) => PrinterStatus;
}

export interface MoonrakerWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface MoonrakerAdapterOptions {
  requestTimeoutMs?: number;
  pauseCancelTimeoutMs?: number;
  resumeTimeoutMs?: number;
  statusPollTimeoutMs?: number;
  offlinePollCooldownMs?: number;
  uploadTimeoutMs?: number;
  uploadIdleTimeoutMs?: number;
  wsConnectTimeoutMs?: number;
  wsSubscribeTimeoutMs?: number;
  wsKeepaliveIntervalMs?: number;
  wsInactivityTimeoutMs?: number;
  wsTempRefreshIntervalMs?: number;
  wsTempRefreshTimeoutMs?: number;
  cameraCacheTtlMs?: number;
  maxResponseBytes?: number;
  maxWsMessageBytes?: number;
  reconnectDelaysMs?: readonly number[];
  autoConnect?: boolean;
  createWebSocket?: (
    url: string,
    target: ValidatedUpstreamTarget,
  ) => MoonrakerWebSocketLike;
  dnsLookup?: UpstreamDnsLookup;
  fallbackCameraUrl?: string | null;
}

const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [
  1_000,
  2_000,
  5_000,
  15_000,
];
const DEFAULT_STATUS_POLL_TIMEOUT_MS = 2_000;
const DEFAULT_OFFLINE_POLL_COOLDOWN_MS = 5_000;
const DEFAULT_WS_KEEPALIVE_INTERVAL_MS = 15_000;
const DEFAULT_WS_INACTIVITY_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_WS_MESSAGE_BYTES = 256 * 1024;
const WS_OPEN_READY_STATE = 1;
const DETERMINISTIC_KLIPPY_PRESTART_503_RE =
  /^\s*klippy(?:\s+host)?\s+(?:is\s+)?(?:not\s+connected|not\s+ready|unavailable)\s*\.?\s*$/i;

const THERMAL_QUERY_OBJECTS = {
  extruder: ["temperature", "target"],
  heater_bed: ["temperature", "target"],
} as const;

const SUBSCRIBE_OBJECTS = {
  print_stats: [
    "state",
    "filename",
    "total_duration",
    "print_duration",
    "filament_used",
    "message",
  ],
  display_status: ["progress"],
  extruder: ["temperature", "target"],
  heater_bed: ["temperature", "target"],
} as const;

export class MoonrakerAdapter implements PrinterAdapter {
  public readonly printerId: string;
  private readonly config: MoonrakerConnectionConfig;
  private readonly baseUrl: URL;
  private readonly callbacks: MoonrakerAdapterCallbacks;
  private readonly requestTimeoutMs: number;
  private readonly pauseCancelTimeoutMs: number;
  private readonly resumeTimeoutMs: number;
  private readonly statusPollTimeoutMs: number;
  private readonly offlinePollCooldownMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly uploadIdleTimeoutMs: number;
  private readonly wsConnectTimeoutMs: number;
  private readonly wsSubscribeTimeoutMs: number;
  private readonly wsKeepaliveIntervalMs: number;
  private readonly wsInactivityTimeoutMs: number;
  private readonly wsTempRefreshIntervalMs: number;
  private readonly wsTempRefreshTimeoutMs: number;
  private readonly cameraCacheTtlMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxWsMessageBytes: number;
  private readonly reconnectDelaysMs: readonly number[];
  private readonly createWebSocket: (
    url: string,
    target: ValidatedUpstreamTarget,
  ) => MoonrakerWebSocketLike;
  private readonly dnsLookup: UpstreamDnsLookup | undefined;
  private fallbackCameraUrl: string | null;
  private cachedCameraSource: {
    source: CameraSource | null;
    expiresAtMs: number;
  } | null = null;

  private readonly disposeController = new AbortController();
  private disposed = false;

  // Live telemetry state
  private rawPrintState: MoonrakerRawPrintState | null = null;
  private state: PrinterOperationalState = "offline";
  private nozzleCurrent = 0;
  private nozzleTarget = 0;
  private bedCurrent = 0;
  private bedTarget = 0;
  private nozzleTempAvailable = false;
  private bedTempAvailable = false;
  private nozzleTempUpdatedAt: string | null = null;
  private bedTempUpdatedAt: string | null = null;
  private nozzleTempUpdatedAtMs = 0;
  private bedTempUpdatedAtMs = 0;
  private temperaturesUpdatedAt: string | null = null;
  private progress = 0;
  private currentFilename: string | null = null;
  private lastObservedFilename: string | null = null;
  private printDurationSec = 0;
  private message: string | null = null;
  private updatedAt = new Date().toISOString();
  private localStatusRev = 0;
  private cachedStatus: PrinterStatus;

  // Active Hub job tracking & external print guards
  private activeHubJobId: string | null = null;
  private activeHubFilename: string | null = null;
  private startingHubJob = false;
  private hubJobConfirmedPrinting = false;
  private hubJobFilenameObserved = false;
  private hubJobTerminalObservedDuringStart = false;
  private attachedJobAwaitingFilename = false;
  private cancelRequested = false;
  private externalPrintActive = false;
  private externalEventVersion = 0;
  private uploadAbortController: AbortController | null = null;
  private klippyShutdown = false;
  private controlGeneration = 0;

  // WebSocket lifecycle state
  private ws: MoonrakerWebSocketLike | null = null;
  private wsGeneration = 0;
  private wsSubscribed = false;
  private pendingSubscribeId: number | null = null;
  private pendingTempRefreshId: number | null = null;
  private lastTempRefreshRequestMs = 0;
  private nextRpcId = 1;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsConnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsSubscribeTimer: ReturnType<typeof setTimeout> | null = null;
  private wsKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private wsTempRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private lastWsActivityMs = 0;
  private lastOneshotToken: string | undefined = undefined;
  private inFlightStatusPoll: Promise<void> | null = null;
  private lastPollFailureMs = 0;

  constructor(
    printerId: string,
    config: MoonrakerConnectionConfig,
    callbacks: MoonrakerAdapterCallbacks = {},
    options: MoonrakerAdapterOptions = {},
  ) {
    this.printerId = printerId;
    this.config = config;
    this.baseUrl = normalizeMoonrakerBaseUrl(config.baseUrl);
    this.callbacks = callbacks;

    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_MOONRAKER_REQUEST_TIMEOUT_MS;
    this.pauseCancelTimeoutMs =
      options.pauseCancelTimeoutMs ?? DEFAULT_MOONRAKER_PAUSE_CANCEL_TIMEOUT_MS;
    this.resumeTimeoutMs =
      options.resumeTimeoutMs ?? DEFAULT_MOONRAKER_RESUME_TIMEOUT_MS;
    this.statusPollTimeoutMs =
      options.statusPollTimeoutMs ??
      Math.min(this.requestTimeoutMs, DEFAULT_STATUS_POLL_TIMEOUT_MS);
    this.offlinePollCooldownMs =
      options.offlinePollCooldownMs ?? DEFAULT_OFFLINE_POLL_COOLDOWN_MS;
    this.uploadTimeoutMs =
      options.uploadTimeoutMs ?? DEFAULT_MOONRAKER_UPLOAD_TIMEOUT_MS;
    this.uploadIdleTimeoutMs =
      options.uploadIdleTimeoutMs ?? DEFAULT_MOONRAKER_UPLOAD_IDLE_TIMEOUT_MS;
    this.wsConnectTimeoutMs =
      options.wsConnectTimeoutMs ?? this.requestTimeoutMs;
    this.wsSubscribeTimeoutMs =
      options.wsSubscribeTimeoutMs ?? this.requestTimeoutMs;
    this.wsKeepaliveIntervalMs =
      options.wsKeepaliveIntervalMs ?? DEFAULT_WS_KEEPALIVE_INTERVAL_MS;
    this.wsInactivityTimeoutMs =
      options.wsInactivityTimeoutMs ?? DEFAULT_WS_INACTIVITY_TIMEOUT_MS;
    this.wsTempRefreshIntervalMs =
      options.wsTempRefreshIntervalMs ??
      Math.min(30_000, Math.max(this.wsKeepaliveIntervalMs, 100) * 2);
    const defaultWsTempRefreshTimeoutMs = Math.min(
      10_000,
      Math.max(50, Math.floor(this.wsTempRefreshIntervalMs / 2)),
    );
    this.wsTempRefreshTimeoutMs =
      options.wsTempRefreshTimeoutMs !== undefined &&
      Number.isFinite(options.wsTempRefreshTimeoutMs) &&
      options.wsTempRefreshTimeoutMs > 0
        ? options.wsTempRefreshTimeoutMs
        : defaultWsTempRefreshTimeoutMs;
    this.cameraCacheTtlMs = options.cameraCacheTtlMs ?? 0;
    this.maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MOONRAKER_MAX_RESPONSE_BYTES;
    this.maxWsMessageBytes =
      options.maxWsMessageBytes ?? DEFAULT_MAX_WS_MESSAGE_BYTES;
    this.reconnectDelaysMs =
      options.reconnectDelaysMs && options.reconnectDelaysMs.length > 0
        ? options.reconnectDelaysMs
        : DEFAULT_RECONNECT_DELAYS_MS;
    this.createWebSocket =
      options.createWebSocket ??
      ((url: string, target: ValidatedUpstreamTarget) =>
        createPinnedMoonrakerWebSocket(url, target, {
          handshakeTimeoutMs: this.wsConnectTimeoutMs,
          maxPayloadBytes: this.maxWsMessageBytes,
        }));
    this.dnsLookup = options.dnsLookup;
    this.fallbackCameraUrl =
      options.fallbackCameraUrl !== undefined
        ? options.fallbackCameraUrl
        : null;
    this.cachedStatus = this.stampObserved(this.buildRawStatus());

    if (options.autoConnect !== false) {
      this.startWebSocketConnection();
    }
  }

  async getStatus(options?: { bypassCooldown?: boolean }): Promise<PrinterStatus> {
    if (this.disposed) {
      return this.snapshotStatus("offline");
    }

    if (this.wsSubscribed || this.klippyShutdown) {
      return this.snapshotStatus();
    }

    // Avoid blocking UI/API requests repeatedly when Moonraker is powered off;
    // the background WebSocket reconnect loop will restore live telemetry once reachable.
    if (
      !options?.bypassCooldown &&
      this.lastPollFailureMs > 0 &&
      Date.now() - this.lastPollFailureMs < this.offlinePollCooldownMs
    ) {
      return this.snapshotStatus();
    }

    if (!this.inFlightStatusPoll) {
      this.inFlightStatusPoll = this.pollStatusOnce().finally(() => {
        this.inFlightStatusPoll = null;
      });
    }
    await this.inFlightStatusPoll;
    return this.snapshotStatus();
  }

  private async pollStatusOnce(): Promise<void> {
    const generation = this.controlGeneration;
    try {
      const url = buildMoonrakerHttpUrl(this.baseUrl, "/printer/objects/query", {
        print_stats: "",
        display_status: "",
        extruder: "",
        heater_bed: "",
      });
      const response = await requestMoonrakerJson({
        method: "GET",
        url,
        ...(this.config.apiKey !== undefined
          ? { apiKey: this.config.apiKey }
          : {}),
        timeoutMs: this.statusPollTimeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        signal: this.disposeController.signal,
      });

      if (
        this.disposed ||
        this.wsSubscribed ||
        this.klippyShutdown ||
        generation !== this.controlGeneration
      ) {
        return;
      }

      if (response.statusCode < 200 || response.statusCode >= 300) {
        if (response.statusCode === 503 || response.statusCode === 400) {
          const klippyState = await this.probeKlippyState();
          if (
            this.disposed ||
            this.wsSubscribed ||
            this.klippyShutdown ||
            generation !== this.controlGeneration
          ) {
            return;
          }
          if (klippyState === "shutdown") {
            this.enterKlippyShutdownState(true);
            return;
          }
        }
        this.lastPollFailureMs = Date.now();
        this.markOffline("Moonraker unavailable", this.state !== "offline");
        return;
      }

      const root = asPlainRecord(response.body);
      const result = asPlainRecord(root?.["result"]);
      const patch = parseMoonrakerStatusPatch(
        result?.["status"],
        this.secretValues(),
      );
      if (!patch) {
        this.lastPollFailureMs = Date.now();
        this.markOffline("Invalid Moonraker status", this.state !== "offline");
        return;
      }

      this.lastPollFailureMs = 0;
      const prevState = this.state;
      if (prevState === "offline") {
        this.invalidateThermalAvailability();
      }
      this.applyStatusPatch(patch, false);
      if (!this.disposed && this.state !== prevState) {
        this.emitStatus();
      }
    } catch {
      if (
        this.disposed ||
        this.wsSubscribed ||
        this.klippyShutdown ||
        generation !== this.controlGeneration
      ) {
        return;
      }
      this.lastPollFailureMs = Date.now();
      this.markOffline("Moonraker unavailable", this.state !== "offline");
    }
  }

  /**
   * Re-attaches an already active Hub job after a lapin-hub restart so live WebSocket
   * telemetry continues tracking completion/failure without falsely flagging an external print.
   * Keeps `hubJobConfirmedPrinting` false by default until Moonraker confirms the exact `lapin/` file.
   */
  attachActiveJob(
    jobId: string,
    filename?: string | null,
    options?: { confirmedPrinting?: boolean },
  ): void {
    if (this.disposed) {
      return;
    }
    const confirmed = options?.confirmedPrinting ?? false;
    this.activeHubJobId = jobId;
    this.activeHubFilename = filename ? sanitizeUploadFilename(filename) : null;
    this.startingHubJob = false;
    this.hubJobConfirmedPrinting = confirmed;
    this.hubJobFilenameObserved = confirmed;
    this.hubJobTerminalObservedDuringStart = false;
    this.attachedJobAwaitingFilename = !confirmed && this.activeHubFilename !== null;
    this.cancelRequested = false;
    this.externalPrintActive = false;
  }

  /**
   * Releases an attached Hub job when startup reconciliation marks it failed/offline,
   * preventing stale job IDs from firing callbacks if the printer reconnects later.
   */
  detachActiveJob(jobId?: string): void {
    if (jobId === undefined || this.activeHubJobId === jobId) {
      this.activeHubJobId = null;
      this.activeHubFilename = null;
      this.startingHubJob = false;
      this.hubJobConfirmedPrinting = false;
      this.hubJobFilenameObserved = false;
      this.hubJobTerminalObservedDuringStart = false;
      this.attachedJobAwaitingFilename = false;
      this.cancelRequested = false;
    }
  }

  /**
   * Synchronizes live `profile.cameraUrl` updates without tearing down an active WebSocket/print.
   */
  setFallbackCameraUrl(cameraUrl: string | null): void {
    this.fallbackCameraUrl = cameraUrl;
    this.cachedCameraSource = null;
  }

  async checkStorage(): Promise<StorageSpaceInfo> {
    this.assertNotDisposed();

    const url = buildMoonrakerHttpUrl(this.baseUrl, "/server/files/directory", {
      path: "gcodes",
    });

    const response = await requestMoonrakerJson({
      method: "GET",
      url,
      ...(this.config.apiKey !== undefined ? { apiKey: this.config.apiKey } : {}),
      timeoutMs: this.requestTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      signal: this.disposeController.signal,
    });

    if (response.statusCode === 401 || response.statusCode === 403) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Moonraker authentication failed",
      });
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Moonraker storage check failed",
      });
    }

    return parseDiskUsageResponse(response.body);
  }

  async startPrint(request: AdapterStartPrintRequest): Promise<void> {
    this.assertNotDisposed();

    if (
      this.externalPrintActive ||
      this.state === "printing" ||
      this.state === "paused" ||
      this.state === "heating"
    ) {
      throw new AppError("PRINTER_BUSY", 409, { state: this.state, sentToPrinter: false });
    }
    const externalVersionBefore = this.externalEventVersion;

    const safeSha256 = assertValidSha256(request.sha256);
    const safeFilename = sanitizeUploadFilename(request.filename);

    // Defense-in-depth storage guard against K1 Max 8 GB internal storage lockup
    // (includes incoming upload file size so low minFreeStorageMb thresholds cannot fill eMMC).
    // Runs strictly before any POST /server/files/upload request leaves the Hub.
    let storage: StorageSpaceInfo;
    try {
      storage = await this.checkStorage();
    } catch (err) {
      throw markSentToPrinter(markPreStartConfirmedNotStarted(err), false);
    }
    this.assertNotDisposed();
    const stateAfterStorageCheck = this.snapshotStatus().state;
    if (
      this.externalPrintActive ||
      this.externalEventVersion !== externalVersionBefore ||
      stateAfterStorageCheck === "printing" ||
      stateAfterStorageCheck === "paused" ||
      stateAfterStorageCheck === "heating"
    ) {
      throw new AppError("BED_NOT_CONFIRMED", 409, {
        reason: "External print activity detected before upload",
        sentToPrinter: false,
      });
    }
    const minRequiredBytes =
      this.config.minFreeStorageMb * 1024 * 1024 + (request.sizeBytes ?? 0);
    if (storage.freeBytes < minRequiredBytes) {
      throw new AppError("PRINTER_STORAGE_LOW", 409, {
        freeBytes: storage.freeBytes,
        requiredBytes: minRequiredBytes,
        sentToPrinter: false,
      });
    }

    // Reserve active Hub job BEFORE uploading so a rapid WebSocket `printing` event
    // during upload completion is never misclassified as an external print.
    this.controlGeneration += 1;
    this.startingHubJob = true;
    this.activeHubJobId = request.jobId;
    this.activeHubFilename = safeFilename;
    this.hubJobConfirmedPrinting = false;
    this.hubJobFilenameObserved = false;
    this.hubJobTerminalObservedDuringStart = false;
    this.attachedJobAwaitingFilename = false;
    this.cancelRequested = false;

    const uploadUrl = buildMoonrakerHttpUrl(
      this.baseUrl,
      "/server/files/upload",
    );
    const uploadController = new AbortController();
    const onDisposeAbort = () => uploadController.abort();
    this.disposeController.signal.addEventListener("abort", onDisposeAbort, {
      once: true,
    });
    this.uploadAbortController = uploadController;

    try {
      const response = await uploadGcodeStreamToMoonraker({
        url: uploadUrl,
        ...(this.config.apiKey !== undefined
          ? { apiKey: this.config.apiKey }
          : {}),
        filePath: request.filePath,
        filename: safeFilename,
        sha256: safeSha256,
        root: "gcodes",
        remotePath: "lapin",
        print: true,
        timeoutMs: this.uploadTimeoutMs,
        idleTimeoutMs: this.uploadIdleTimeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        signal: uploadController.signal,
      });

      if (response.statusCode === 422) {
        throw new AppError("GCODE_CHECKSUM_MISMATCH", 422);
      }
      if (response.statusCode === 401 || response.statusCode === 403) {
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "Moonraker authentication failed",
          preStartConfirmedNotStarted: true,
        });
      }
      if (response.statusCode === 503) {
        const errBody = asPlainRecord(response.body);
        const errObj = asPlainRecord(errBody?.["error"]);
        const rawMsg =
          typeof errObj?.["message"] === "string"
            ? errObj["message"]
            : typeof errBody?.["message"] === "string"
              ? errBody["message"]
              : "";
        if (/timed?\s*out|timeout/i.test(rawMsg)) {
          throw new AppError("ADAPTER_ERROR", 504, {
            reason: "Moonraker upload timed out upstream",
          });
        }
        const hasAnyStartTelemetry =
          this.hubJobConfirmedPrinting ||
          this.hubJobFilenameObserved ||
          this.hubJobTerminalObservedDuringStart;
        if (
          !hasAnyStartTelemetry &&
          !this.klippyShutdown &&
          DETERMINISTIC_KLIPPY_PRESTART_503_RE.test(rawMsg)
        ) {
          throw new AppError("PRINTER_OFFLINE", 503, {
            reason: "Moonraker printer unavailable",
            preStartConfirmedNotStarted: true,
          });
        }
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "MOONRAKER_UPLOAD_503_AMBIGUOUS",
        });
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "Moonraker upload failed",
        });
      }

      const uploadBody = asPlainRecord(response.body);
      const uploadResult = asPlainRecord(uploadBody?.["result"]);
      const printStarted =
        uploadResult?.["print_started"] ?? uploadBody?.["print_started"];
      const printQueued =
        uploadResult?.["print_queued"] ?? uploadBody?.["print_queued"];
      const hasLiveStartTelemetry =
        (this.hubJobConfirmedPrinting && this.hubJobFilenameObserved) ||
        this.hubJobTerminalObservedDuringStart;
      const hasAnyStartTelemetry =
        this.hubJobConfirmedPrinting ||
        this.hubJobFilenameObserved ||
        this.hubJobTerminalObservedDuringStart;

      if (printQueued === true) {
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "MOONRAKER_PRINT_QUEUED",
          moonrakerPrintQueued: true,
        });
      }
      if (printStarted === false) {
        if (printQueued === false && !hasAnyStartTelemetry) {
          throw new AppError("ADAPTER_ERROR", 502, {
            reason: "Moonraker uploaded file but did not start or queue print",
            preStartConfirmedNotStarted: true,
          });
        }
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "MOONRAKER_START_UNCONFIRMED",
        });
      }
      if (printStarted !== true && !hasLiveStartTelemetry) {
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "MOONRAKER_START_UNCONFIRMED",
        });
      }

      this.startingHubJob = false;
      this.hubJobTerminalObservedDuringStart = false;
      this.externalPrintActive = false;

      // If a terminal WS event (e.g. immediate START_PRINT error, Klippy shutdown,
      // cancel, or ultra-short completion) already finalized this job while the HTTP
      // upload response was in flight, preserve the live terminal/error state.
      if (this.activeHubJobId !== request.jobId) {
        return;
      }

      if (!this.hubJobConfirmedPrinting) {
        this.rawPrintState = null;
        this.state = "heating";
        this.currentFilename = buildMoonrakerLapinPath(safeFilename);
        this.progress = 0;
        this.printDurationSec = 0;
        this.message = "Starting print";
        this.recordStatusObservation();
        this.emitStatus();
      }
    } catch (err) {
      this.startingHubJob = false;
      this.activeHubJobId = null;
      this.activeHubFilename = null;
      this.hubJobConfirmedPrinting = false;
      this.hubJobFilenameObserved = false;
      this.hubJobTerminalObservedDuringStart = false;
      this.attachedJobAwaitingFilename = false;
      if (uploadController.signal.aborted && !this.disposed) {
        throw new AppError("BED_NOT_CONFIRMED", 409, {
          reason: "External print activity detected during upload",
        });
      }
      throw err;
    } finally {
      this.hubJobTerminalObservedDuringStart = false;
      this.disposeController.signal.removeEventListener("abort", onDisposeAbort);
      if (this.uploadAbortController === uploadController) {
        this.uploadAbortController = null;
      }
    }
  }

  async pause(): Promise<void> {
    this.assertNotDisposed();
    const generation = this.controlGeneration;
    const jobId = this.activeHubJobId;
    await this.sendPrintControlCommand("/printer/print/pause", "pause");
    if (
      this.disposed ||
      this.controlGeneration !== generation ||
      this.cancelRequested ||
      this.klippyShutdown ||
      (jobId !== null && this.activeHubJobId !== jobId)
    ) {
      return;
    }
    this.rawPrintState = "paused";
    this.state = "paused";
    this.message = "Paused";
    this.recordStatusObservation();
    this.emitStatus();
  }

  async resume(): Promise<void> {
    this.assertNotDisposed();
    const generation = this.controlGeneration;
    const jobId = this.activeHubJobId;
    await this.sendPrintControlCommand("/printer/print/resume", "resume");
    if (
      this.disposed ||
      this.controlGeneration !== generation ||
      this.cancelRequested ||
      this.klippyShutdown ||
      (jobId !== null && this.activeHubJobId !== jobId)
    ) {
      return;
    }
    this.rawPrintState = "printing";
    this.state = "printing";
    this.message = "Printing";
    this.recordStatusObservation();
    this.emitStatus();
  }

  async cancel(): Promise<void> {
    this.assertNotDisposed();
    this.controlGeneration += 1;
    this.cancelRequested = true;
    try {
      await this.sendPrintControlCommand("/printer/print/cancel", "cancel");
    } catch (err) {
      this.cancelRequested = false;
      throw err;
    }

    this.activeHubJobId = null;
    this.activeHubFilename = null;
    this.startingHubJob = false;
    this.hubJobConfirmedPrinting = false;
    this.hubJobFilenameObserved = false;
    this.hubJobTerminalObservedDuringStart = false;
    this.attachedJobAwaitingFilename = false;
    this.externalPrintActive = false;
    this.rawPrintState = "cancelled";
    this.state = "idle";
    this.progress = 0;
    this.currentFilename = null;
    // Do NOT clear `lastObservedFilename` on cancel: Klipper preserves `print_stats.filename`
    // after CANCEL_PRINT until SDCARD_RESET_FILE, firmware_restart, or another file replaces it.
    // Preserving it prevents a subsequent LCD reprint (whose delta omits `filename`) from being
    // misclassified as the next Hub upload.
    this.printDurationSec = 0;
    this.message = "Canceled";
    this.recordStatusObservation();
    this.emitStatus();
  }

  async resetError(): Promise<void> {
    this.assertNotDisposed();
    if (
      this.activeHubJobId !== null ||
      this.startingHubJob ||
      this.state === "printing" ||
      this.state === "heating" ||
      this.state === "paused"
    ) {
      throw new AppError("PRINTER_BUSY", 409, { state: this.state });
    }

    if (
      !this.klippyShutdown &&
      (this.state === "offline" || this.rawPrintState === null)
    ) {
      await this.pollStatusOnce();
      this.assertNotDisposed();
      const refreshedState = this.snapshotStatus().state;
      if (
        refreshedState === "printing" ||
        refreshedState === "heating" ||
        refreshedState === "paused"
      ) {
        throw new AppError("PRINTER_BUSY", 409, { state: refreshedState });
      }
      if (refreshedState === "offline" && !this.klippyShutdown) {
        const klippyState = await this.probeKlippyState();
        this.assertNotDisposed();
        if (klippyState === "shutdown") {
          this.klippyShutdown = true;
        } else if (klippyState === null) {
          throw new AppError("PRINTER_OFFLINE", 503, {
            reason: "Moonraker printer unavailable",
          });
        }
      }
    }

    if (this.klippyShutdown) {
      this.controlGeneration += 1;
      await this.sendResetCommand("/printer/firmware_restart");
      this.klippyShutdown = false;
      this.rawPrintState = "standby";
      this.state = "idle";
      this.progress = 0;
      this.currentFilename = null;
      this.lastObservedFilename = null;
      this.printDurationSec = 0;
      this.message = null;
      this.recordStatusObservation();
      this.emitStatus();
      return;
    }

    if (this.rawPrintState === "error" || this.state === "error") {
      this.controlGeneration += 1;
      await this.sendResetCommand("/printer/gcode/script", {
        script: "SDCARD_RESET_FILE",
      });
      this.rawPrintState = "standby";
      this.state = "idle";
      this.progress = 0;
      this.currentFilename = null;
      this.lastObservedFilename = null;
      this.printDurationSec = 0;
      this.message = null;
      this.recordStatusObservation();
      this.emitStatus();
    }
  }

  async getCameraSource(): Promise<CameraSource | null> {
    if (this.disposed) {
      return null;
    }

    if (
      this.cameraCacheTtlMs > 0 &&
      this.cachedCameraSource !== null &&
      Date.now() < this.cachedCameraSource.expiresAtMs
    ) {
      return this.cachedCameraSource.source;
    }

    const storeCache = (source: CameraSource | null): CameraSource | null => {
      if (this.cameraCacheTtlMs > 0 && !this.disposed) {
        this.cachedCameraSource = {
          source,
          expiresAtMs: Date.now() + this.cameraCacheTtlMs,
        };
      }
      return source;
    };

    const inOfflineCooldown =
      this.state === "offline" &&
      this.lastPollFailureMs > 0 &&
      Date.now() - this.lastPollFailureMs < this.offlinePollCooldownMs;

    if (!inOfflineCooldown) {
      try {
        const url = buildMoonrakerHttpUrl(this.baseUrl, "/server/webcams/list");
        const response = await requestMoonrakerJson({
          method: "GET",
          url,
          ...(this.config.apiKey !== undefined
            ? { apiKey: this.config.apiKey }
            : {}),
          timeoutMs: this.statusPollTimeoutMs,
          maxResponseBytes: this.maxResponseBytes,
          signal: this.disposeController.signal,
        });

        if (response.statusCode >= 200 && response.statusCode < 300) {
          const discovered = parseWebcamsListResponse(
            response.body,
            this.baseUrl,
          );
          if (discovered) {
            return storeCache(discovered);
          }
        }
      } catch {
        // Fall through to configured fallback camera URL if Moonraker webcams endpoint fails.
      }
    }

    if (this.fallbackCameraUrl) {
      const resolvedFallback = resolveMoonrakerCameraUrl(
        this.fallbackCameraUrl,
        this.baseUrl,
      );
      if (resolvedFallback) {
        return storeCache({
          streamUrl: resolvedFallback,
          snapshotUrl: resolvedFallback,
        });
      }
    }

    return storeCache(null);
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.cachedCameraSource = null;
    this.wsGeneration += 1;
    this.wsSubscribed = false;
    this.pendingSubscribeId = null;
    this.resetPendingTempRefresh();
    this.disposeController.abort();

    this.clearAllTimers();
    this.closeActiveWebSocket();
  }

  private async sendPrintControlCommand(
    endpointPath: string,
    action: "pause" | "resume" | "cancel",
  ): Promise<void> {
    const url = buildMoonrakerHttpUrl(this.baseUrl, endpointPath);
    const timeoutMs =
      action === "resume" ? this.resumeTimeoutMs : this.pauseCancelTimeoutMs;
    const response = await requestMoonrakerJson({
      method: "POST",
      url,
      ...(this.config.apiKey !== undefined ? { apiKey: this.config.apiKey } : {}),
      timeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      signal: this.disposeController.signal,
    });

    if (response.statusCode === 401 || response.statusCode === 403) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Moonraker authentication failed",
      });
    }
    if (response.statusCode === 503) {
      throw new AppError("PRINTER_OFFLINE", 503, {
        reason: "Moonraker printer unavailable",
      });
    }
    if (response.statusCode === 400 || response.statusCode === 409) {
      throw new AppError("ADAPTER_ERROR", 409, {
        reason: `Moonraker rejected ${action} command`,
      });
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: `Moonraker ${action} failed`,
      });
    }
  }

  private async sendResetCommand(
    endpointPath: string,
    query?: Record<string, string>,
  ): Promise<void> {
    const url = buildMoonrakerHttpUrl(this.baseUrl, endpointPath, query);
    const response = await requestMoonrakerJson({
      method: "POST",
      url,
      ...(this.config.apiKey !== undefined ? { apiKey: this.config.apiKey } : {}),
      timeoutMs: this.pauseCancelTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      signal: this.disposeController.signal,
    });

    if (response.statusCode === 401 || response.statusCode === 403) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Moonraker authentication failed",
      });
    }
    if (response.statusCode === 503) {
      throw new AppError("PRINTER_OFFLINE", 503, {
        reason: "Moonraker printer unavailable",
      });
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Moonraker error reset failed",
      });
    }
  }

  private async probeKlippyState(): Promise<string | null> {
    try {
      const url = buildMoonrakerHttpUrl(this.baseUrl, "/server/info");
      const response = await requestMoonrakerJson({
        method: "GET",
        url,
        ...(this.config.apiKey !== undefined ? { apiKey: this.config.apiKey } : {}),
        timeoutMs: this.statusPollTimeoutMs,
        maxResponseBytes: this.maxResponseBytes,
        signal: this.disposeController.signal,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return null;
      }
      const root = asPlainRecord(response.body);
      const result = asPlainRecord(root?.["result"]);
      const klippyState = result?.["klippy_state"];
      return typeof klippyState === "string" ? klippyState : "";
    } catch {
      return null;
    }
  }

  private startWebSocketConnection(): void {
    if (this.disposed) {
      return;
    }
    this.clearReconnectTimer();
    const generation = ++this.wsGeneration;
    void this.connectWebSocket(generation);
  }

  private async connectWebSocket(generation: number): Promise<void> {
    if (this.disposed || generation !== this.wsGeneration) {
      return;
    }

    this.closeActiveWebSocket();
    this.clearWsHandshakeTimers();
    this.wsSubscribed = false;
    this.pendingSubscribeId = null;
    this.resetPendingTempRefresh();

    // Enforce upstream SSRF blocklist and pin the validated IP(s) ONCE before fetching the
    // oneshot token and opening the WebSocket so neither step performs a second DNS lookup
    // (prevents DNS rebinding SSRF and oneshotToken leakage to a rebound IP).
    let pinnedTarget: ValidatedUpstreamTarget;
    try {
      pinnedTarget = await validateUpstreamUrlWithDnsPinning(
        this.baseUrl.toString(),
        {
          allowLoopback: true,
          label: "Moonraker",
          timeoutMs: this.wsConnectTimeoutMs,
          signal: this.disposeController.signal,
          ...(this.dnsLookup ? { lookup: this.dnsLookup } : {}),
        },
      );
    } catch (err: unknown) {
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      if (
        err instanceof AppError &&
        (err.code === "FORBIDDEN" || err.code === "VALIDATION_ERROR")
      ) {
        this.markOffline("Moonraker host blocked", true);
        return;
      }
      // Transient DNS/mDNS failure (e.g. Pi boot or powered-off `k1max.local`): keep retrying.
      this.markOffline("Moonraker disconnected", true);
      this.scheduleReconnect(generation);
      return;
    }

    if (this.disposed || generation !== this.wsGeneration) {
      return;
    }

    let oneshotToken: string | undefined;
    if (this.config.apiKey) {
      try {
        oneshotToken = await this.fetchOneshotToken(pinnedTarget);
        this.lastOneshotToken = oneshotToken;
      } catch {
        if (this.disposed || generation !== this.wsGeneration) {
          return;
        }
        this.markOffline("Moonraker disconnected", true);
        this.scheduleReconnect(generation);
        return;
      }
    }

    if (this.disposed || generation !== this.wsGeneration) {
      return;
    }

    const wsUrl = buildMoonrakerWsUrl(this.baseUrl, oneshotToken);
    let socket: MoonrakerWebSocketLike;
    try {
      socket = this.createWebSocket(wsUrl, pinnedTarget);
    } catch {
      this.markOffline("Moonraker disconnected", true);
      this.scheduleReconnect(generation);
      return;
    }

    this.ws = socket;

    const onOpen = () => {
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      this.clearWsConnectTimer();
      this.lastWsActivityMs = Date.now();
      this.startWsKeepalive(generation);
      this.sendSubscribe(socket, generation);
    };

    const onMessage = (event: unknown) => {
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      this.lastWsActivityMs = Date.now();
      this.handleWebSocketMessage(event, generation);
    };

    const onError = () => {
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      this.handleWebSocketDisconnected(generation);
    };

    const onClose = () => {
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      this.handleWebSocketDisconnected(generation);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);

    this.wsConnectTimer = setTimeout(() => {
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      this.handleWebSocketDisconnected(generation);
    }, this.wsConnectTimeoutMs);
    this.wsConnectTimer.unref();
  }

  private async fetchOneshotToken(
    pinnedTarget: ValidatedUpstreamTarget,
  ): Promise<string> {
    const url = buildMoonrakerHttpUrl(this.baseUrl, "/access/oneshot_token");
    const response = await requestMoonrakerJson({
      method: "GET",
      url,
      ...(this.config.apiKey !== undefined ? { apiKey: this.config.apiKey } : {}),
      timeoutMs: this.requestTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      signal: this.disposeController.signal,
      pinnedTarget,
    });

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Moonraker oneshot token request failed",
      });
    }

    return parseOneshotTokenResponse(response.body);
  }

  private sendSubscribe(
    socket: MoonrakerWebSocketLike,
    generation: number,
  ): void {
    const rpcId = this.nextRpcId++;
    this.pendingSubscribeId = rpcId;

    const requestPayload = JSON.stringify({
      jsonrpc: "2.0",
      method: "printer.objects.subscribe",
      params: {
        objects: SUBSCRIBE_OBJECTS,
      },
      id: rpcId,
    });

    this.wsSubscribeTimer = setTimeout(() => {
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      this.handleWebSocketDisconnected(generation);
    }, this.wsSubscribeTimeoutMs);
    this.wsSubscribeTimer.unref();

    try {
      if (socket.readyState === WS_OPEN_READY_STATE) {
        socket.send(requestPayload);
      } else {
        this.handleWebSocketDisconnected(generation);
      }
    } catch {
      this.handleWebSocketDisconnected(generation);
    }
  }

  private handleWebSocketMessage(event: unknown, generation: number): void {
    const rawData = asPlainRecord(event)?.["data"];
    if (typeof rawData !== "string") {
      // Ignore unexpected binary frames from upstream safely.
      return;
    }

    if (Buffer.byteLength(rawData, "utf8") > this.maxWsMessageBytes) {
      // Reject oversized WS payload to protect Pi 4 memory.
      this.handleWebSocketDisconnected(generation);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }

    const msg = asPlainRecord(parsed);
    if (!msg) {
      return;
    }

    // Response to `printer.objects.subscribe`
    if (
      this.pendingSubscribeId !== null &&
      msg["id"] === this.pendingSubscribeId
    ) {
      this.clearWsSubscribeTimer();
      this.pendingSubscribeId = null;

      if (msg["error"] !== undefined) {
        if (this.klippyShutdown) {
          // Klippy is still in shutdown; keep WS + keepalive alive until notify_klippy_ready.
          return;
        }
        void this.handleSubscribeError(generation);
        return;
      }

      const result = asPlainRecord(msg["result"]);
      const patch = parseMoonrakerStatusPatch(
        result?.["status"],
        this.secretValues(),
      );
      this.klippyShutdown = false;
      this.wsSubscribed = true;
      this.reconnectAttempt = 0;
      this.lastPollFailureMs = 0;
      this.lastWsActivityMs = Date.now();
      this.resetPendingTempRefresh();
      if (!this.wsKeepaliveTimer) {
        this.startWsKeepalive(generation);
      }

      // Invalidate previous connection's thermal availability before applying fresh
      // subscribe data so sensors omitted on reconnect are not falsely shown as current.
      this.invalidateThermalAvailability();

      if (patch) {
        this.applyStatusPatch(patch, true);
      } else {
        if (this.rawPrintState === null) {
          this.rawPrintState = "standby";
        }
        if (this.state === "offline") {
          this.state = mapMoonrakerOperationalState({
            rawPrintState: this.rawPrintState,
            nozzleCurrent: this.nozzleCurrent,
            nozzleTarget: this.nozzleTarget,
            bedCurrent: this.bedCurrent,
            bedTarget: this.bedTarget,
            progress: this.progress,
            currentFilename: this.currentFilename,
            printDurationSec: this.printDurationSec,
            message: this.message,
          });
        }
        this.recordStatusObservation();
        this.emitStatus();
      }
      return;
    }

    // Response to lightweight periodic WS `printer.objects.query` (refreshes steady temperatures without deltas)
    if (
      this.pendingTempRefreshId !== null &&
      msg["id"] === this.pendingTempRefreshId
    ) {
      this.resetPendingTempRefresh();
      if (msg["error"] === undefined) {
        const result = asPlainRecord(msg["result"]);
        const patch = parseMoonrakerStatusPatch(
          result?.["status"],
          this.secretValues(),
        );
        if (patch) {
          this.applyStatusPatch(patch, true);
        }
      }
      return;
    }

    const method = msg["method"];
    if (typeof method !== "string") {
      return;
    }

    if (method === "notify_status_update") {
      const params = msg["params"];
      if (!Array.isArray(params) || params.length === 0) {
        return;
      }
      const patch = parseMoonrakerStatusPatch(params[0], this.secretValues());
      if (patch) {
        this.applyStatusPatch(patch, true);
      }
      return;
    }

    if (method === "notify_klippy_disconnected") {
      this.wsSubscribed = false;
      this.resetPendingTempRefresh();
      this.externalPrintActive = false;
      if (!this.klippyShutdown) {
        this.markOffline("Klippy disconnected", true);
      }
      return;
    }

    if (method === "notify_klippy_ready") {
      this.wsSubscribed = false;
      this.klippyShutdown = false;
      this.resetPendingTempRefresh();
      if (
        this.ws &&
        this.ws.readyState === WS_OPEN_READY_STATE &&
        this.pendingSubscribeId === null
      ) {
        this.sendSubscribe(this.ws, generation);
      }
      return;
    }

    if (method === "notify_klippy_shutdown") {
      this.enterKlippyShutdownState(true);
    }
  }

  private enterKlippyShutdownState(emitChange: boolean): void {
    this.controlGeneration += 1;
    this.wsSubscribed = false;
    this.resetPendingTempRefresh();
    this.klippyShutdown = true;
    const failedJobId = this.activeHubJobId;
    this.activeHubJobId = null;
    this.activeHubFilename = null;
    this.startingHubJob = false;
    this.hubJobConfirmedPrinting = false;
    this.hubJobFilenameObserved = false;
    this.hubJobTerminalObservedDuringStart = false;
    this.attachedJobAwaitingFilename = false;
    this.externalPrintActive = false;
    this.rawPrintState = "error";
    this.state = "error";
    this.message = "Klippy shutdown";
    this.recordStatusObservation();
    if (emitChange) {
      this.emitStatus();
    }
    if (failedJobId) {
      this.callbacks.onJobFailed?.(
        this.printerId,
        failedJobId,
        "Klippy shutdown",
      );
    }
  }

  private async handleSubscribeError(generation: number): Promise<void> {
    const klippyState = await this.probeKlippyState();
    if (
      this.disposed ||
      generation !== this.wsGeneration ||
      this.wsSubscribed
    ) {
      return;
    }
    if (klippyState === "shutdown") {
      // Preserve explicit error state and keep WS + keepalive open until notify_klippy_ready or resetError().
      this.enterKlippyShutdownState(true);
      return;
    }
    this.handleWebSocketDisconnected(generation);
  }

  private applyStatusPatch(
    patch: MoonrakerStatusPatch,
    emitChange: boolean,
  ): void {
    if (this.klippyShutdown) {
      // Preserve shutdown error state until Klippy emits notify_klippy_ready or resetError() succeeds.
      return;
    }

    const prevRawState = this.rawPrintState;
    const prevFilename = this.currentFilename;

    const sampleNowMs = Date.now();
    const sampleNowIso = new Date(sampleNowMs).toISOString();
    if (patch.nozzleCurrent !== undefined) {
      this.nozzleCurrent = patch.nozzleCurrent;
      this.nozzleTempAvailable = true;
      this.nozzleTempUpdatedAt = sampleNowIso;
      this.nozzleTempUpdatedAtMs = sampleNowMs;
      this.temperaturesUpdatedAt = sampleNowIso;
    }
    if (patch.nozzleTarget !== undefined) {
      this.nozzleTarget = patch.nozzleTarget;
    }
    if (patch.bedCurrent !== undefined) {
      this.bedCurrent = patch.bedCurrent;
      this.bedTempAvailable = true;
      this.bedTempUpdatedAt = sampleNowIso;
      this.bedTempUpdatedAtMs = sampleNowMs;
      this.temperaturesUpdatedAt = sampleNowIso;
    }
    if (patch.bedTarget !== undefined) {
      this.bedTarget = patch.bedTarget;
    }
    if (patch.progress !== undefined) {
      this.progress = patch.progress;
    }
    if (patch.filename !== undefined) {
      this.currentFilename = patch.filename;
      this.lastObservedFilename = patch.filename;
    }
    if (patch.printDurationSec !== undefined) {
      this.printDurationSec = patch.printDurationSec;
    } else if (patch.totalDurationSec !== undefined && this.printDurationSec === 0) {
      this.printDurationSec = patch.totalDurationSec;
    }
    if (patch.message !== undefined) {
      this.message = patch.message;
    }
    const reportedRawState = patch.rawPrintState;
    if (reportedRawState !== undefined) {
      this.rawPrintState = reportedRawState;
    }

    if (this.rawPrintState === null && this.activeHubJobId !== null) {
      this.state = "heating";
    } else {
      this.state = mapMoonrakerOperationalState({
        rawPrintState: this.rawPrintState,
        nozzleCurrent: this.nozzleCurrent,
        nozzleTarget: this.nozzleTarget,
        bedCurrent: this.bedCurrent,
        bedTarget: this.bedTarget,
        progress: this.progress,
        currentFilename: this.currentFilename,
        printDurationSec: this.printDurationSec,
        message: this.message,
      });
    }
    this.recordStatusObservation();

    let pausedJobId: string | null = null;
    let resumedJobId: string | null = null;
    let completedJobId: string | null = null;
    let canceledJobId: string | null = null;
    let failedJob: { jobId: string; reason: string } | null = null;
    let externalFilename: string | null = null;

    const patchMatchesActiveFile =
      this.activeHubFilename !== null &&
      patch.filename !== undefined &&
      matchesMoonrakerLapinFilename(patch.filename, this.activeHubFilename);
    if (patchMatchesActiveFile) {
      this.hubJobFilenameObserved = true;
      this.attachedJobAwaitingFilename = false;
    }

    const lastObservedMatchesActiveFile =
      this.activeHubFilename !== null &&
      this.lastObservedFilename !== null &&
      matchesMoonrakerLapinFilename(
        this.lastObservedFilename,
        this.activeHubFilename,
      );
    if (lastObservedMatchesActiveFile) {
      this.attachedJobAwaitingFilename = false;
    }

    // Any patch explicitly naming a DIFFERENT non-empty file (including case-only differences
    // on Linux, e.g. `lapin/PART.gcode` vs `lapin/part.gcode`), OR a subsequent filename-omitted
    // delta after observing a foreign filename (`lastObservedFilename`), is ALWAYS foreign even
    // after printing has been confirmed for the active Hub job (R05).
    // Empty filename (`""` -> `null`, which also clears `lastObservedFilename` to `null`) is
    // treated as residual only BEFORE confirmation so firmware macros that clear `filename`
    // alongside `cancelled`/`error`/`complete` still finalize an already-confirmed job cleanly.
    const hasForeignExplicitFilename =
      this.activeHubFilename !== null &&
      (patch.filename !== undefined
        ? patch.filename !== null && !patchMatchesActiveFile
        : this.lastObservedFilename !== null && !lastObservedMatchesActiveFile);

    // Protect an active or freshly uploaded/re-attached job against foreign or residual states
    // belonging to a DIFFERENT or non-`lapin/` filename.
    // Compare against `lastObservedFilename` (never optimistic `currentFilename`).
    const isResidualPreviousFileState =
      hasForeignExplicitFilename ||
      (!this.hubJobConfirmedPrinting &&
        this.activeHubFilename !== null &&
        (patch.filename !== undefined
          ? !patchMatchesActiveFile
          : this.lastObservedFilename !== null && !lastObservedMatchesActiveFile));

    const hasActiveFileEvidence =
      !hasForeignExplicitFilename &&
      (this.hubJobConfirmedPrinting ||
        patchMatchesActiveFile ||
        this.hubJobFilenameObserved ||
        lastObservedMatchesActiveFile);

    const canConfirmHubPrinting =
      !isResidualPreviousFileState &&
      (!this.attachedJobAwaitingFilename || hasActiveFileEvidence);

    const canProcessTerminalDuringStart =
      !this.startingHubJob ||
      this.hubJobConfirmedPrinting ||
      patchMatchesActiveFile ||
      this.hubJobFilenameObserved;

    const clearActiveHubJob = (): void => {
      this.controlGeneration += 1;
      this.activeHubJobId = null;
      this.activeHubFilename = null;
      this.hubJobConfirmedPrinting = false;
      this.hubJobFilenameObserved = false;
      this.attachedJobAwaitingFilename = false;
    };

    if (reportedRawState === "printing") {
      this.cancelRequested = false;
      if (this.activeHubJobId !== null || this.startingHubJob) {
        if (canConfirmHubPrinting) {
          this.hubJobConfirmedPrinting = true;
          if (this.activeHubJobId !== null && prevRawState === "paused") {
            resumedJobId = this.activeHubJobId;
          }
        } else if (
          isResidualPreviousFileState &&
          this.startingHubJob &&
          prevRawState !== "printing" &&
          prevRawState !== "paused"
        ) {
          // A new external print with a different filename started on the printer screen
          // while the Hub was still streaming the upload: abort upload immediately.
          this.externalPrintActive = true;
          externalFilename =
            this.lastObservedFilename ?? this.currentFilename ?? "external.gcode";
          this.uploadAbortController?.abort();
        }
      } else if (!this.externalPrintActive) {
        this.externalPrintActive = true;
        externalFilename =
          this.lastObservedFilename ?? this.currentFilename ?? "external.gcode";
      }
    } else if (reportedRawState === "paused") {
      this.cancelRequested = false;
      if (this.activeHubJobId !== null || this.startingHubJob) {
        if (canConfirmHubPrinting) {
          this.hubJobConfirmedPrinting = true;
          if (this.activeHubJobId !== null && prevRawState !== "paused") {
            pausedJobId = this.activeHubJobId;
          }
        } else if (
          isResidualPreviousFileState &&
          this.startingHubJob &&
          prevRawState !== "printing" &&
          prevRawState !== "paused"
        ) {
          this.externalPrintActive = true;
          externalFilename =
            this.lastObservedFilename ?? this.currentFilename ?? "external.gcode";
          this.uploadAbortController?.abort();
        }
      } else if (!this.externalPrintActive) {
        this.externalPrintActive = true;
        externalFilename =
          this.lastObservedFilename ?? this.currentFilename ?? "external.gcode";
      }
    } else if (reportedRawState === "complete") {
      const hadExternalPrint = this.externalPrintActive;
      this.externalPrintActive = false;
      this.cancelRequested = false;
      const isSameStateResidualDuringStart =
        this.startingHubJob &&
        !this.hubJobConfirmedPrinting &&
        prevRawState === "complete";
      if (
        this.activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        !isResidualPreviousFileState &&
        !isSameStateResidualDuringStart &&
        hasActiveFileEvidence
      ) {
        if (
          this.startingHubJob &&
          (patchMatchesActiveFile || this.hubJobFilenameObserved)
        ) {
          this.hubJobTerminalObservedDuringStart = true;
        }
        completedJobId = this.activeHubJobId;
        clearActiveHubJob();
      } else if (
        this.activeHubJobId === null &&
        !this.startingHubJob &&
        (hadExternalPrint ||
          (prevRawState !== null &&
            (prevRawState === "standby" ||
              prevRawState === "printing" ||
              prevRawState === "paused")) ||
          (prevRawState === "complete" &&
            patch.filename !== undefined &&
            patch.filename !== null &&
            prevFilename !== null &&
            patch.filename !== prevFilename))
      ) {
        externalFilename = this.currentFilename ?? "external.gcode";
      }
    } else if (reportedRawState === "error") {
      const hadExternalPrint = this.externalPrintActive;
      this.externalPrintActive = false;
      this.cancelRequested = false;
      if (
        this.activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        !isResidualPreviousFileState
      ) {
        if (
          this.startingHubJob &&
          (patchMatchesActiveFile || this.hubJobFilenameObserved)
        ) {
          this.hubJobTerminalObservedDuringStart = true;
        }
        failedJob = {
          jobId: this.activeHubJobId,
          reason:
            sanitizeMoonrakerText(this.message, this.secretValues()) ??
            "Moonraker print error",
        };
        clearActiveHubJob();
      } else if (
        this.activeHubJobId === null &&
        !this.startingHubJob &&
        (hadExternalPrint ||
          (prevRawState !== null &&
            (prevRawState === "standby" ||
              prevRawState === "printing" ||
              prevRawState === "paused")))
      ) {
        externalFilename = this.currentFilename ?? "external.gcode";
      }
    } else if (reportedRawState === "cancelled") {
      const hadExternalPrint = this.externalPrintActive;
      const wasCancelRequested = this.cancelRequested;
      this.externalPrintActive = false;
      const isSameStateResidualDuringStart =
        this.startingHubJob &&
        !this.hubJobConfirmedPrinting &&
        prevRawState === "cancelled";
      if (wasCancelRequested && !hasForeignExplicitFilename) {
        // Hub-initiated cancel already updated the job state; avoid duplicate callback.
        this.cancelRequested = false;
        clearActiveHubJob();
      } else if (
        !wasCancelRequested &&
        this.activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        !isResidualPreviousFileState &&
        !isSameStateResidualDuringStart
      ) {
        if (
          this.startingHubJob &&
          (patchMatchesActiveFile || this.hubJobFilenameObserved)
        ) {
          this.hubJobTerminalObservedDuringStart = true;
        }
        if (this.callbacks.onJobCanceled) {
          canceledJobId = this.activeHubJobId;
        } else {
          failedJob = {
            jobId: this.activeHubJobId,
            reason: "Print canceled on printer",
          };
        }
        clearActiveHubJob();
      } else if (
        this.activeHubJobId === null &&
        !this.startingHubJob &&
        (hadExternalPrint ||
          (prevRawState !== null &&
            (prevRawState === "standby" ||
              prevRawState === "printing" ||
              prevRawState === "paused")))
      ) {
        externalFilename = this.currentFilename ?? "external.gcode";
      }
    } else if (reportedRawState === "standby") {
      this.externalPrintActive = false;
      this.cancelRequested = false;
      if (
        this.activeHubJobId !== null &&
        canProcessTerminalDuringStart &&
        this.hubJobConfirmedPrinting &&
        !hasForeignExplicitFilename &&
        prevRawState !== "standby"
      ) {
        if (
          this.startingHubJob &&
          (patchMatchesActiveFile || this.hubJobFilenameObserved)
        ) {
          this.hubJobTerminalObservedDuringStart = true;
        }
        failedJob = {
          jobId: this.activeHubJobId,
          reason: "Printer returned to standby unexpectedly",
        };
        clearActiveHubJob();
      }
    }

    if (this.disposed) {
      return;
    }

    if (emitChange) {
      this.emitStatus();
    }

    if (externalFilename !== null) {
      this.externalEventVersion += 1;
      this.callbacks.onExternalPrintDetected?.(
        this.printerId,
        externalFilename,
      );
    }
    if (pausedJobId !== null) {
      this.callbacks.onJobPaused?.(this.printerId, pausedJobId);
    }
    if (resumedJobId !== null) {
      this.callbacks.onJobResumed?.(this.printerId, resumedJobId);
    }
    if (completedJobId !== null) {
      this.callbacks.onJobCompleted?.(this.printerId, completedJobId);
    }
    if (canceledJobId !== null) {
      this.callbacks.onJobCanceled?.(this.printerId, canceledJobId);
    }
    if (failedJob !== null) {
      this.callbacks.onJobFailed?.(
        this.printerId,
        failedJob.jobId,
        failedJob.reason,
      );
    }
  }

  private handleWebSocketDisconnected(generation: number): void {
    if (this.disposed || generation !== this.wsGeneration) {
      return;
    }
    // Bump generation so duplicate error+close events on the same socket run once.
    this.wsGeneration += 1;
    const nextGeneration = this.wsGeneration;

    this.clearWsHandshakeTimers();
    this.closeActiveWebSocket();
    this.wsSubscribed = false;
    this.pendingSubscribeId = null;
    this.resetPendingTempRefresh();
    this.externalPrintActive = false;
    this.klippyShutdown = false;

    this.markOffline("Moonraker disconnected", true);
    this.scheduleReconnect(nextGeneration);
  }

  private scheduleReconnect(generation: number): void {
    if (this.disposed || generation !== this.wsGeneration) {
      return;
    }
    this.clearReconnectTimer();
    const index = Math.min(
      this.reconnectAttempt,
      this.reconnectDelaysMs.length - 1,
    );
    const delayMs = this.reconnectDelaysMs[index] ?? 15_000;
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || generation !== this.wsGeneration) {
        return;
      }
      void this.connectWebSocket(generation);
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private markOffline(reason: string, emitChange = false): void {
    const changed = this.state !== "offline" || this.message !== reason;
    this.state = "offline";
    this.message = reason;
    if (changed) {
      this.recordStatusObservation();
    }
    if (emitChange && changed) {
      this.emitStatus();
    }
  }

  private buildRawStatus(
    overrideState?: PrinterOperationalState,
  ): PrinterStatus {
    const effectiveState = overrideState ?? this.state;
    return {
      printerId: this.printerId,
      state: effectiveState,
      temperatures: {
        nozzleCurrent: this.nozzleCurrent,
        nozzleTarget: this.nozzleTarget,
        bedCurrent: this.bedCurrent,
        bedTarget: this.bedTarget,
      },
      temperaturesAvailable: this.nozzleTempAvailable && this.bedTempAvailable,
      temperaturesUpdatedAt: this.temperaturesUpdatedAt,
      nozzleTempAvailable: this.nozzleTempAvailable,
      bedTempAvailable: this.bedTempAvailable,
      nozzleTempUpdatedAt: this.nozzleTempUpdatedAt,
      bedTempUpdatedAt: this.bedTempUpdatedAt,
      progress: this.progress,
      currentFilename: this.currentFilename,
      printDurationSec: this.printDurationSec,
      estimatedTotalSec: computeEstimatedTotalSec(
        this.progress,
        this.printDurationSec,
      ),
      message: this.message,
      updatedAt: this.updatedAt,
    };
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

  private cloneStatus(status: PrinterStatus): PrinterStatus {
    if (this.callbacks.cloneTrustedStatus) {
      return this.callbacks.cloneTrustedStatus(status);
    }
    return {
      ...status,
      temperatures: { ...status.temperatures },
    };
  }

  private recordStatusObservation(): void {
    this.updatedAt = new Date().toISOString();
    this.cachedStatus = this.stampObserved(this.buildRawStatus());
  }

  private snapshotStatus(
    overrideState?: PrinterOperationalState,
  ): PrinterStatus {
    if (overrideState !== undefined && overrideState !== this.state) {
      return this.stampObserved(this.buildRawStatus(overrideState));
    }
    return this.cloneStatus(this.cachedStatus);
  }

  private emitStatus(): void {
    if (this.disposed) {
      return;
    }
    this.callbacks.onStatusChange?.(this.snapshotStatus());
  }

  private secretValues(): readonly (string | undefined)[] {
    return [this.config.apiKey, this.lastOneshotToken];
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new AppError("ADAPTER_ERROR", 503, {
        reason: "Moonraker adapter disposed",
      });
    }
  }

  private closeActiveWebSocket(): void {
    const socket = this.ws;
    this.ws = null;
    if (!socket) {
      return;
    }
    try {
      if (socket.readyState === 0 && typeof socket.terminate === "function") {
        socket.terminate();
      } else {
        socket.close();
      }
    } catch {
      // Ignore close errors on already-closed or connecting sockets.
    }
  }

  private clearWsConnectTimer(): void {
    if (this.wsConnectTimer !== null) {
      clearTimeout(this.wsConnectTimer);
      this.wsConnectTimer = null;
    }
  }

  private clearWsSubscribeTimer(): void {
    if (this.wsSubscribeTimer !== null) {
      clearTimeout(this.wsSubscribeTimer);
      this.wsSubscribeTimer = null;
    }
  }

  private startWsKeepalive(generation: number): void {
    this.clearWsKeepaliveTimer();
    if (this.wsKeepaliveIntervalMs <= 0 || this.wsInactivityTimeoutMs <= 0) {
      return;
    }
    const tickMs = Math.max(
      100,
      Math.min(this.wsKeepaliveIntervalMs, Math.floor(this.wsInactivityTimeoutMs / 2)),
    );
    this.wsKeepaliveTimer = setInterval(() => {
      if (
        this.disposed ||
        generation !== this.wsGeneration ||
        !this.ws ||
        this.ws.readyState !== WS_OPEN_READY_STATE
      ) {
        this.clearWsKeepaliveTimer();
        return;
      }
      const now = Date.now();
      const idleMs = now - this.lastWsActivityMs;
      if (idleMs >= this.wsInactivityTimeoutMs) {
        this.handleWebSocketDisconnected(generation);
        return;
      }
      if (this.ws?.readyState !== WS_OPEN_READY_STATE) {
        return;
      }
      // Moonraker WS emits deltas only when values change: a printer at steady room temperature
      // can stay silent for minutes. Periodically confirm sensor readings with a single lightweight
      // `printer.objects.query` over the already-open WS only when a sensor has not updated recently.
      const oldestSensorMs = Math.min(
        this.nozzleTempUpdatedAtMs,
        this.bedTempUpdatedAtMs,
      );
      const needsTempRefresh =
        this.wsSubscribed &&
        !this.klippyShutdown &&
        this.pendingTempRefreshId === null &&
        this.wsTempRefreshIntervalMs > 0 &&
        now - oldestSensorMs >= this.wsTempRefreshIntervalMs &&
        now - this.lastTempRefreshRequestMs >= this.wsTempRefreshIntervalMs;
      if (needsTempRefresh) {
        try {
          const rpcId = this.nextRpcId++;
          this.pendingTempRefreshId = rpcId;
          this.lastTempRefreshRequestMs = now;
          this.clearWsTempRefreshTimer();
          this.wsTempRefreshTimer = setTimeout(() => {
            this.wsTempRefreshTimer = null;
            if (
              this.disposed ||
              generation !== this.wsGeneration ||
              this.pendingTempRefreshId !== rpcId
            ) {
              return;
            }
            this.pendingTempRefreshId = null;
          }, this.wsTempRefreshTimeoutMs);
          this.wsTempRefreshTimer.unref();
          this.ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "printer.objects.query",
              params: { objects: THERMAL_QUERY_OBJECTS },
              id: rpcId,
            }),
          );
        } catch {
          this.resetPendingTempRefresh();
          this.handleWebSocketDisconnected(generation);
        }
        return;
      }
      if (idleMs >= this.wsKeepaliveIntervalMs) {
        try {
          this.ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "server.info",
              id: this.nextRpcId++,
            }),
          );
        } catch {
          this.handleWebSocketDisconnected(generation);
        }
      }
    }, tickMs);
    this.wsKeepaliveTimer.unref();
  }

  private invalidateThermalAvailability(): void {
    this.nozzleTempAvailable = false;
    this.bedTempAvailable = false;
    this.nozzleTempUpdatedAt = null;
    this.bedTempUpdatedAt = null;
    this.nozzleTempUpdatedAtMs = 0;
    this.bedTempUpdatedAtMs = 0;
    this.temperaturesUpdatedAt = null;
  }

  private clearWsTempRefreshTimer(): void {
    if (this.wsTempRefreshTimer !== null) {
      clearTimeout(this.wsTempRefreshTimer);
      this.wsTempRefreshTimer = null;
    }
  }

  private resetPendingTempRefresh(): void {
    this.clearWsTempRefreshTimer();
    this.pendingTempRefreshId = null;
  }

  private clearWsKeepaliveTimer(): void {
    if (this.wsKeepaliveTimer !== null) {
      clearInterval(this.wsKeepaliveTimer);
      this.wsKeepaliveTimer = null;
    }
  }

  private clearWsHandshakeTimers(): void {
    this.clearWsConnectTimer();
    this.clearWsSubscribeTimer();
    this.clearWsKeepaliveTimer();
    this.clearWsTempRefreshTimer();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearWsHandshakeTimers();
    this.clearReconnectTimer();
  }
}

export function createPinnedMoonrakerWebSocket(
  wsUrl: string,
  target: ValidatedUpstreamTarget,
  options: { handshakeTimeoutMs: number; maxPayloadBytes: number },
): MoonrakerWebSocketLike {
  const parsed = new URL(wsUrl);
  const rawHostname = parsed.hostname.replace(/^\[|\]$/g, "");
  const isSecure = parsed.protocol === "wss:";
  const servername =
    isSecure && rawHostname.length > 0 && net.isIP(rawHostname) === 0
      ? rawHostname
      : undefined;

  return new WsClient(wsUrl, {
    lookup: createPinnedLookup(target),
    headers: {
      Host: parsed.host,
    },
    ...(servername !== undefined ? { servername } : {}),
    followRedirects: false,
    handshakeTimeout: options.handshakeTimeoutMs,
    maxPayload: options.maxPayloadBytes,
  }) as unknown as MoonrakerWebSocketLike;
}

function markPreStartConfirmedNotStarted(err: unknown): unknown {
  if (!(err instanceof AppError)) {
    return err;
  }
  if (
    err.details?.["preStartConfirmedNotStarted"] === false ||
    err.details?.["preStartConfirmedNotStarted"] === true ||
    err.details?.["moonrakerPrintQueued"] === true
  ) {
    return err;
  }
  return new AppError(err.code, err.statusCode, {
    ...(err.details ?? {}),
    preStartConfirmedNotStarted: true,
  });
}
