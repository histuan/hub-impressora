import http from "node:http";
import https from "node:https";
import { AppError } from "@lapin/shared";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { HubConfig } from "../config.js";
import {
  createPinnedLookup,
  validateUpstreamUrlWithDnsPinning,
  type ValidatedUpstreamTarget,
} from "../core/upstream-network.js";
import type { PrinterService } from "./printer.service.js";

const MAX_CAMERA_SNAPSHOT_BYTES = 5 * 1024 * 1024; // 5 MiB cap against OOM on Pi 4
const CAMERA_TIMEOUT_MS = 5000;
const ALLOWED_RASTER_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export interface CameraSnapshot {
  contentType: string;
  body: Buffer;
}

export type ValidatedCameraTarget = ValidatedUpstreamTarget;

export class CameraProxyService {
  private readonly activeStreams = new Map<string, number>();

  constructor(
    private readonly printerService: PrinterService,
    private readonly registry: AdapterRegistry,
    private readonly config: HubConfig,
  ) {}

  async getSnapshot(
    printerId: string,
    signal?: AbortSignal,
  ): Promise<CameraSnapshot> {
    const profile = this.printerService.requirePrinter(printerId);
    if (signal?.aborted) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Camera request aborted",
      });
    }

    // Acquire concurrency slot BEFORE any adapter I/O or dns.lookup() so burst traffic
    // cannot exhaust libuv's DNS threadpool or upstream printer connections.
    const releaseSlot = this.acquireStreamSlot(printerId);

    try {
      let snapshotUrl: string | null = profile.cameraUrl;

      if (!snapshotUrl) {
        const adapter = this.registry.getOrCreate(profile);
        const source = await adapter.getCameraSource();
        snapshotUrl = source?.snapshotUrl ?? null;
      }
      if (!snapshotUrl) {
        throw new AppError("CAMERA_NOT_CONFIGURED", 404, {
          reason: "No camera configured",
        });
      }
      if (signal?.aborted) {
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera request aborted",
        });
      }

      const target = await validateCameraUpstreamUrl(snapshotUrl, signal);
      if (signal?.aborted) {
        throw new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera request aborted",
        });
      }

      return await fetchPinnedCameraSnapshot(target, signal);
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Camera upstream unavailable",
      });
    } finally {
      releaseSlot();
    }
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

export async function validateCameraUpstreamUrl(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<ValidatedCameraTarget> {
  return validateUpstreamUrlWithDnsPinning(rawUrl, {
    allowLoopback: true,
    label: "Camera",
    timeoutMs: CAMERA_TIMEOUT_MS,
    signal,
  });
}

/**
 * Fetches a single raster snapshot using the already-validated pinned IP (zero DNS rebinding),
 * no redirect following, 5s timeout, and a hard 5 MiB streaming cap.
 */
function fetchPinnedCameraSnapshot(
  target: ValidatedCameraTarget,
  signal?: AbortSignal,
): Promise<CameraSnapshot> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera request aborted",
        }),
      );
      return;
    }

    const client = target.url.protocol === "https:" ? https : http;
    let settled = false;
    let req: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      // Always destroy both upstream response & request sockets so continuous MJPEG/3xx
      // streams can never leak open connections after deadlineTimer is cleared.
      activeRes?.destroy();
      req?.destroy();
      reject(err);
    };

    const onAbort = () => {
      fail(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera request aborted",
        }),
      );
    };

    const deadlineTimer = setTimeout(() => {
      fail(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera upstream timed out",
        }),
      );
    }, CAMERA_TIMEOUT_MS);
    deadlineTimer.unref();

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req = client.request(
      target.url,
      {
        method: "GET",
        timeout: CAMERA_TIMEOUT_MS,
        lookup: createPinnedLookup(target),
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        // Reject redirects (3xx) and non-200 responses without exposing upstream status codes
        if (status < 200 || status >= 300) {
          res.destroy();
          req?.destroy();
          fail(
            new AppError("ADAPTER_ERROR", 502, {
              reason: "Camera upstream request failed",
            }),
          );
          return;
        }

        const rawContentType = String(res.headers["content-type"] ?? "");
        const mimeType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
        if (!ALLOWED_RASTER_MIME_TYPES.has(mimeType)) {
          res.destroy();
          req?.destroy();
          fail(
            new AppError("ADAPTER_ERROR", 502, {
              reason: "Upstream camera returned unsupported media type",
            }),
          );
          return;
        }

        const declaredLength = Number(res.headers["content-length"] ?? "");
        if (
          Number.isFinite(declaredLength) &&
          declaredLength > MAX_CAMERA_SNAPSHOT_BYTES
        ) {
          res.destroy();
          req?.destroy();
          fail(
            new AppError("ADAPTER_ERROR", 502, {
              reason: "Upstream camera snapshot exceeds maximum size",
            }),
          );
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_CAMERA_SNAPSHOT_BYTES) {
            res.destroy();
            req?.destroy();
            fail(
              new AppError("ADAPTER_ERROR", 502, {
                reason: "Upstream camera snapshot exceeds maximum size",
              }),
            );
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            contentType: mimeType,
            body: Buffer.concat(chunks, total),
          });
        });

        res.on("close", () => {
          if (!settled) {
            fail(
              new AppError("ADAPTER_ERROR", 502, {
                reason: "Camera upstream closed prematurely",
              }),
            );
          }
        });

        res.on("error", () => {
          fail(
            new AppError("ADAPTER_ERROR", 502, {
              reason: "Camera upstream stream error",
            }),
          );
        });
      },
    );

    req.on("timeout", () => {
      fail(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera upstream timed out",
        }),
      );
    });

    req.on("error", () => {
      fail(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera upstream unavailable",
        }),
      );
    });

    req.end();
  });
}
