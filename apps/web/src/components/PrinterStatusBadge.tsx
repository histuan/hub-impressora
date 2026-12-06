import type { PrinterProfile, PrinterStatus } from "@lapin/shared";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface PrinterStatusBadgeProps {
  profile: Pick<PrinterProfile, "maintenanceMode" | "bedState">;
  status: Pick<PrinterStatus, "state">;
}

/**
 * Single authoritative status badge for a printer across dashboard cards,
 * detail headers, and admin tables.
 */
export function PrinterStatusBadge({
  profile,
  status,
}: PrinterStatusBadgeProps) {
  if (status.state === "offline") {
    return (
      <span className="badge b-err">
        <Icon name="alert" size="sm" />
        {STRINGS.labels.operationalState.offline}
      </span>
    );
  }
  if (status.state === "error") {
    return (
      <span className="badge b-err">
        <Icon name="alert" size="sm" />
        {STRINGS.labels.operationalState.error}
      </span>
    );
  }
  if (status.state === "printing" || status.state === "heating") {
    return (
      <span className="badge b-run">
        <span className="mark pulse" />
        {STRINGS.labels.operationalState[status.state]}
      </span>
    );
  }
  if (status.state === "paused") {
    return (
      <span className="badge b-idle">
        <span className="mark muted-dot" />
        {STRINGS.labels.operationalState.paused}
      </span>
    );
  }
  if (profile.maintenanceMode) {
    return (
      <span className="badge b-warn">
        <Icon name="wrench" size="sm" />
        {STRINGS.printerCard.maintenanceBadge}
      </span>
    );
  }
  if (profile.bedState === "clear_confirmed") {
    return (
      <span className="badge b-ok">
        <Icon name="check" size="sm" />
        {STRINGS.labels.bedState.clear_confirmed}
      </span>
    );
  }
  return (
    <span className="badge b-warn">
      <Icon name="lock" size="sm" />
      {STRINGS.labels.bedState[profile.bedState]}
    </span>
  );
}
