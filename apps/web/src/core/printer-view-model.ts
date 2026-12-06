import type { PrinterProfile, PrinterStatus } from "@lapam/shared";
import { STRINGS } from "../strings/pt-br.js";
import { formatClock, formatDuration } from "./formatters.js";

export type CardVisualState =
  | "printing"
  | "paused"
  | "attention"
  | "ready"
  | "error"
  | "offline";

export type PrinterFilterKey = "all" | "printing" | "attention" | "ready";

export function deriveCardVisualState(
  profile: PrinterProfile,
  status: PrinterStatus,
): CardVisualState {
  if (status.state === "offline") return "offline";
  if (status.state === "error") return "error";
  if (status.state === "printing" || status.state === "heating") return "printing";
  if (status.state === "paused") return "paused";
  if (profile.maintenanceMode) return "attention";
  if (profile.bedState === "clear_confirmed") return "ready";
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
): boolean {
  return (
    !profile.maintenanceMode &&
    status.state === "idle" &&
    profile.bedState === "clear_confirmed"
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
    const bedTarget = Math.round(status.temperatures.bedTarget);
    return {
      main: STRINGS.printerCard.etaPaused,
      sub:
        bedTarget > 0
          ? STRINGS.printerCard.etaPausedBedTemp(bedTarget)
          : STRINGS.printerCard.heaterOff,
    };
  }
  if (status.state === "heating") {
    return {
      main: STRINGS.printerCard.etaHeating,
      sub: STRINGS.printerCard.etaHeatingNozzleTarget(
        Math.round(status.temperatures.nozzleTarget),
      ),
    };
  }
  if (status.estimatedTotalSec !== null && status.estimatedTotalSec > 0) {
    const remainingSec = Math.max(
      0,
      status.estimatedTotalSec - status.printDurationSec,
    );
    const endsAt = new Date(nowMs + remainingSec * 1000);
    return {
      main: STRINGS.printerCard.etaRemaining(formatDuration(remainingSec)),
      sub: STRINGS.printerCard.etaEndsAt(formatClock(endsAt)),
    };
  }
  return {
    main: STRINGS.printerCard.etaEstimating,
    sub: STRINGS.printerCard.etaElapsed(formatDuration(status.printDurationSec)),
  };
}
