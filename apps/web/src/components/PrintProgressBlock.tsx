import type { PrinterStatus } from "@lapin/shared";
import { useThermalClock } from "../hooks/useThermalClock.js";
import { formatEtaSummary } from "../core/printer-view-model.js";
import { STRINGS } from "../strings/pt-br.js";

export interface PrintProgressBlockProps {
  printerName: string;
  status: PrinterStatus;
  showFilename?: boolean;
}

export function PrintProgressBlock({
  printerName,
  status,
  showFilename = false,
}: PrintProgressBlockProps) {
  const pct = Math.round(status.progress * 100);
  const now = useThermalClock(
    status.state === "paused" || status.state === "heating" ? status : undefined,
  );
  const eta = formatEtaSummary(status, now);
  const isPaused = status.state === "paused";

  return (
    <div className="prog-wrap">
      {showFilename && (
        <div className="job-file" title={status.currentFilename ?? undefined}>
          {status.currentFilename ?? STRINGS.printerCard.noActiveJob}
        </div>
      )}
      <div className="prog-head">
        <div className="prog-pct">
          {pct}
          <small>%</small>
        </div>
        <div className="prog-eta">
          <b>{eta.main}</b>
          <span>{eta.sub}</span>
        </div>
      </div>
      <progress
        className="lab-progress"
        value={pct}
        max={100}
        data-paused={isPaused ? "true" : undefined}
        aria-label={STRINGS.printerCard.progressAria(printerName, pct)}
      />
    </div>
  );
}
