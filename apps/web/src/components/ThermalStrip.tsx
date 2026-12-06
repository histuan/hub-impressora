import type { PrinterProfile, PrinterStatus } from "@lapin/shared";
import {
  computeThermalBarPercent,
  formatTemperatureSubLabel,
} from "../core/printer-view-model.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface ThermalStripProps {
  profile: Pick<PrinterProfile, "name" | "maxNozzleTemp" | "maxBedTemp">;
  temperatures: PrinterStatus["temperatures"];
}

export function ThermalStrip({ profile, temperatures }: ThermalStripProps) {
  const nozzleHot = temperatures.nozzleTarget > 0;
  const bedHot = temperatures.bedTarget > 0;
  const nozzlePct = computeThermalBarPercent(
    temperatures.nozzleCurrent,
    temperatures.nozzleTarget,
    profile.maxNozzleTemp,
  );
  const bedPct = computeThermalBarPercent(
    temperatures.bedCurrent,
    temperatures.bedTarget,
    profile.maxBedTemp,
  );

  return (
    <div
      className="temp-strip"
      aria-label={STRINGS.printerCard.tempsAria(profile.name)}
    >
      <div className="temp-cell">
        <div className="temp-top">
          <span className={`temp-lbl${nozzleHot ? " hot" : ""}`}>
            <Icon name="nozzle" size="sm" />
            {STRINGS.printerCard.nozzle}
          </span>
          <span className="temp-val">
            {Math.round(temperatures.nozzleCurrent)}°
            <small>
              {formatTemperatureSubLabel(
                temperatures.nozzleCurrent,
                temperatures.nozzleTarget,
                false,
              )}
            </small>
          </span>
        </div>
        <div className={`temp-bar${nozzleHot ? " hot" : ""}`} aria-hidden="true">
          <i style={{ width: `${nozzlePct}%` }} />
        </div>
      </div>

      <div className="temp-cell">
        <div className="temp-top">
          <span className={`temp-lbl${bedHot ? " hot" : ""}`}>
            <Icon name="bed" size="sm" />
            {STRINGS.printerCard.bed}
          </span>
          <span className="temp-val">
            {Math.round(temperatures.bedCurrent)}°
            <small>
              {formatTemperatureSubLabel(
                temperatures.bedCurrent,
                temperatures.bedTarget,
                true,
              )}
            </small>
          </span>
        </div>
        <div className={`temp-bar${bedHot ? " hot" : ""}`} aria-hidden="true">
          <i style={{ width: `${bedPct}%` }} />
        </div>
      </div>
    </div>
  );
}
