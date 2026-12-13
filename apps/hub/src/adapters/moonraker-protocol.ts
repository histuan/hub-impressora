import path from "node:path";
import {
  AppError,
  type CameraSource,
  type PrinterOperationalState,
  type StorageSpaceInfo,
} from "@lapin/shared";

export type MoonrakerRawPrintState =
  | "standby"
  | "printing"
  | "paused"
  | "complete"
  | "cancelled"
  | "error";

export interface MoonrakerStatusPatch {
  rawPrintState?: MoonrakerRawPrintState;
  filename?: string | null;
  printDurationSec?: number;
  totalDurationSec?: number;
  message?: string | null;
  progress?: number;
  nozzleCurrent?: number;
  nozzleTarget?: number;
  bedCurrent?: number;
  bedTarget?: number;
}

export interface MoonrakerTelemetrySnapshot {
  rawPrintState: MoonrakerRawPrintState | null;
  nozzleCurrent: number;
  nozzleTarget: number;
  bedCurrent: number;
  bedTarget: number;
  progress: number;
  currentFilename: string | null;
  printDurationSec: number;
  message: string | null;
}

const VALID_RAW_PRINT_STATES = new Set<MoonrakerRawPrintState>([
  "standby",
  "printing",
  "paused",
  "complete",
  "cancelled",
  "error",
]);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const HAS_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const MAX_STATUS_MESSAGE_LEN = 200;
const MAX_FILENAME_LEN = 180;
// Reported Moonraker paths include the `lapin/` prefix (6 chars) + up to MAX_FILENAME_LEN + `.gcode` (6 chars)
// and optional leading slash, so never truncate valid `lapin/` filenames before equality matching.
const MAX_REPORTED_FILENAME_LEN = MAX_FILENAME_LEN + 20;
const MAX_ONESHOT_TOKEN_LEN = 1024;

export function normalizeMoonrakerBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Invalid Moonraker base URL",
    });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Moonraker base URL must use http:// or https://",
    });
  }
  if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Moonraker base URL must not include embedded credentials",
    });
  }

  parsed.search = "";
  parsed.hash = "";
  // Ensure trailing slash is stripped so joining relative paths is predictable.
  if (parsed.pathname.endsWith("/") && parsed.pathname !== "/") {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  }
  return parsed;
}

export function buildMoonrakerHttpUrl(
  baseUrl: URL,
  endpointPath: string,
  query?: Record<string, string>,
): URL {
  const basePath = baseUrl.pathname === "/" ? "" : baseUrl.pathname;
  const cleanEndpoint = endpointPath.startsWith("/")
    ? endpointPath
    : `/${endpointPath}`;
  const target = new URL(baseUrl.origin + basePath + cleanEndpoint);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      target.searchParams.set(key, value);
    }
  }
  return target;
}

export function buildMoonrakerWsUrl(
  baseUrl: URL,
  oneshotToken?: string,
): string {
  const wsUrl = buildMoonrakerHttpUrl(baseUrl, "/websocket");
  wsUrl.protocol = baseUrl.protocol === "https:" ? "wss:" : "ws:";
  if (oneshotToken) {
    wsUrl.searchParams.set("token", oneshotToken);
  }
  return wsUrl.toString();
}

export function sanitizeUploadFilename(rawFilename: string): string {
  const normalized = rawFilename.replaceAll("\\", "/");
  const base = path.posix
    .basename(normalized)
    .replace(CONTROL_CHARS_RE, "")
    .replace(/["'<>|:*?/\\]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^\.+/, "");

  const trimmed = base.slice(0, MAX_FILENAME_LEN).trim();
  if (!trimmed) {
    return "job.gcode";
  }
  return trimmed.toLowerCase().endsWith(".gcode") ? trimmed : `${trimmed}.gcode`;
}

export function buildMoonrakerLapinPath(rawFilename: string): string {
  return `lapin/${sanitizeUploadFilename(rawFilename)}`;
}

export function matchesMoonrakerLapinFilename(
  reportedFilename: string | null | undefined,
  expectedFilename: string | null | undefined,
): boolean {
  if (!reportedFilename || !expectedFilename) {
    return false;
  }
  const normalizedReported = reportedFilename
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .trim();
  const expectedPath = buildMoonrakerLapinPath(expectedFilename);
  return normalizedReported === expectedPath;
}

export function assertValidSha256(sha256: string): string {
  const clean = sha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(clean)) {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: "Invalid G-code SHA-256 digest",
    });
  }
  return clean;
}

export function sanitizeMoonrakerText(
  raw: unknown,
  secrets: readonly (string | undefined)[] = [],
  maxLength = MAX_STATUS_MESSAGE_LEN,
): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  let cleaned = raw.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return null;
  }
  for (const secret of secrets) {
    if (secret && secret.length > 0 && cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

export function parseDiskUsageResponse(payload: unknown): StorageSpaceInfo {
  const root = asPlainRecord(payload);
  const result = asPlainRecord(root?.["result"]);
  const diskUsage = asPlainRecord(result?.["disk_usage"]);
  if (!diskUsage) {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "Malformed Moonraker storage response",
    });
  }

  const free = diskUsage["free"];
  const total = diskUsage["total"];
  if (
    typeof free !== "number" ||
    !Number.isFinite(free) ||
    free < 0 ||
    typeof total !== "number" ||
    !Number.isFinite(total) ||
    total <= 0
  ) {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "Malformed Moonraker storage response",
    });
  }

  return {
    freeBytes: Math.floor(free),
    totalBytes: Math.floor(total),
  };
}

export function parseOneshotTokenResponse(payload: unknown): string {
  const root = asPlainRecord(payload);
  const token = root?.["result"];
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > MAX_ONESHOT_TOKEN_LEN ||
    /[\s\u0000-\u001f\u007f]/.test(token)
  ) {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: "Malformed Moonraker oneshot token response",
    });
  }
  return token;
}

export function resolveMoonrakerCameraUrl(
  rawUrl: unknown,
  baseUrl: URL,
  options?: { enforceSameHost?: boolean },
): string | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  if (HAS_CONTROL_CHARS_RE.test(rawUrl)) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes("\\")) {
    return null;
  }

  // Reject protocol-relative URLs (e.g. //evil.example/cam) from untrusted upstream payloads.
  if (/^[/\\]{2}/.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  // For untrusted auto-discovered `/server/webcams/list` URLs, enforce same hostname as Moonraker
  // so a printer on `wlan0` cannot pivot CameraProxyService to Pi loopback (127.0.0.1) or UNIFOR LAN.
  if (options?.enforceSameHost) {
    const targetHost = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const baseHost = baseUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (targetHost !== baseHost) {
      return null;
    }
  }

  return parsed.toString();
}

export function parseWebcamsListResponse(
  payload: unknown,
  baseUrl: URL,
): CameraSource | null {
  const root = asPlainRecord(payload);
  const result = asPlainRecord(root?.["result"]);
  const webcams = result?.["webcams"];
  if (!Array.isArray(webcams)) {
    return null;
  }

  for (const item of webcams) {
    const cam = asPlainRecord(item);
    if (!cam) continue;
    if (cam["enabled"] === false) continue;

    const streamUrl = resolveMoonrakerCameraUrl(cam["stream_url"], baseUrl, {
      enforceSameHost: true,
    });
    const snapshotUrl = resolveMoonrakerCameraUrl(cam["snapshot_url"], baseUrl, {
      enforceSameHost: true,
    });

    if (streamUrl) {
      return {
        streamUrl,
        snapshotUrl,
      };
    }
    if (snapshotUrl) {
      return {
        streamUrl: snapshotUrl,
        snapshotUrl,
      };
    }
  }

  return null;
}

export function parseMoonrakerStatusPatch(
  statusObj: unknown,
  secrets: readonly (string | undefined)[] = [],
): MoonrakerStatusPatch | null {
  const root = asPlainRecord(statusObj);
  if (!root) {
    return null;
  }

  const patch: MoonrakerStatusPatch = {};
  let hasAny = false;

  const printStats = asPlainRecord(root["print_stats"]);
  if (printStats) {
    const rawState = printStats["state"];
    if (
      typeof rawState === "string" &&
      VALID_RAW_PRINT_STATES.has(rawState as MoonrakerRawPrintState)
    ) {
      patch.rawPrintState = rawState as MoonrakerRawPrintState;
      hasAny = true;
    }

    if (Object.prototype.hasOwnProperty.call(printStats, "filename")) {
      const fn = printStats["filename"];
      if (fn === null || fn === "") {
        patch.filename = null;
        hasAny = true;
      } else {
        const safeFn = sanitizeMoonrakerText(
          fn,
          secrets,
          MAX_REPORTED_FILENAME_LEN,
        );
        patch.filename = safeFn;
        hasAny = true;
      }
    }

    const printDuration = asFiniteNonNegative(printStats["print_duration"]);
    if (printDuration !== null) {
      patch.printDurationSec = printDuration;
      hasAny = true;
    }

    const totalDuration = asFiniteNonNegative(printStats["total_duration"]);
    if (totalDuration !== null) {
      patch.totalDurationSec = totalDuration;
      hasAny = true;
    }

    if (Object.prototype.hasOwnProperty.call(printStats, "message")) {
      patch.message = sanitizeMoonrakerText(printStats["message"], secrets);
      hasAny = true;
    }
  }

  const displayStatus = asPlainRecord(root["display_status"]);
  if (displayStatus) {
    const rawProgress = displayStatus["progress"];
    if (typeof rawProgress === "number" && Number.isFinite(rawProgress)) {
      patch.progress = Math.min(1, Math.max(0, rawProgress));
      hasAny = true;
    }
  }

  const extruder = asPlainRecord(root["extruder"]);
  if (extruder) {
    const temp = asFiniteNumber(extruder["temperature"]);
    if (temp !== null) {
      patch.nozzleCurrent = temp;
      hasAny = true;
    }
    const target = asFiniteNonNegative(extruder["target"]);
    if (target !== null) {
      patch.nozzleTarget = target;
      hasAny = true;
    }
  }

  const heaterBed = asPlainRecord(root["heater_bed"]);
  if (heaterBed) {
    const temp = asFiniteNumber(heaterBed["temperature"]);
    if (temp !== null) {
      patch.bedCurrent = temp;
      hasAny = true;
    }
    const target = asFiniteNonNegative(heaterBed["target"]);
    if (target !== null) {
      patch.bedTarget = target;
      hasAny = true;
    }
  }

  return hasAny ? patch : null;
}

export function mapMoonrakerOperationalState(
  snapshot: MoonrakerTelemetrySnapshot,
): PrinterOperationalState {
  switch (snapshot.rawPrintState) {
    case "printing": {
      const nozzleHeating =
        snapshot.nozzleTarget > 0 &&
        snapshot.nozzleCurrent < snapshot.nozzleTarget - 3;
      const bedHeating =
        snapshot.bedTarget > 0 && snapshot.bedCurrent < snapshot.bedTarget - 3;
      if (
        snapshot.progress <= 0.001 &&
        snapshot.printDurationSec <= 1 &&
        (nozzleHeating || bedHeating)
      ) {
        return "heating";
      }
      return "printing";
    }
    case "paused":
      return "paused";
    case "error":
      return "error";
    case "standby":
    case "complete":
    case "cancelled":
      return "idle";
    case null:
      return "offline";
  }
}

export function computeEstimatedTotalSec(
  progress: number,
  printDurationSec: number,
): number | null {
  if (
    !Number.isFinite(progress) ||
    !Number.isFinite(printDurationSec) ||
    progress <= 0.01 ||
    printDurationSec <= 0
  ) {
    return null;
  }
  const estimated = Math.round(printDurationSec / progress);
  return Number.isFinite(estimated) && estimated >= 0 ? estimated : null;
}

export function asPlainRecord(
  value: unknown,
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asFiniteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}
