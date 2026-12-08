import { useEffect, useRef, useState } from "react";
import type { PrinterWithStatus } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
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
  const spinTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
    };
  }, []);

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
                <span>
                  {STRINGS.printerCard.nozzle}{" "}
                  {Math.round(printer.status.temperatures.nozzleCurrent)}° /{" "}
                  {Math.round(printer.status.temperatures.nozzleTarget)} °C
                </span>
                <span>
                  {STRINGS.printerCard.bed}{" "}
                  {Math.round(printer.status.temperatures.bedCurrent)}° /{" "}
                  {Math.round(printer.status.temperatures.bedTarget)} °C
                </span>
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
