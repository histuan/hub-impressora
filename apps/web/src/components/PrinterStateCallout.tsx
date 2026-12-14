import type { PrinterProfile, PrinterStatus } from "@lapin/shared";
import { resolvePrinterCallout } from "../core/printer-view-model.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface PrinterStateCalloutProps {
  profile: Pick<
    PrinterProfile,
    | "maintenanceMode"
    | "bedState"
    | "bedConfirmedBy"
    | "bedConfirmedAt"
    | "bedConfirmExpiresAt"
  >;
  status: Pick<PrinterStatus, "state" | "message">;
  hasCamera: boolean;
  nowMs?: number | undefined;
}

/**
 * Operational / bed-lock safety banner displayed whenever a printer is not
 * actively executing a print job.
 */
export function PrinterStateCallout({
  profile,
  status,
  hasCamera,
  nowMs = Date.now(),
}: PrinterStateCalloutProps) {
  const callout = resolvePrinterCallout(profile, status, hasCamera, nowMs);

  return (
    <div className={`state-callout ${callout.tone}`}>
      <h3>
        <Icon name={callout.icon} />
        {callout.title}
      </h3>
      <p>{callout.description}</p>
      {callout.technicalDetails && (
        <details className="callout-tech">
          <summary>{STRINGS.printerCard.callouts.technicalDetailsLabel}</summary>
          <p className="mono">{callout.technicalDetails}</p>
        </details>
      )}
    </div>
  );
}
