import type { PrintJob, PrinterProfile, PrinterStatus } from "@lapin/shared";
import { STRINGS } from "../strings/pt-br.js";
import {
  formatClock,
  formatDuration,
  formatRelativeDateTime,
} from "./formatters.js";

export type CardVisualState =
  | "printing"
  | "paused"
  | "attention"
  | "ready"
  | "error"
  | "offline";

export type PrinterFilterKey = "all" | "printing" | "attention" | "ready";

export type PrinterSortKey = "bay" | "attention" | "printing" | "ready";

export const PRINTER_SORT_KEYS: readonly PrinterSortKey[] = [
  "bay",
  "attention",
  "printing",
  "ready",
] as const;

export const DASHBOARD_FLEET_SEARCH_THRESHOLD = 1;

export const MAX_PRINTER_SUGGESTIONS = 6;

export interface TextHighlightSegment {
  text: string;
  match: boolean;
}

export interface PrinterSuggestionItem {
  printerId: string;
  bayIndex: string;
  name: string;
  model: string;
  adapterLabel: string;
  matchedFilename: string | null;
  visualState: CardVisualState;
}

export function isFleetSearchEnabled(printerCount: number): boolean {
  return printerCount >= DASHBOARD_FLEET_SEARCH_THRESHOLD;
}

function normalizeForCompare(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function normalizeSearchText(value: string): string {
  return normalizeForCompare(value).trim();
}

export function splitHighlightSegments(
  text: string,
  rawQuery: string,
): TextHighlightSegment[] {
  const query = normalizeSearchText(rawQuery);
  if (!query || !text) {
    return [{ text, match: false }];
  }

  const chars = Array.from(text);
  let normalized = "";
  const normToCharIdx: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const piece = normalizeForCompare(chars[i] ?? "");
    for (let j = 0; j < piece.length; j++) {
      normalized += piece[j];
      normToCharIdx.push(i);
    }
  }

  const startNorm = normalized.indexOf(query);
  if (startNorm < 0) {
    return [{ text, match: false }];
  }
  const endNorm = startNorm + query.length - 1;
  const startChar = normToCharIdx[startNorm];
  let endChar = normToCharIdx[endNorm];
  if (startChar === undefined || endChar === undefined) {
    return [{ text, match: false }];
  }
  // Keep trailing Unicode combining marks (e.g. NFD macOS filenames) attached to the matched grapheme
  while (endChar + 1 < chars.length && /\p{M}/u.test(chars[endChar + 1] ?? "")) {
    endChar += 1;
  }

  const before = chars.slice(0, startChar).join("");
  const hit = chars.slice(startChar, endChar + 1).join("");
  const after = chars.slice(endChar + 1).join("");
  const segments: TextHighlightSegment[] = [];
  if (before) segments.push({ text: before, match: false });
  if (hit) segments.push({ text: hit, match: true });
  if (after) segments.push({ text: after, match: false });
  return segments;
}

export function buildPrinterSuggestions(
  printers: readonly { profile: PrinterProfile; status: PrinterStatus }[],
  latestJobByPrinter: ReadonlyMap<
    string,
    Pick<PrintJob, "filename" | "userDisplayName">
  >,
  rawQuery: string,
  limit: number = MAX_PRINTER_SUGGESTIONS,
  nowMs: number = Date.now(),
): PrinterSuggestionItem[] {
  const query = normalizeSearchText(rawQuery);
  if (!query || limit <= 0) {
    return [];
  }

  const scored: Array<{ score: number; item: PrinterSuggestionItem }> = [];
  for (let idx = 0; idx < printers.length; idx++) {
    const entry = printers[idx];
    if (!entry) continue;
    const { profile, status } = entry;
    const bayIndex = String(idx + 1).padStart(2, "0");
    const latestJob = latestJobByPrinter.get(profile.id);

    if (!matchesPrinterSearch(profile, status, bayIndex, latestJob, query)) {
      continue;
    }

    const normName = normalizeSearchText(profile.name);
    const normModel = normalizeSearchText(profile.model);
    const normCurrent = normalizeSearchText(status.currentFilename ?? "");
    const normLast = normalizeSearchText(latestJob?.filename ?? "");

    let score = 4;
    if (normName.startsWith(query) || bayIndex === query) {
      score = 0;
    } else if (normName.includes(query)) {
      score = 1;
    } else if (normModel.includes(query)) {
      score = 2;
    } else if (normCurrent.includes(query) || normLast.includes(query)) {
      score = 3;
    }

    const matchedFilename =
      normCurrent && normCurrent.includes(query)
        ? status.currentFilename
        : normLast && normLast.includes(query)
          ? (latestJob?.filename ?? null)
          : null;

    scored.push({
      score,
      item: {
        printerId: profile.id,
        bayIndex,
        name: profile.name,
        model: profile.model,
        adapterLabel: STRINGS.labels.adapterType[profile.adapterType],
        matchedFilename,
        visualState: deriveCardVisualState(profile, status, nowMs),
      },
    });
  }

  return scored
    .sort(
      (a, b) =>
        a.score - b.score || a.item.bayIndex.localeCompare(b.item.bayIndex),
    )
    .slice(0, limit)
    .map((entry) => entry.item);
}

export function matchesPrinterSearch(
  profile: Pick<PrinterProfile, "name" | "model" | "adapterType">,
  status: Pick<PrinterStatus, "currentFilename">,
  bayIndex: string,
  latestJob: Pick<PrintJob, "filename" | "userDisplayName"> | undefined,
  rawQuery: string,
): boolean {
  const query = normalizeSearchText(rawQuery);
  if (!query) return true;

  const haystack = [
    bayIndex,
    STRINGS.printerCard.bayTitle(bayIndex),
    profile.name,
    profile.model,
    STRINGS.labels.adapterType[profile.adapterType],
    status.currentFilename ?? "",
    latestJob?.filename ?? "",
    latestJob?.userDisplayName ?? "",
  ]
    .map(normalizeSearchText)
    .join(" ");

  return haystack.includes(query);
}

function sortGroupRank(
  visualState: CardVisualState,
  sortKey: Exclude<PrinterSortKey, "bay">,
): number {
  const isPrinting = visualState === "printing" || visualState === "paused";
  const isAttention =
    visualState === "attention" ||
    visualState === "error" ||
    visualState === "offline";
  const isReady = visualState === "ready";

  if (sortKey === "attention") {
    return isAttention ? 0 : isPrinting ? 1 : 2;
  }
  if (sortKey === "printing") {
    return isPrinting ? 0 : isAttention ? 1 : 2;
  }
  return isReady ? 0 : isAttention ? 1 : 2;
}

export function sortDashboardPrinters<
  T extends { bayIndex: string; visualState: CardVisualState },
>(items: readonly T[], sortKey: PrinterSortKey): T[] {
  if (sortKey === "bay") {
    return [...items].sort((a, b) => a.bayIndex.localeCompare(b.bayIndex));
  }
  return [...items].sort(
    (a, b) =>
      sortGroupRank(a.visualState, sortKey) -
        sortGroupRank(b.visualState, sortKey) ||
      a.bayIndex.localeCompare(b.bayIndex),
  );
}

export function isBedConfirmationValid(
  profile: Pick<
    PrinterProfile,
    "bedState" | "bedConfirmedAt" | "bedConfirmExpiresAt"
  >,
  nowMs: number = Date.now(),
): boolean {
  if (profile.bedState !== "clear_confirmed" || !profile.bedConfirmedAt) {
    return false;
  }
  if (profile.bedConfirmExpiresAt === null) {
    return false;
  }
  if (typeof profile.bedConfirmExpiresAt === "string") {
    const expiresAtMs = Date.parse(profile.bedConfirmExpiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      return false;
    }
    return expiresAtMs > nowMs;
  }
  return true;
}

export function isBedConfirmationExpired(
  profile: Pick<
    PrinterProfile,
    "bedState" | "bedConfirmedAt" | "bedConfirmExpiresAt"
  >,
  nowMs: number = Date.now(),
): boolean {
  if (profile.bedState !== "clear_confirmed") {
    return false;
  }
  if (profile.bedConfirmExpiresAt === null) {
    return true;
  }
  if (typeof profile.bedConfirmExpiresAt === "string") {
    const expiresAtMs = Date.parse(profile.bedConfirmExpiresAt);
    return !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs;
  }
  return false;
}

export const TEMPERATURE_STALE_MS = 90_000;

export type ThermalSensorKey = "nozzle" | "bed";

export type ThermalAvailabilityLike = Pick<
  PrinterStatus,
  "temperaturesAvailable" | "nozzleTempAvailable" | "bedTempAvailable"
>;

export type ThermalStatusLike = Pick<
  PrinterStatus,
  | "state"
  | "temperaturesAvailable"
  | "temperaturesUpdatedAt"
  | "nozzleTempAvailable"
  | "bedTempAvailable"
  | "nozzleTempUpdatedAt"
  | "bedTempUpdatedAt"
>;

export function isSensorTemperatureAvailable(
  status: ThermalAvailabilityLike,
  sensor: ThermalSensorKey,
): boolean {
  const perSensor =
    sensor === "nozzle" ? status.nozzleTempAvailable : status.bedTempAvailable;
  if (perSensor !== undefined) {
    return perSensor;
  }
  return status.temperaturesAvailable !== false;
}

export function getSensorTemperatureUpdatedAt(
  status: ThermalStatusLike,
  sensor: ThermalSensorKey,
): string | null {
  const perSensor =
    sensor === "nozzle" ? status.nozzleTempUpdatedAt : status.bedTempUpdatedAt;
  if (perSensor !== undefined) {
    return perSensor;
  }
  return status.temperaturesUpdatedAt ?? null;
}

export function isTemperatureReadingUnavailable(
  status: ThermalAvailabilityLike,
): boolean {
  return (
    !isSensorTemperatureAvailable(status, "nozzle") &&
    !isSensorTemperatureAvailable(status, "bed")
  );
}

export type ThermalSensorState = "current" | "stale" | "unavailable";

export interface ClassifiedThermalSensor {
  sensor: ThermalSensorKey;
  state: ThermalSensorState;
  current: number | null;
  target: number | null;
  updatedAt: string | null;
}

export type ThermalSensorStatusLike = ThermalStatusLike &
  Pick<PrinterStatus, "temperatures">;

export function isSensorTemperatureStale(
  status: ThermalStatusLike,
  sensor: ThermalSensorKey,
  nowMs: number = Date.now(),
  maxAgeMs: number = TEMPERATURE_STALE_MS,
): boolean {
  if (!isSensorTemperatureAvailable(status, sensor)) {
    return false;
  }
  if (status.state === "offline") {
    return true;
  }
  const ts = getSensorTemperatureUpdatedAt(status, sensor);
  if (typeof ts !== "string" || ts.length === 0) {
    return false;
  }
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) {
    return false;
  }
  return nowMs - parsed >= maxAgeMs;
}

export function classifyThermalSensor(
  status: ThermalSensorStatusLike,
  sensor: ThermalSensorKey,
  nowMs: number = Date.now(),
  maxAgeMs: number = TEMPERATURE_STALE_MS,
): ClassifiedThermalSensor {
  if (!isSensorTemperatureAvailable(status, sensor)) {
    return {
      sensor,
      state: "unavailable",
      current: null,
      target: null,
      updatedAt: null,
    };
  }
  const rawCurrent =
    sensor === "nozzle"
      ? status.temperatures.nozzleCurrent
      : status.temperatures.bedCurrent;
  const rawTarget =
    sensor === "nozzle"
      ? status.temperatures.nozzleTarget
      : status.temperatures.bedTarget;
  const current = Number.isFinite(rawCurrent) ? rawCurrent : null;
  const target = Number.isFinite(rawTarget) ? rawTarget : null;
  if (current === null) {
    return {
      sensor,
      state: "unavailable",
      current: null,
      target,
      updatedAt: null,
    };
  }
  const updatedAt = getSensorTemperatureUpdatedAt(status, sensor);
  const stale = isSensorTemperatureStale(status, sensor, nowMs, maxAgeMs);
  return {
    sensor,
    state: stale ? "stale" : "current",
    current,
    target,
    updatedAt,
  };
}

/**
 * A03: Returns milliseconds until the soonest fresh available online sensor
 * crosses `maxAgeMs`, `0` when already past the boundary relative to `clockMs`,
 * or `null` when offline or no fresh available sensors remain.
 */
export function computeNextThermalStaleDelayMs(
  status: ThermalStatusLike | null | undefined,
  nowMs: number = Date.now(),
  maxAgeMs: number = TEMPERATURE_STALE_MS,
  clockMs: number = nowMs,
): number | null {
  if (!status || status.state === "offline") {
    return null;
  }
  let soonestMs: number | null = null;
  for (const sensor of ["nozzle", "bed"] as const) {
    if (!isSensorTemperatureAvailable(status, sensor)) {
      continue;
    }
    const ts = getSensorTemperatureUpdatedAt(status, sensor);
    if (typeof ts !== "string" || ts.length === 0) {
      continue;
    }
    const parsed = Date.parse(ts);
    if (!Number.isFinite(parsed)) {
      continue;
    }
    const staleAtMs = parsed + maxAgeMs;
    const delta = staleAtMs - nowMs;
    if (delta <= 0) {
      if (clockMs < staleAtMs) {
        return 0;
      }
      continue;
    }
    if (soonestMs === null || delta < soonestMs) {
      soonestMs = delta;
    }
  }
  if (soonestMs === null) {
    return null;
  }
  return Math.min(24 * 3600 * 1000, soonestMs + 50);
}

export function isTemperatureReadingStale(
  status: ThermalStatusLike,
  nowMs: number = Date.now(),
  maxAgeMs: number = TEMPERATURE_STALE_MS,
): boolean {
  return (
    isSensorTemperatureStale(status, "nozzle", nowMs, maxAgeMs) ||
    isSensorTemperatureStale(status, "bed", nowMs, maxAgeMs)
  );
}

export function getOldestStaleTemperatureTimestamp(
  status: ThermalStatusLike,
  nowMs: number = Date.now(),
  maxAgeMs: number = TEMPERATURE_STALE_MS,
): string | null {
  let oldestIso: string | null = null;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const sensor of ["nozzle", "bed"] as const) {
    if (!isSensorTemperatureStale(status, sensor, nowMs, maxAgeMs)) {
      continue;
    }
    const ts = getSensorTemperatureUpdatedAt(status, sensor);
    if (!ts) continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldestIso = ts;
    }
  }
  return oldestIso ?? status.temperaturesUpdatedAt ?? null;
}

export function deriveCardVisualState(
  profile: PrinterProfile,
  status: PrinterStatus,
  nowMs: number = Date.now(),
): CardVisualState {
  if (status.state === "offline") return "offline";
  if (status.state === "error") return "error";
  if (status.state === "printing" || status.state === "heating") return "printing";
  if (status.state === "paused") return "paused";
  if (profile.maintenanceMode) return "attention";
  if (isBedConfirmationValid(profile, nowMs)) return "ready";
  return "attention";
}

export function matchesPrinterFilter(
  visualState: CardVisualState,
  filter: PrinterFilterKey,
): boolean {
  if (filter === "all") return true;
  if (filter === "printing") {
    return visualState === "printing" || visualState === "paused";
  }
  if (filter === "attention") {
    return (
      visualState === "attention" ||
      visualState === "error" ||
      visualState === "offline"
    );
  }
  return visualState === "ready";
}

export function isPrinterBusy(status: PrinterStatus): boolean {
  return (
    status.state === "printing" ||
    status.state === "heating" ||
    status.state === "paused"
  );
}

export function canStartNewPrint(
  profile: PrinterProfile,
  status: PrinterStatus,
  nowMs: number = Date.now(),
): boolean {
  return (
    !profile.maintenanceMode &&
    status.state === "idle" &&
    isBedConfirmationValid(profile, nowMs)
  );
}

export function formatPrinterEndpoint(profile: PrinterProfile): {
  label: string;
  displayValue: string;
  copyValue: string;
} {
  const cfg = profile.connectionConfig;
  if (cfg.type === "moonraker") {
    return {
      label: STRINGS.printerCard.endpointLabels.moonraker,
      displayValue: cfg.baseUrl.replace(/^https?:\/\//, ""),
      copyValue: cfg.baseUrl,
    };
  }
  if (cfg.type === "marlin-serial") {
    return {
      label: STRINGS.printerCard.endpointLabels["marlin-serial"],
      displayValue: cfg.devicePath,
      copyValue: cfg.devicePath,
    };
  }
  return {
    label: STRINGS.printerCard.endpointLabels.mock,
    displayValue: `mock://${cfg.preset} (${cfg.speedMultiplier}x)`,
    copyValue: `mock://${cfg.preset}`,
  };
}

export function computeThermalBarPercent(
  current: number,
  target: number,
  maxLimit: number,
): number {
  const denom = target > 0 ? target : Math.max(1, maxLimit);
  return Math.max(0, Math.min(100, Math.round((current / denom) * 100)));
}

/** Split only the display label. Keep the original name for titles and file operations. */
export function splitCardFilename(name: string): [string, string] {
  const chars = Array.from(name.normalize("NFC"));
  if (chars.length <= 24) return [name, ""];
  return [chars.slice(0, -14).join(""), chars.slice(-14).join("")];
}

export function formatTemperatureSubLabel(
  current: number,
  target: number,
  isBed: boolean,
): string {
  if (target > 0) {
    return `/ ${Math.round(target)} °C`;
  }
  if (current >= 45) {
    return STRINGS.printerCard.cooling;
  }
  return isBed ? STRINGS.printerCard.bedCold : STRINGS.printerCard.heaterOff;
}

export function formatEtaSummary(
  status: PrinterStatus,
  nowMs: number = Date.now(),
): { main: string; sub: string } {
  if (status.state === "paused") {
    const bed = classifyThermalSensor(status, "bed", nowMs);
    if (bed.state === "stale") {
      return { main: STRINGS.printerCard.etaPaused, sub: STRINGS.printerCard.tempStaleTag };
    }
    return {
      main: STRINGS.printerCard.etaPaused,
      sub:
        bed.state !== "current" || bed.target === null
          ? STRINGS.printerCard.tempUnavailable
          : bed.target > 0
            ? STRINGS.printerCard.etaPausedBedTemp(Math.round(bed.target))
            : STRINGS.printerCard.heaterOff,
    };
  }
  if (status.state === "heating") {
    const nozzle = classifyThermalSensor(status, "nozzle", nowMs);
    if (nozzle.state === "stale") {
      return { main: STRINGS.printerCard.etaHeating, sub: STRINGS.printerCard.tempStaleTag };
    }
    return {
      main: STRINGS.printerCard.etaHeating,
      sub: nozzle.state === "current" && nozzle.target !== null
        ? STRINGS.printerCard.etaHeatingNozzleTarget(Math.round(nozzle.target))
        : STRINGS.printerCard.tempUnavailable,
    };
  }
  const elapsed = Number.isFinite(status.printDurationSec) ? Math.max(0, status.printDurationSec) : 0;
  const estimating = {
    main: STRINGS.printerCard.etaEstimating,
    sub: STRINGS.printerCard.etaElapsed(formatDuration(elapsed)),
  };
  if (status.estimatedTotalSec !== null && status.estimatedTotalSec > 0) {
    const remainingSec = Math.max(
      0,
      status.estimatedTotalSec - elapsed,
    );
    const endsAt = new Date(nowMs + remainingSec * 1000);
    if (!Number.isFinite(endsAt.getTime())) return estimating;
    const tomorrow = new Date(nowMs);
    tomorrow.setHours(24, 0, 0, 0);
    return {
      main: STRINGS.printerCard.etaRemaining(formatDuration(remainingSec)),
      sub: endsAt < tomorrow
        ? STRINGS.printerCard.etaEndsAt(formatClock(endsAt))
        : endsAt.toDateString() === tomorrow.toDateString()
          ? STRINGS.printerCard.tomorrow(formatClock(endsAt))
          : STRINGS.printerCard.etaEndsAt(formatRelativeDateTime(endsAt.toISOString(), nowMs)),
    };
  }
  return estimating;
}

export interface PrinterCalloutModel {
  tone: "err" | "warn" | "ok";
  icon: "alert" | "wrench" | "check" | "lock";
  title: string;
  description: string;
  technicalDetails?: string;
}

export function hasThermalUnconfirmedAlert(
  message: string | null | undefined,
): message is string {
  return (
    typeof message === "string" &&
    (message.includes("MARLIN_CANCEL_UNCONFIRMED") ||
      message.includes("HEATERS_MAY_BE_ON"))
  );
}

export function resolvePrinterCallout(
  profile: Pick<
    PrinterProfile,
    | "maintenanceMode"
    | "bedState"
    | "bedConfirmedBy"
    | "bedConfirmedAt"
    | "bedConfirmExpiresAt"
  >,
  status: Pick<PrinterStatus, "state" | "message">,
  hasCamera: boolean,
  nowMs: number = Date.now(),
): PrinterCalloutModel {
  if (hasThermalUnconfirmedAlert(status.message)) {
    return {
      tone: "err",
      icon: "alert",
      title: STRINGS.printerCard.callouts.thermalAlertTitle,
      description: STRINGS.printerCard.callouts.thermalAlertDesc,
      technicalDetails: status.message,
    };
  }
  if (status.state === "offline") {
    return {
      tone: "err",
      icon: "alert",
      title: STRINGS.printerCard.callouts.offlineTitle,
      description: status.message ?? STRINGS.printerCard.callouts.offlineDesc,
    };
  }
  if (status.state === "error") {
    return {
      tone: "err",
      icon: "alert",
      title: STRINGS.printerCard.callouts.errorTitle,
      description: status.message ?? STRINGS.printerCard.callouts.errorDesc,
    };
  }
  if (profile.maintenanceMode) {
    return {
      tone: "warn",
      icon: "wrench",
      title: STRINGS.printerCard.callouts.maintenanceTitle,
      description: STRINGS.printerCard.callouts.maintenanceDesc,
    };
  }
  if (profile.bedState === "clear_confirmed") {
    if (isBedConfirmationExpired(profile, nowMs)) {
      return {
        tone: "warn",
        icon: "lock",
        title: STRINGS.printerCard.callouts.bedExpiredTitle,
        description: STRINGS.printerCard.callouts.bedExpiredDesc,
      };
    }
    return {
      tone: "ok",
      icon: "check",
      title: STRINGS.printerCard.callouts.readyTitle,
      description:
        profile.bedConfirmedBy && profile.bedConfirmedAt
          ? STRINGS.printerCard.bedReleasedBy(
              profile.bedConfirmedBy,
              formatRelativeDateTime(profile.bedConfirmedAt, nowMs),
            )
          : STRINGS.printerCard.callouts.readyDescFallback,
    };
  }
  if (profile.bedState === "occupied") {
    return {
      tone: "warn",
      icon: "lock",
      title: STRINGS.printerCard.callouts.occupiedTitle,
      description: STRINGS.printerCard.callouts.occupiedDesc,
    };
  }
  return {
    tone: "warn",
    icon: "lock",
    title: STRINGS.printerCard.callouts.unknownTitle,
    description: hasCamera
      ? STRINGS.printerCard.callouts.unknownDesc
      : STRINGS.printerCard.callouts.unknownDescNoCamera,
  };
}
