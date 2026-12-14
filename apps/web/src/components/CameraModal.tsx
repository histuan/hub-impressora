import { useEffect, useRef, useState } from "react";
import type { PrinterWithStatus } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { formatRelativeDateTime } from "../core/formatters.js";
import {
  classifyThermalSensor,
  computeNextThermalStaleDelayMs,
  TEMPERATURE_STALE_MS,
  type ClassifiedThermalSensor,
} from "../core/printer-view-model.js";
import { STRINGS } from "../strings/pt-br.js";
import { CameraView } from "./CameraView.js";
import { Icon } from "./Icon.js";
import { ModalDialog } from "./ModalDialog.js";

export interface CameraModalProps {
  printer: PrinterWithStatus | null;
  bayIndex: string;
  onClose: () => void;
}

export function CameraModal({ printer, bayIndex, onClose }: CameraModalProps) {
  const { showToast } = useHub();
  const [tick, setTick] = useState(0);
  const [spinning, setSpinning] = useState(false);
  const [clockMs, setClockMs] = useState<number>(() => Date.now());
  const spinTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
    };
  }, []);

  // Periodic 30s clock tick while open to keep relative stale timestamps fresh
  useEffect(() => {
    if (!printer) {
      return;
    }
    setClockMs(Date.now());
    const interval = window.setInterval(() => {
      setClockMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [printer?.profile.id]);

  // Precision single-shot timer for exact current -> stale sensor boundary transitions
  const status = printer?.status ?? null;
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

  const handleRefresh = () => {
    setTick((t) => t + 1);
    setSpinning(true);
    if (spinTimerRef.current !== null) {
      window.clearTimeout(spinTimerRef.current);
    }
    spinTimerRef.current = window.setTimeout(() => {
      spinTimerRef.current = null;
      setSpinning(false);
    }, 350);
  };

  const renderSensor = (
    label: string,
    reading: ClassifiedThermalSensor,
    nowMs: number,
  ) => {
    if (reading.state === "unavailable" || reading.current === null) {
      return (
        <span className="cam-temp-item is-unavailable">
          <span>{label}</span>
          <span className="cam-temp-note">
            {STRINGS.printerCard.tempUnavailable}
          </span>
        </span>
      );
    }
    const valueText = `${Math.round(reading.current)}° / ${Math.round(reading.target ?? 0)} °C`;
    if (reading.state === "stale") {
      const staleNote = reading.updatedAt
        ? STRINGS.printerCard.tempStaleWithTime(
            formatRelativeDateTime(reading.updatedAt, nowMs),
          )
        : STRINGS.printerCard.tempStaleTag;
      return (
        <span className="cam-temp-item is-stale">
          <span>
            {label} {valueText}
          </span>
          <span className="cam-temp-note">{staleNote}</span>
        </span>
      );
    }
    return (
      <span className="cam-temp-item">
        {label} {valueText}
      </span>
    );
  };

  return (
    <ModalDialog
      open={printer !== null}
      onClose={onClose}
      labelledBy="cam-modal-title"
      className="cam-dlg"
    >
      {printer && (
        <>
          <div className="dlg-h">
            <div>
              <h2 id="cam-modal-title">{printer.profile.name}</h2>
              <p className="dlg-sub">
                {STRINGS.camera.modalSub(
                  bayIndex,
                  STRINGS.labels.adapterType[printer.profile.adapterType],
                )}
              </p>
            </div>
            <button
              type="button"
              className="x"
              onClick={onClose}
              aria-label={STRINGS.camera.closeAria}
            >
              <Icon name="x" />
            </button>
          </div>

          <div className="dlg-b">
            <CameraView
              key={printer.profile.id}
              printer={printer}
              autoRefreshMs={2500}
              externalTick={tick}
              onRefreshed={() => showToast(STRINGS.camera.refreshedToast)}
            />
            <div className="cam-modal-meta">
              <div className="cam-modal-temps">
                {(() => {
                  const nowMs = Math.max(clockMs, Date.now());
                  const nozzle = classifyThermalSensor(
                    printer.status,
                    "nozzle",
                    nowMs,
                  );
                  const bed = classifyThermalSensor(
                    printer.status,
                    "bed",
                    nowMs,
                  );
                  return (
                    <>
                      {renderSensor(STRINGS.printerCard.nozzle, nozzle, nowMs)}
                      {renderSensor(STRINGS.printerCard.bed, bed, nowMs)}
                    </>
                  );
                })()}
                {(printer.status.state === "printing" ||
                  printer.status.state === "paused") && (
                  <span>
                    {Math.round(printer.status.progress * 100)}%
                    {printer.status.state === "paused"
                      ? STRINGS.camera.pausedSuffix
                      : ""}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="btn sec sm"
                onClick={handleRefresh}
              >
                <Icon
                  name="refresh"
                  size="sm"
                  className={spinning ? "spin-once" : ""}
                />
                {STRINGS.camera.refreshFrame}
              </button>
            </div>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
