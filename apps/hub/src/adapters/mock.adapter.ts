import {
  AppError,
  type AdapterStartPrintRequest,
  type CameraSource,
  type MockConnectionConfig,
  type PrinterAdapter,
  type PrinterOperationalState,
  type PrinterStatus,
  type StorageSpaceInfo,
} from "@lapam/shared";

export interface MockAdapterCallbacks {
  onStatusChange?: (status: PrinterStatus) => void;
  onJobCompleted?: (printerId: string, jobId: string) => void;
  onJobFailed?: (printerId: string, jobId: string, reason: string) => void;
  onExternalPrintDetected?: (printerId: string, filename: string) => void;
}

export class MockPrinterAdapter implements PrinterAdapter {
  public readonly printerId: string;
  private readonly printerName: string;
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
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    printerId: string,
    printerName: string,
    config: MockConnectionConfig,
    callbacks: MockAdapterCallbacks = {},
  ) {
    this.printerId = printerId;
    this.printerName = printerName;
    this.config = config;
    this.callbacks = callbacks;
  }

  async getStatus(): Promise<PrinterStatus> {
    return this.snapshotStatus();
  }

  async startPrint(request: AdapterStartPrintRequest): Promise<void> {
    if (this.state === "offline") {
      throw new AppError("PRINTER_OFFLINE", 503);
    }
    if (this.state !== "idle") {
      throw new AppError("PRINTER_BUSY", 409, { state: this.state });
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

  async getCameraSource(): Promise<CameraSource | null> {
    return {
      streamUrl: `mock://camera/${this.printerId}`,
      snapshotUrl: `mock://camera/${this.printerId}/snapshot`,
    };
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

  renderMockSnapshotSvg(): string {
    const status = this.snapshotStatus();
    const pct = Math.round(status.progress * 100);
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">`,
      `<rect width="640" height="360" fill="#111827"/>`,
      `<rect x="24" y="24" width="592" height="312" rx="12" fill="#1f2937" stroke="#374151" stroke-width="2"/>`,
      `<text x="48" y="76" fill="#f9fafb" font-family="sans-serif" font-size="24" font-weight="bold">${escapeXml(this.printerName)} (SIMULADA)</text>`,
      `<text x="48" y="122" fill="#93c5fd" font-family="monospace" font-size="18">Estado: ${escapeXml(status.state)} | Progresso: ${pct}%</text>`,
      `<text x="48" y="160" fill="#fca5a5" font-family="monospace" font-size="18">Bico: ${status.temperatures.nozzleCurrent.toFixed(1)}C / ${status.temperatures.nozzleTarget}C</text>`,
      `<text x="48" y="196" fill="#fde68a" font-family="monospace" font-size="18">Mesa: ${status.temperatures.bedCurrent.toFixed(1)}C / ${status.temperatures.bedTarget}C</text>`,
      `<text x="48" y="242" fill="#d1d5db" font-family="monospace" font-size="15">Arquivo: ${escapeXml(status.currentFilename ?? "Nenhum")}</text>`,
      `<text x="48" y="308" fill="#6b7280" font-family="monospace" font-size="13">${escapeXml(status.updatedAt)}</text>`,
      `</svg>`,
    ].join("");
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

  private snapshotStatus(): PrinterStatus {
    return {
      printerId: this.printerId,
      state: this.state,
      temperatures: {
        nozzleCurrent: this.nozzleCurrent,
        nozzleTarget: this.nozzleTarget,
        bedCurrent: this.bedCurrent,
        bedTarget: this.bedTarget,
      },
      progress: this.progress,
      currentFilename: this.currentFilename,
      printDurationSec: this.printDurationSec,
      estimatedTotalSec: this.estimatedTotalSec,
      message: this.message,
      updatedAt: new Date().toISOString(),
    };
  }

  private emitStatus(): void {
    this.callbacks.onStatusChange?.(this.snapshotStatus());
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
