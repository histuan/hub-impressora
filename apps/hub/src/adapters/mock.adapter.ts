import {
  AppError,
  type AdapterStartPrintRequest,
  type CameraSource,
  type MockConnectionConfig,
  type PrinterAdapter,
  type PrinterOperationalState,
  type PrinterStatus,
  type StorageSpaceInfo,
} from "@lapin/shared";

export interface MockAdapterCallbacks {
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

export class MockPrinterAdapter implements PrinterAdapter {
  public readonly printerId: string;
  private readonly config: MockConnectionConfig;
  private readonly callbacks: MockAdapterCallbacks;

  private state: PrinterOperationalState = "idle";
  private nozzleCurrent = 26;
  private nozzleTarget = 0;
  private bedCurrent = 25;
  private bedTarget = 0;
  private progress = 0;
  private currentFilename: string | null = null;
  private currentJobId: string | null = null;
  private printDurationSec = 0;
  private estimatedTotalSec: number | null = null;
  private message: string | null = null;
  private temperaturesUpdatedAt: string | null = new Date().toISOString();
  private temperaturesUpdatedAtMs = Date.now();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private localStatusRev = 0;
  private cachedStatus: PrinterStatus;

  constructor(
    printerId: string,
    _printerName: string,
    config: MockConnectionConfig,
    callbacks: MockAdapterCallbacks = {},
  ) {
    this.printerId = printerId;
    this.config = config;
    this.callbacks = callbacks;
    this.cachedStatus = this.stampObserved(this.buildRawStatus());
  }

  async getStatus(): Promise<PrinterStatus> {
    if (
      this.state !== "offline" &&
      Date.now() - this.temperaturesUpdatedAtMs >= 15_000
    ) {
      this.cachedStatus = this.stampObserved(this.buildRawStatus());
    }
    return this.cloneStatus(this.cachedStatus);
  }

  async startPrint(request: AdapterStartPrintRequest): Promise<void> {
    if (this.state === "offline") {
      throw new AppError("PRINTER_OFFLINE", 503, { sentToPrinter: false });
    }
    if (this.state !== "idle") {
      throw new AppError("PRINTER_BUSY", 409, { state: this.state, sentToPrinter: false });
    }

    this.currentJobId = request.jobId;
    this.currentFilename = request.filename;
    this.state = "heating";
    this.nozzleTarget = this.config.preset === "k1-max" ? 220 : 205;
    this.bedTarget = 60;
    this.progress = 0;
    this.printDurationSec = 0;
    this.estimatedTotalSec = 1200;
    this.message = "Heating nozzle and bed";

    this.emitStatus();
    this.startSimulationLoop();
  }

  async pause(): Promise<void> {
    if (this.state !== "printing" && this.state !== "heating") {
      throw new AppError("ADAPTER_ERROR", 409, { state: this.state });
    }
    this.state = "paused";
    this.message = "Paused by user";
    this.emitStatus();
  }

  async resume(): Promise<void> {
    if (this.state !== "paused") {
      throw new AppError("ADAPTER_ERROR", 409, { state: this.state });
    }
    this.state = "printing";
    this.message = "Resumed";
    this.emitStatus();
  }

  async cancel(): Promise<void> {
    this.stopSimulationLoop();
    this.state = "idle";
    this.nozzleTarget = 0;
    this.bedTarget = 0;
    this.progress = 0;
    this.currentFilename = null;
    this.currentJobId = null;
    this.printDurationSec = 0;
    this.estimatedTotalSec = null;
    this.message = "Canceled and cooled down safely";
    this.emitStatus();
  }

  async resetError(): Promise<void> {
    if (this.state === "error") {
      this.state = "idle";
      this.message = null;
      this.emitStatus();
    }
  }

  async getCameraSource(): Promise<CameraSource | null> {
    return null;
  }

  async checkStorage(): Promise<StorageSpaceInfo | null> {
    if (this.config.preset === "k1-max") {
      return {
        freeBytes: 4 * 1024 * 1024 * 1024,
        totalBytes: 8 * 1024 * 1024 * 1024,
      };
    }
    return null;
  }

  async dispose(): Promise<void> {
    this.stopSimulationLoop();
  }

  injectFault(reason: string): void {
    const failedJobId = this.currentJobId;
    this.stopSimulationLoop();
    this.state = "error";
    this.nozzleTarget = 0;
    this.bedTarget = 0;
    this.message = reason;
    this.currentJobId = null;
    this.emitStatus();
    if (failedJobId) {
      this.callbacks.onJobFailed?.(this.printerId, failedJobId, reason);
    }
  }

  simulateExternalPrint(filename: string): void {
    this.stopSimulationLoop();
    this.state = "printing";
    this.currentJobId = null;
    this.currentFilename = filename;
    this.progress = 0.1;
    this.message = "External print detected";
    this.emitStatus();
    this.callbacks.onExternalPrintDetected?.(this.printerId, filename);
  }

  setOffline(offline: boolean): void {
    if (offline) {
      this.stopSimulationLoop();
      this.state = "offline";
      this.message = "Disconnected";
    } else if (this.state === "offline") {
      this.state = "idle";
      this.message = null;
      this.temperaturesUpdatedAtMs = Date.now();
      this.temperaturesUpdatedAt = new Date(this.temperaturesUpdatedAtMs).toISOString();
    }
    this.emitStatus();
  }

  private startSimulationLoop(): void {
    this.stopSimulationLoop();
    const tickMs = Math.max(50, Math.round(1000 / Math.max(1, this.config.speedMultiplier / 15)));
    const simulatedDeltaSec = Math.max(10, this.config.speedMultiplier);

    this.tickTimer = setInterval(() => {
      if (this.state === "paused") {
        return;
      }

      if (this.state === "heating") {
        this.nozzleCurrent = Math.min(this.nozzleTarget, this.nozzleCurrent + 45);
        this.bedCurrent = Math.min(this.bedTarget, this.bedCurrent + 15);
        if (this.nozzleCurrent >= this.nozzleTarget && this.bedCurrent >= this.bedTarget) {
          this.state = "printing";
          this.message = "Printing";
        }
        this.emitStatus();
        return;
      }

      if (this.state === "printing") {
        this.printDurationSec += simulatedDeltaSec;
        const total = this.estimatedTotalSec ?? 1200;
        this.progress = Math.min(1, this.printDurationSec / total);

        if (this.progress >= 1) {
          const completedJobId = this.currentJobId;
          this.stopSimulationLoop();
          this.state = "idle";
          this.nozzleTarget = 0;
          this.bedTarget = 0;
          this.nozzleCurrent = 35;
          this.bedCurrent = 32;
          this.progress = 1;
          this.currentJobId = null;
          this.message = "Print complete";
          this.emitStatus();
          if (completedJobId) {
            this.callbacks.onJobCompleted?.(this.printerId, completedJobId);
          }
          return;
        }

        this.emitStatus();
      }
    }, tickMs);
    this.tickTimer.unref();
  }

  private stopSimulationLoop(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private buildRawStatus(): PrinterStatus {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (this.state !== "offline") {
      this.temperaturesUpdatedAtMs = nowMs;
      this.temperaturesUpdatedAt = nowIso;
    }
    return {
      printerId: this.printerId,
      state: this.state,
      temperatures: {
        nozzleCurrent: this.nozzleCurrent,
        nozzleTarget: this.nozzleTarget,
        bedCurrent: this.bedCurrent,
        bedTarget: this.bedTarget,
      },
      temperaturesAvailable: this.temperaturesUpdatedAt !== null,
      temperaturesUpdatedAt: this.temperaturesUpdatedAt,
      nozzleTempAvailable: this.temperaturesUpdatedAt !== null,
      bedTempAvailable: this.temperaturesUpdatedAt !== null,
      nozzleTempUpdatedAt: this.temperaturesUpdatedAt,
      bedTempUpdatedAt: this.temperaturesUpdatedAt,
      progress: this.progress,
      currentFilename: this.currentFilename,
      printDurationSec: this.printDurationSec,
      estimatedTotalSec: this.estimatedTotalSec,
      message: this.message,
      updatedAt: nowIso,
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

  private emitStatus(): void {
    this.cachedStatus = this.stampObserved(this.buildRawStatus());
    this.callbacks.onStatusChange?.(this.cloneStatus(this.cachedStatus));
  }
}
