import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { AppError } from "@lapin/shared";
import {
  createPinnedLookup,
  validateUpstreamUrlWithDnsPinning,
  type UpstreamDnsLookup,
  type ValidatedUpstreamTarget,
} from "../net/upstream.js";

export const DEFAULT_MOONRAKER_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_MOONRAKER_PAUSE_CANCEL_TIMEOUT_MS = 60_000; // Klipper PAUSE/CANCEL_PRINT macros & gcode_mutex
export const DEFAULT_MOONRAKER_RESUME_TIMEOUT_MS = 210_000; // Klipper RESUME macro may reheat nozzle/bed after idle pause
export const DEFAULT_MOONRAKER_UPLOAD_TIMEOUT_MS = 300_000; // 5 min for 150-200 MB files over Pi Wi-Fi
export const DEFAULT_MOONRAKER_UPLOAD_IDLE_TIMEOUT_MS = 120_000; // 120 s for K1 Max X2000E SHA-256 verification
export const DEFAULT_MOONRAKER_MAX_RESPONSE_BYTES = 256 * 1024; // 256 KiB cap for JSON responses

const HAS_HEADER_CTL_RE = /[\r\n\u0000]/;

export interface MoonrakerJsonRequestOptions {
  method: "GET" | "POST";
  url: URL;
  apiKey?: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
  lookup?: UpstreamDnsLookup;
  pinnedTarget?: ValidatedUpstreamTarget;
}

export interface MoonrakerJsonResponse {
  statusCode: number;
  body: unknown;
}

export interface MoonrakerUploadStreamOptions {
  url: URL;
  apiKey?: string;
  filePath: string;
  filename: string;
  sha256: string;
  root?: string;
  remotePath?: string;
  print?: boolean;
  timeoutMs: number;
  idleTimeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
  /** Called once, before the first byte leaves. Until then an interrupted upload sent nothing. */
  onConnected?: () => void;
  lookup?: UpstreamDnsLookup;
  pinnedTarget?: ValidatedUpstreamTarget;
}

/**
 * Executes a bounded HTTP/HTTPS JSON request against Moonraker without following redirects,
 * with a strict total deadline and hard response byte limit. Never includes apiKey or raw
 * upstream body text in thrown errors.
 */
export async function requestMoonrakerJson(
  options: MoonrakerJsonRequestOptions,
): Promise<MoonrakerJsonResponse> {
  if (options.signal?.aborted) {
    throw new AppError("ADAPTER_ERROR", 503, {
      reason: "Moonraker request aborted",
    });
  }

  if (
    options.pinnedTarget &&
    options.pinnedTarget.url.origin !== options.url.origin
  ) {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Pinned Moonraker target origin mismatch",
    });
  }

  const pinnedTarget = options.pinnedTarget
    ? {
        ...options.pinnedTarget,
        url: options.url,
      }
    : await validateUpstreamUrlWithDnsPinning(options.url.toString(), {
        allowLoopback: true,
        label: "Moonraker",
        timeoutMs: Math.min(options.timeoutMs, 5_000),
        signal: options.signal,
        ...(options.lookup ? { lookup: options.lookup } : {}),
      });

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        new AppError("ADAPTER_ERROR", 503, {
          reason: "Moonraker request aborted",
        }),
      );
      return;
    }

    const client = pinnedTarget.url.protocol === "https:" ? https : http;
    let settled = false;
    let socketConnected = false;
    let req: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
    };

    const fail = (err: AppError) => {
      if (settled) return;
      settled = true;
      cleanup();
      activeRes?.destroy();
      req?.destroy();
      reject(err);
    };

    const onAbort = () => {
      fail(
        new AppError("ADAPTER_ERROR", 503, {
          reason: "Moonraker request aborted",
        }),
      );
    };

    const deadlineTimer = setTimeout(() => {
      fail(
        new AppError("ADAPTER_ERROR", 504, {
          reason: "Moonraker request timed out",
        }),
      );
    }, options.timeoutMs);
    deadlineTimer.unref();

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (options.apiKey !== undefined) {
      if (HAS_HEADER_CTL_RE.test(options.apiKey)) {
        fail(
          new AppError("VALIDATION_ERROR", 400, {
            reason: "Invalid Moonraker API key format",
          }),
        );
        return;
      }
      headers["X-Api-Key"] = options.apiKey;
    }

    try {
      req = client.request(
        pinnedTarget.url,
        {
          method: options.method,
          headers,
          timeout: options.timeoutMs,
          lookup: createPinnedLookup(pinnedTarget),
        },
        (res) => {
          activeRes = res;
          const statusCode = res.statusCode ?? 0;

          // Never follow upstream redirects (prevents SSRF and X-Api-Key leakage).
          if (statusCode >= 300 && statusCode < 400) {
            res.destroy();
            req?.destroy();
            fail(
              new AppError("ADAPTER_ERROR", 502, {
                reason: "Moonraker redirect rejected",
              }),
            );
            return;
          }

          readBoundedResponse(res, options.maxResponseBytes)
            .then((rawBuf) => {
              if (settled) return;

              let parsed: unknown = null;
              if (rawBuf.byteLength > 0) {
                try {
                  parsed = JSON.parse(rawBuf.toString("utf8"));
                } catch {
                  if (statusCode >= 200 && statusCode < 300) {
                    fail(
                      new AppError("ADAPTER_ERROR", 502, {
                        reason: "Invalid Moonraker JSON response",
                      }),
                    );
                    return;
                  }
                  parsed = null;
                }
              }

              settled = true;
              cleanup();
              resolve({ statusCode, body: parsed });
            })
            .catch((err) => {
              fail(
                err instanceof AppError
                  ? err
                  : new AppError("ADAPTER_ERROR", 502, {
                      reason: "Moonraker response read failed",
                    }),
              );
            });
        },
      );
    } catch {
      fail(
        new AppError("ADAPTER_ERROR", 500, {
          reason: "Failed to create Moonraker request",
        }),
      );
      return;
    }

    req.on("timeout", () => {
      req?.destroy();
      fail(
        new AppError("ADAPTER_ERROR", 504, {
          reason: "Moonraker request timed out",
        }),
      );
    });

    req.on("error", () => {
      fail(
        new AppError("PRINTER_OFFLINE", 503, {
          reason: "Moonraker unavailable",
        }),
      );
    });

    req.end();
  });
}

/**
 * Streams a `.gcode` file directly from disk to Moonraker `POST /server/files/upload`
 * as `multipart/form-data` with native backpressure (never buffers the file in memory).
 */
export async function uploadGcodeStreamToMoonraker(
  options: MoonrakerUploadStreamOptions,
): Promise<MoonrakerJsonResponse> {
  if (options.signal?.aborted) {
    throw new AppError("ADAPTER_ERROR", 503, {
      reason: "Moonraker upload aborted",
    });
  }

  let fileSize: number;
  try {
    const stat = await fs.promises.stat(options.filePath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new AppError("ADAPTER_ERROR", 400, {
        reason: "G-code file is missing or empty",
      });
    }
    fileSize = stat.size;
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError("ADAPTER_ERROR", 500, {
      reason: "Unable to read G-code file for upload",
    });
  }

  const boundary = `----LapinMoonrakerBoundary${crypto.randomBytes(16).toString("hex")}`;
  const rootField = options.root ?? "gcodes";
  const pathField = options.remotePath ?? "lapin";
  const printField = options.print === false ? "false" : "true";

  // Moonraker POST /server/files/upload verifies SHA-256 via the `checksum` multipart field.
  const formFields: Array<[string, string]> = [
    ["root", rootField],
    ["path", pathField],
    ["checksum", options.sha256],
    ["print", printField],
  ];

  const prefixParts: string[] = [];
  for (const [name, value] of formFields) {
    prefixParts.push(
      `--${boundary}\r\n`,
      `Content-Disposition: form-data; name="${name}"\r\n\r\n`,
      `${value}\r\n`,
    );
  }
  prefixParts.push(
    `--${boundary}\r\n`,
    `Content-Disposition: form-data; name="file"; filename="${options.filename}"\r\n`,
    `Content-Type: application/octet-stream\r\n\r\n`,
  );

  const prefixBuffer = Buffer.from(prefixParts.join(""), "utf8");
  const suffixBuffer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const totalContentLength =
    prefixBuffer.byteLength + fileSize + suffixBuffer.byteLength;

  if (
    options.pinnedTarget &&
    options.pinnedTarget.url.origin !== options.url.origin
  ) {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Pinned Moonraker target origin mismatch",
    });
  }

  let pinnedTarget: ValidatedUpstreamTarget;
  if (options.pinnedTarget) {
    pinnedTarget = {
      ...options.pinnedTarget,
      url: options.url,
    };
  } else {
    try {
      pinnedTarget = await validateUpstreamUrlWithDnsPinning(
        options.url.toString(),
        {
          allowLoopback: true,
          label: "Moonraker",
          timeoutMs: Math.min(options.timeoutMs, 5_000),
          signal: options.signal,
          ...(options.lookup ? { lookup: options.lookup } : {}),
        },
      );
    } catch (err) {
      // DNS/URL validation failed strictly before opening any socket or sending bytes.
      if (err instanceof AppError) {
        throw new AppError(err.code, err.statusCode, {
          ...(err.details ?? {}),
          preStartConfirmedNotStarted: true,
        });
      }
      throw err;
    }
  }

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(
        new AppError("ADAPTER_ERROR", 503, {
          reason: "Moonraker upload aborted",
        }),
      );
      return;
    }

    const client = pinnedTarget.url.protocol === "https:" ? https : http;
    let settled = false;
    let socketConnected = false;
    let req: http.ClientRequest | null = null;
    let fileStream: fs.ReadStream | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const cleanup = () => {
      clearTimeout(deadlineTimer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (fileStream && !fileStream.destroyed) {
        fileStream.destroy();
      }
    };

    const fail = (err: AppError) => {
      if (settled) return;
      settled = true;
      cleanup();
      activeRes?.destroy();
      req?.destroy();
      reject(err);
    };

    const onAbort = () => {
      fail(
        new AppError("ADAPTER_ERROR", 503, {
          reason: "Moonraker upload aborted",
        }),
      );
    };

    const deadlineTimer = setTimeout(() => {
      fail(
        new AppError("ADAPTER_ERROR", 504, {
          reason: "Moonraker upload timed out",
        }),
      );
    }, options.timeoutMs);
    deadlineTimer.unref();

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const headers: Record<string, string | number> = {
      Accept: "application/json",
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": totalContentLength,
    };
    if (options.apiKey !== undefined) {
      if (HAS_HEADER_CTL_RE.test(options.apiKey)) {
        fail(
          new AppError("VALIDATION_ERROR", 400, {
            reason: "Invalid Moonraker API key format",
          }),
        );
        return;
      }
      headers["X-Api-Key"] = options.apiKey;
    }

    try {
      req = client.request(
        pinnedTarget.url,
        {
          method: "POST",
          // Always open a fresh connection for uploads so a stale keep-alive socket
          // from an earlier status or storage request cannot fire `connect` synchronously
          // and turn a pre-connect outage into an ambiguous post-connect error.
          agent: false,
          headers,
          timeout: options.idleTimeoutMs,
          lookup: createPinnedLookup(pinnedTarget),
        },
        (res) => {
          activeRes = res;
          // Stop reading the file immediately if the server responded early (e.g. 401/413/422).
          if (fileStream) {
            if (req) {
              fileStream.unpipe(req);
            }
            if (!fileStream.destroyed) {
              fileStream.destroy();
            }
          }

          const statusCode = res.statusCode ?? 0;
          if (statusCode >= 300 && statusCode < 400) {
            res.resume();
            fail(
              new AppError("ADAPTER_ERROR", 502, {
                reason: "Moonraker redirect rejected",
              }),
            );
            return;
          }

          readBoundedResponse(res, options.maxResponseBytes)
            .then((rawBuf) => {
              if (settled) return;

              let parsed: unknown = null;
              if (rawBuf.byteLength > 0) {
                try {
                  parsed = JSON.parse(rawBuf.toString("utf8"));
                } catch {
                  parsed = null;
                }
              }

              settled = true;
              cleanup();
              if (req && !req.writableEnded && !req.destroyed) {
                req.destroy();
              }
              resolve({ statusCode, body: parsed });
            })
            .catch((err) => {
              fail(
                err instanceof AppError
                  ? err
                  : new AppError("ADAPTER_ERROR", 502, {
                      reason: "Moonraker upload response failed",
                    }),
              );
            });
        },
      );
    } catch {
      fail(
        new AppError("ADAPTER_ERROR", 500, {
          reason: "Failed to create Moonraker upload request",
        }),
      );
      return;
    }

    const markConnected = () => {
      if (settled) return;
      socketConnected = true;
      options.onConnected?.();
    };
    req.on("socket", (sock) => {
      // A synchronous pre-connect failure (e.g. lookup error) destroys the socket before
      // the `socket` event fires, leaving `connecting === false` with `destroyed`/`errored`.
      if (sock.destroyed || sock.errored) {
        return;
      }
      if (sock.connecting) {
        sock.once("connect", markConnected);
      } else {
        markConnected();
      }
    });

    req.on("timeout", () => {
      fail(
        new AppError("ADAPTER_ERROR", 504, {
          reason: "Moonraker upload timed out",
        }),
      );
    });

    req.on("error", () => {
      if (socketConnected) {
        // Connection dropped AFTER TCP connected / upload bytes may have been received by Moonraker.
        // Treat as ambiguous communication error (never deterministic pre-start PRINTER_OFFLINE).
        fail(
          new AppError("ADAPTER_ERROR", 502, {
            reason: "Moonraker upload connection lost",
          }),
        );
        return;
      }
      fail(
        new AppError("PRINTER_OFFLINE", 503, {
          reason: "Moonraker unavailable",
        }),
      );
    });

    // Open and pipe the file stream only after prefixBuffer is accepted/drained
    // so backpressure never drops leading file chunks.
    const pipeFile = () => {
      if (settled || !req || req.destroyed) {
        return;
      }
      fileStream = fs.createReadStream(options.filePath, {
        highWaterMark: 64 * 1024,
      });

      fileStream.on("error", () => {
        fail(
          new AppError("ADAPTER_ERROR", 500, {
            reason: "G-code read stream error during upload",
          }),
        );
      });

      fileStream.on("end", () => {
        if (settled || !req || req.destroyed || !fileStream) {
          return;
        }
        if (fileStream.bytesRead !== fileSize) {
          fail(
            new AppError("ADAPTER_ERROR", 500, {
              reason: "G-code file size changed during upload",
            }),
          );
          return;
        }
        req.end(suffixBuffer);
      });

      fileStream.pipe(req, { end: false });
    };

    if (req.write(prefixBuffer)) {
      pipeFile();
    } else {
      req.once("drain", pipeFile);
    }
  });
}

function readBoundedResponse(
  res: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(res.headers["content-length"] ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      res.destroy();
      reject(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Moonraker response too large",
        }),
      );
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let finished = false;

    res.on("data", (chunk: Buffer) => {
      if (finished) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        finished = true;
        res.destroy();
        reject(
          new AppError("ADAPTER_ERROR", 502, {
            reason: "Moonraker response too large",
          }),
        );
        return;
      }
      chunks.push(chunk);
    });

    res.on("end", () => {
      if (finished) return;
      finished = true;
      resolve(Buffer.concat(chunks, total));
    });

    res.on("close", () => {
      if (finished) return;
      finished = true;
      reject(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Moonraker response truncated",
        }),
      );
    });

    res.on("error", () => {
      if (finished) return;
      finished = true;
      reject(
        new AppError("ADAPTER_ERROR", 502, {
          reason: "Moonraker response stream error",
        }),
      );
    });
  });
}
