import type { PrintJob } from "@lapin/shared";
import type { AuditEntry } from "../../api/types.js";
import { Icon } from "../../components/Icon.js";
import {
  formatDuration,
  formatRelativeDateTime,
} from "../../core/formatters.js";
import {
  formatAuditAction,
  formatErrorCodeString,
  STRINGS,
} from "../../strings/pt-br.js";

export interface PrinterActivityPanelsProps {
  recentJobs: PrintJob[];
  auditEntries: AuditEntry[];
  auditError: string | null;
  onRetryAudit: () => void;
}

export function PrinterActivityPanels({
  recentJobs,
  auditEntries,
  auditError,
  onRetryAudit,
}: PrinterActivityPanelsProps) {
  return (
    <div className="detail-lower">
      <div className="card detail-section">
        <h2>{STRINGS.printerDetail.recentJobsTitle}</h2>
        {recentJobs.length === 0 ? (
          <p className="muted detail-empty-msg">
            {STRINGS.printerDetail.recentJobsEmpty}
          </p>
        ) : (
          <ul className="audit-list">
            {recentJobs.map((job) => (
              <li key={job.id}>
                <div className="audit-main">
                  <b className="mono">{job.filename}</b>
                  <span className="muted">
                    {job.userDisplayName} · {STRINGS.labels.jobState[job.state]}
                    {job.metadata?.estimatedTimeSec
                      ? ` · ${formatDuration(job.metadata.estimatedTimeSec)}`
                      : ""}
                  </span>
                </div>
                <span className="audit-time">
                  {formatRelativeDateTime(job.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card detail-section">
        <h2>{STRINGS.printerDetail.auditTitle}</h2>
        {auditError ? (
          <div className="alert-box err" role="alert">
            <Icon name="alert" size="sm" />
            <span>{auditError}</span>
            <button type="button" className="btn sec sm" onClick={onRetryAudit}>
              <Icon name="refresh" size="sm" />
              {STRINGS.dashboard.retryBtn}
            </button>
          </div>
        ) : auditEntries.length === 0 ? (
          <p className="muted detail-empty-msg">
            {STRINGS.printerDetail.auditEmpty}
          </p>
        ) : (
          <ul className="audit-list">
            {auditEntries.map((entry) => (
              <li key={entry.id}>
                <div className="audit-main">
                  <b>{formatAuditAction(entry.action)}</b>
                  {entry.details && (
                    <span className="muted">
                      {formatAuditDetailsSummary(entry.details)}
                    </span>
                  )}
                </div>
                <span className="audit-time">
                  {formatRelativeDateTime(entry.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function formatAuditDetailsSummary(details: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof details["confirmedBy"] === "string") {
    parts.push(STRINGS.printerDetail.auditBy(details["confirmedBy"]));
  }
  if (details["mode"] === "remote_camera") {
    parts.push(STRINGS.printerDetail.auditModeCamera);
  } else if (details["mode"] === "local") {
    parts.push(STRINGS.printerDetail.auditModeLocal);
  }
  if (typeof details["filename"] === "string") {
    parts.push(details["filename"]);
  }
  if (typeof details["errorCode"] === "string") {
    parts.push(formatErrorCodeString(details["errorCode"]));
  }
  return parts.join(" · ");
}
