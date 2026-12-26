import { useEffect, useState } from "react";
import {
  computeNextThermalStaleDelayMs,
  TEMPERATURE_STALE_MS,
  type ThermalStatusLike,
} from "../core/printer-view-model.js";

export function useThermalClock(status: ThermalStatusLike | undefined, periodicMs = 0) {
  const [clockMs, setClockMs] = useState<number>(() => Date.now());
  const hasStatus = Boolean(status);

  useEffect(() => {
    if (!hasStatus || periodicMs <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setClockMs(Date.now());
    }, periodicMs);
    return () => window.clearInterval(timer);
  }, [hasStatus, periodicMs]);

  useEffect(() => {
    if (!status || status.state === "offline") {
      return;
    }
    const nowMs = Date.now();
    const delayMs = computeNextThermalStaleDelayMs(
      status,
      nowMs,
      TEMPERATURE_STALE_MS,
      clockMs,
    );
    if (delayMs === null) {
      return;
    }
    if (delayMs === 0) {
      setClockMs(nowMs);
      return;
    }
    const timer = window.setTimeout(() => {
      setClockMs(Date.now());
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    status?.state,
    status?.temperaturesAvailable,
    status?.temperaturesUpdatedAt,
    status?.nozzleTempAvailable,
    status?.bedTempAvailable,
    status?.nozzleTempUpdatedAt,
    status?.bedTempUpdatedAt,
    clockMs,
  ]);

  return Math.max(clockMs, Date.now());
}
