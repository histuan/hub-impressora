import type { PrinterProfile, PrinterStatus } from "@lapin/shared";
import { formatRelativeDateTime } from "../core/formatters.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface PrinterStateCalloutProps {
  profile: Pick<
    PrinterProfile,
    "maintenanceMode" | "bedState" | "bedConfirmedBy" | "bedConfirmedAt"
  >;
  status: Pick<PrinterStatus, "state" | "message">;
}

/**
 * Operational / bed-lock safety banner displayed whenever a printer is not
 * actively executing a print job.
 */
export function PrinterStateCallout({
  profile,
  status,
}: PrinterStateCalloutProps) {
  if (status.state === "offline") {
    return (
      <div className="state-callout err">
        <h3>
          <Icon name="alert" />
          {STRINGS.printerCard.callouts.offlineTitle}
        </h3>
        <p>{status.message ?? STRINGS.printerCard.callouts.offlineDesc}</p>
      </div>
    );
  }
  if (status.state === "error") {
    return (
      <div className="state-callout err">
        <h3>
          <Icon name="alert" />
          {STRINGS.printerCard.callouts.errorTitle}
        </h3>
        <p>{status.message ?? STRINGS.printerCard.callouts.errorDesc}</p>
      </div>
    );
  }
  if (profile.maintenanceMode) {
    return (
      <div className="state-callout warn">
        <h3>
          <Icon name="wrench" />
          {STRINGS.printerCard.callouts.maintenanceTitle}
        </h3>
        <p>{STRINGS.printerCard.callouts.maintenanceDesc}</p>
      </div>
    );
  }
  if (profile.bedState === "clear_confirmed") {
    return (
      <div className="state-callout ok">
        <h3>
          <Icon name="check" />
          {STRINGS.printerCard.callouts.readyTitle}
        </h3>
        <p>
          {profile.bedConfirmedBy && profile.bedConfirmedAt
            ? STRINGS.printerCard.bedReleasedBy(
                profile.bedConfirmedBy,
                formatRelativeDateTime(profile.bedConfirmedAt),
              )
            : STRINGS.printerCard.callouts.readyDescFallback}
        </p>
      </div>
    );
  }
  return (
    <div className="state-callout warn">
      <h3>
        <Icon name="lock" />
        {profile.bedState === "occupied"
          ? STRINGS.printerCard.callouts.occupiedTitle
          : STRINGS.printerCard.callouts.unknownTitle}
      </h3>
      <p>
        {profile.bedState === "occupied"
          ? STRINGS.printerCard.callouts.occupiedDesc
          : STRINGS.printerCard.callouts.unknownDesc}
      </p>
    </div>
  );
}
