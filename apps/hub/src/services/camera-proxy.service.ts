import { AppError } from "@lapam/shared";
import { MockPrinterAdapter } from "../adapters/mock.adapter.js";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { HubConfig } from "../config.js";
import type { PrinterService } from "./printer.service.js";

export interface CameraSnapshot {
  contentType: string;
  body: Buffer;
}

export class CameraProxyService {
  private readonly activeStreams = new Map<string, number>();

  constructor(
    private readonly printerService: PrinterService,
    private readonly registry: AdapterRegistry,
    private readonly config: HubConfig,
  ) {}

  async getSnapshot(printerId: string): Promise<CameraSnapshot> {
    const profile = this.printerService.requirePrinter(printerId);
    const adapter = this.registry.getOrCreate(profile);
    if (adapter instanceof MockPrinterAdapter) {
      return {
        contentType: "image/svg+xml; charset=utf-8",
        body: Buffer.from(adapter.renderMockSnapshotSvg(), "utf8"),
      };
    }

    const source = await adapter.getCameraSource();
    const snapshotUrl = source?.snapshotUrl ?? profile.cameraUrl;
    if (!snapshotUrl) {
      throw new AppError("ADAPTER_ERROR", 404, { reason: "No camera configured" });
    }

    const response = await fetch(snapshotUrl, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new AppError("ADAPTER_ERROR", 502, { upstreamStatus: response.status });
    }

    const contentType = response.headers.get("content-type") ?? "image/jpeg";
    if (!contentType.startsWith("image/")) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Upstream camera did not return an image",
      });
    }

    const arrayBuffer = await response.arrayBuffer();
    return {
      contentType,
      body: Buffer.from(arrayBuffer),
    };
  }

  acquireStreamSlot(printerId: string): () => void {
    const current = this.activeStreams.get(printerId) ?? 0;
    if (current >= this.config.maxCameraStreamsPerPrinter) {
      throw new AppError("RATE_LIMITED", 429, {
        maxStreams: this.config.maxCameraStreamsPerPrinter,
      });
    }
    this.activeStreams.set(printerId, current + 1);
    return () => {
      const next = (this.activeStreams.get(printerId) ?? 1) - 1;
      if (next <= 0) {
        this.activeStreams.delete(printerId);
      } else {
        this.activeStreams.set(printerId, next);
      }
    };
  }
}
