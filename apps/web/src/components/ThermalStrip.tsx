import { useEffect, useState } from "react";
import type { PrinterProfile, PrinterStatus } from "@lapin/shared";
import { formatRelativeDateTime } from "../core/formatters.js";
import {
  classifyThermalSensor,
  computeNextThermalStaleDelayMs,
  computeThermalBarPercent,
  formatTemperatureSubLabel,
  getOldestStaleTemperatureTimestamp,
  TEMPERATURE_STALE_MS,
  type ThermalSensorStatusLike,
  type ThermalStatusLike,
} from "../core/printer-view-model.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface ThermalStripProps {
  profile: Pick<PrinterProfile, "name" | "maxNozzleTemp" | "maxBedTemp">;
  temperatures: PrinterStatus["temperatures"];
  status?: ThermalStatusLike;
}

export function ThermalStrip({
  profile,
  temperatures,
  status,
}: ThermalStripProps) {
  const [clockMs, setClockMs] = useState<number>(() => Date.now());
  const hasStatus = Boolean(status);

  useEffect(() => {
    if (!hasStatus) {
      return;
    }
    const timer = window.setInterval(() => {
      setClockMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasStatus]);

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

  const nowMs = Math.max(clockMs, Date.now());
  const sensorStatus: ThermalSensorStatusLike = status
    ? { ...status, temperatures }
    : {
        state: "idle",
        temperatures,
        temperaturesAvailable: true,
        temperaturesUpdatedAt: null,
        nozzleTempAvailable: true,
        bedTempAvailable: true,
        nozzleTempUpdatedAt: null,
        bedTempUpdatedAt: null,
      };

  const nozzle = classifyThermalSensor(sensorStatus, "nozzle", nowMs);
  const bed = classifyThermalSensor(sensorStatus, "bed", nowMs);
  const bothUnavailable =
    nozzle.state === "unavailable" && bed.state === "unavailable";
  const nozzleStale = nozzle.state === "stale";
  const bedStale = bed.state === "stale";
  const anyStale = nozzleStale || bedStale;

  let staleNoteText: string | null = null;
  if (nozzleStale && !bedStale) {
    staleNoteText = nozzle.updatedAt
      ? STRINGS.printerCard.tempStaleSensorReading(
          STRINGS.printerCard.nozzle,
          formatRelativeDateTime(nozzle.updatedAt, nowMs),
        )
      : STRINGS.printerCard.tempStaleSensorNoTime(STRINGS.printerCard.nozzle);
  } else if (bedStale && !nozzleStale) {
    staleNoteText = bed.updatedAt
      ? STRINGS.printerCard.tempStaleSensorReading(
          STRINGS.printerCard.bed,
          formatRelativeDateTime(bed.updatedAt, nowMs),
        )
      : STRINGS.printerCard.tempStaleSensorNoTime(STRINGS.printerCard.bed);
  } else if (nozzleStale && bedStale) {
    const oldestStaleTs = getOldestStaleTemperatureTimestamp(sensorStatus, nowMs);
    staleNoteText = oldestStaleTs
      ? STRINGS.printerCard.tempStaleReading(
          formatRelativeDateTime(oldestStaleTs, nowMs),
        )
      : STRINGS.printerCard.tempStaleTag;
  }

  const nozzleHot = nozzle.state === "current" && (nozzle.target ?? 0) > 0;
  const bedHot = bed.state === "current" && (bed.target ?? 0) > 0;
  const nozzlePct =
    nozzle.state === "unavailable" || nozzle.current === null
      ? 0
      : computeThermalBarPercent(
          nozzle.current,
          nozzle.target ?? 0,
          profile.maxNozzleTemp,
        );
  const bedPct =
    bed.state === "unavailable" || bed.current === null
      ? 0
      : computeThermalBarPercent(
          bed.current,
          bed.target ?? 0,
          profile.maxBedTemp,
        );

  const nozzleCellClass =
    nozzle.state === "stale"
      ? "temp-cell is-stale"
      : nozzle.state === "unavailable"
        ? "temp-cell is-unavailable"
        : "temp-cell";
  const bedCellClass =
    bed.state === "stale"
      ? "temp-cell is-stale"
      : bed.state === "unavailable"
        ? "temp-cell is-unavailable"
        : "temp-cell";

  return (
    <div
      className={`temp-strip${bothUnavailable ? " is-unavailable" : anyStale ? " is-stale" : ""}`}
      aria-label={STRINGS.printerCard.tempsAria(profile.name)}
    >
      <div className={nozzleCellClass}>
        <div className="temp-top">
          <span className={`temp-lbl${nozzleHot ? " hot" : ""}`}>
            <Icon name="nozzle" size="sm" />
            {STRINGS.printerCard.nozzle}
          </span>
          <span className="temp-val">
            {nozzle.state === "unavailable" || nozzle.current === null ? (
              <small>{STRINGS.printerCard.tempUnavailable}</small>
            ) : (
              <>
                {Math.round(nozzle.current)}°
                <small>
                  {nozzleStale
                    ? STRINGS.printerCard.tempStaleTag
                    : formatTemperatureSubLabel(
                        nozzle.current,
                        nozzle.target ?? 0,
                        false,
                      )}
                </small>
              </>
            )}
          </span>
        </div>
        <div className={`temp-bar${nozzleHot ? " hot" : ""}`} aria-hidden="true">
          <i style={{ width: `${nozzlePct}%` }} />
        </div>
      </div>

      <div className={bedCellClass}>
        <div className="temp-top">
          <span className={`temp-lbl${bedHot ? " hot" : ""}`}>
            <Icon name="bed" size="sm" />
            {STRINGS.printerCard.bed}
          </span>
          <span className="temp-val">
            {bed.state === "unavailable" || bed.current === null ? (
              <small>{STRINGS.printerCard.tempUnavailable}</small>
            ) : (
              <>
                {Math.round(bed.current)}°
                <small>
                  {bedStale
                    ? STRINGS.printerCard.tempStaleTag
                    : formatTemperatureSubLabel(
                        bed.current,
                        bed.target ?? 0,
                        true,
                      )}
                </small>
              </>
            )}
          </span>
        </div>
        <div className={`temp-bar${bedHot ? " hot" : ""}`} aria-hidden="true">
          <i style={{ width: `${bedPct}%` }} />
        </div>
      </div>

      {staleNoteText && <div className="temp-stale-note">{staleNoteText}</div>}
    </div>
  );
}
