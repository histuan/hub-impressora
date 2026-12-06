import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { AppError } from "@lapin/shared";
import { MockPrinterAdapter } from "../adapters/mock.adapter.js";
import type { AdapterRegistry } from "../adapters/registry.js";
import type { HubConfig } from "../config.js";
import type { PrinterService } from "./printer.service.js";

const MAX_CAMERA_SNAPSHOT_BYTES = 5 * 1024 * 1024; // 5 MiB cap against OOM on Pi 4
const CAMERA_TIMEOUT_MS = 5000;
const ALLOWED_RASTER_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);
const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

export interface CameraSnapshot {
  contentType: string;
  body: Buffer;
}

export interface ValidatedCameraTarget {
  url: URL;
  resolvedAddress: string;
  family: 4 | 6;
}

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
    let snapshotUrl: string | null = profile.cameraUrl;

    if (profile.adapterType === "mock" && !snapshotUrl) {
      const adapter = this.registry.getOrCreate(profile);
      if (adapter instanceof MockPrinterAdapter) {
        return {
          contentType: "image/svg+xml; charset=utf-8",
          body: Buffer.from(adapter.renderMockSnapshotSvg(), "utf8"),
        };
      }
    }

    if (!snapshotUrl) {
      const adapter = this.registry.getOrCreate(profile);
      const source = await adapter.getCameraSource();
      snapshotUrl = source?.snapshotUrl ?? null;
    }
    if (!snapshotUrl) {
      throw new AppError("ADAPTER_ERROR", 404, { reason: "No camera configured" });
    }

    const target = await validateCameraUpstreamUrl(snapshotUrl);
    if (signal?.aborted) {
      throw new AppError("ADAPTER_ERROR", 502, {
        reason: "Camera request aborted",
      });
    }
    const releaseSlot = this.acquireStreamSlot(printerId);

    try {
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
): Promise<ValidatedCameraTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Invalid camera URL",
    });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Camera URL must use http:// or https://",
    });
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Camera URL must not include embedded credentials",
    });
  }

  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname)) {
    throw new AppError("FORBIDDEN", 403, {
      reason: "Camera upstream host is blocked",
    });
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 || ipVersion === 6) {
    if (isBlockedUpstreamIp(hostname)) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Camera upstream IP range is blocked",
      });
    }
    return {
      url: parsed,
      resolvedAddress: hostname,
      family: ipVersion,
    };
  }

  // Resolve DNS once and pin the validated IP to prevent DNS rebinding TOCTOU
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "Unable to resolve camera host",
    });
  }
  if (addresses.length === 0) {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "Unable to resolve camera host",
    });
  }
  for (const entry of addresses) {
    if (isBlockedUpstreamIp(entry.address)) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Camera upstream resolved to a blocked IP range",
      });
    }
  }

  const first = addresses[0]!;
  return {
    url: parsed,
    resolvedAddress: first.address,
    family: first.family === 6 ? 6 : 4,
  };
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
      reject(err);
    };

    const onAbort = () => {
      req?.destroy();
      fail(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Camera request aborted",
        }),
      );
    };

    const deadlineTimer = setTimeout(() => {
      req?.destroy();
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
        lookup: ((
          _hostname: string,
          options: unknown,
          callback: (
            err: NodeJS.ErrnoException | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number,
          ) => void,
        ) => {
          const allRequested =
            typeof options === "object" &&
            options !== null &&
            (options as { all?: boolean }).all === true;
          if (allRequested) {
            callback(null, [
              { address: target.resolvedAddress, family: target.family },
            ]);
          } else {
            callback(null, target.resolvedAddress, target.family);
          }
        }) as unknown as http.RequestOptions["lookup"],
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Reject redirects (3xx) and non-200 responses without exposing upstream status codes
        if (status < 200 || status >= 300) {
          res.resume();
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
          res.resume();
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
      req?.destroy();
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

/**
 * Blocks cloud metadata, link-local, unspecified, and multicast targets — including
 * IPv4-mapped IPv6 forms in both dotted (`::ffff:169.254.169.254`) and URL-normalized
 * hex (`::ffff:a9fe:a9fe`) notation — while allowing legitimate LAN cameras and local
 * Pi uStreamer loopback (`127.0.0.1` / `::1`).
 */
function isBlockedUpstreamIp(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();

  // Dotted IPv4-mapped IPv6 (`::ffff:169.254.169.254`)
  if (ip.startsWith("::ffff:")) {
    const rest = ip.slice("::ffff:".length);
    if (net.isIPv4(rest)) {
      return isBlockedUpstreamIp(rest);
    }
    // URL-normalized hex IPv4-mapped IPv6 (`::ffff:a9fe:a9fe`)
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedUpstreamIp(ipv4);
    }
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    const [a, b, c, d] = parts;
    if (a === undefined || b === undefined || c === undefined || d === undefined) {
      return true;
    }
    // 0.0.0.0/8 (unspecified)
    if (a === 0) return true;
    // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS 169.254.169.254)
    if (a === 169 && b === 254) return true;
    // Alibaba metadata IP 100.100.100.200
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    // Multicast / reserved >= 224.0.0.0
    if (a >= 224) return true;
    return false;
  }

  // IPv6: block unspecified (::), link-local (fe80::/10), multicast (ff00::/8)
  if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  if (/^ff[0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}
