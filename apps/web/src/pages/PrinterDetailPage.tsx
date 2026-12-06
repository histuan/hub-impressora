import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hubApi } from "../api/client.js";
import { HubApiError, type AuditEntry } from "../api/types.js";
import { BedConfirmModal } from "../components/BedConfirmModal.js";
import { CameraView } from "../components/CameraView.js";
import { Icon } from "../components/Icon.js";
import { useHub } from "../context/HubContext.js";
import {
  formatDuration,
  formatRelativeDateTime,
} from "../core/formatters.js";
import {
  computeThermalBarPercent,
  deriveCardVisualState,
  formatEtaSummary,
  formatPrinterEndpoint,
  formatTemperatureSubLabel,
  isPrinterBusy,
} from "../core/printer-view-model.js";
import { Link } from "../lib/router.js";
import { formatAuditAction, STRINGS } from "../strings/pt-br.js";

export function PrinterDetailPage({ printerId }: { printerId: string }) {
  const {
    printers,
    jobs,
    initialDataLoaded,
    dataError,
    refreshAll,
    pausePrinter,
    resumePrinter,
    cancelPrinter,
    showToast,
  } = useHub();

  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [bedModalOpen, setBedModalOpen] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [cancelArmed, setCancelArmed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const armTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const actionPendingRef = useRef(false);
  const auditAbortRef = useRef<AbortController | null>(null);

  const printerIndex = printers.findIndex((p) => p.profile.id === printerId);
  const printer = printerIndex >= 0 ? printers[printerIndex] : undefined;
  const bayIndex = String(Math.max(1, printerIndex + 1)).padStart(2, "0");
  const printerBusy = printer ? isPrinterBusy(printer.status) : false;

  const printerJobs = useMemo(
    () => jobs.filter((j) => j.printerId === printerId).slice(0, 12),
    [jobs, printerId],
  );

  const loadAudit = useCallback(async () => {
    auditAbortRef.current?.abort();
    const controller = new AbortController();
    auditAbortRef.current = controller;
    try {
      const entries = await hubApi.getPrinterAudit(
        printerId,
        30,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setAuditEntries(entries);
        setAuditError(null);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError && err.statusCode === 401) {
        return;
      }
      setAuditError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
    }
  }, [printerId]);

  useEffect(() => {
    setAuditEntries([]);
    setAuditError(null);
    setCancelArmed(false);
    setBedModalOpen(false);
    setCopied(false);
    if (armTimerRef.current !== null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [printerId]);

  useEffect(() => {
    if (!printerBusy && cancelArmed) {
      setCancelArmed(false);
      if (armTimerRef.current !== null) {
        window.clearTimeout(armTimerRef.current);
        armTimerRef.current = null;
      }
    }
  }, [printerBusy, cancelArmed]);

  useEffect(() => {
    void loadAudit();
    return () => {
      auditAbortRef.current?.abort();
    };
  }, [loadAudit, printer?.profile.bedState, printer?.status.state]);

  useEffect(() => {
    return () => {
      if (armTimerRef.current !== null) window.clearTimeout(armTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      auditAbortRef.current?.abort();
    };
  }, []);

  if (!printer) {
    if (!initialDataLoaded && dataError) {
      return (
        <div className="panel-inner">
          <Link className="back-link" to={{ name: "dashboard" }}>
            <Icon name="arrow-left" size="sm" />
            {STRINGS.printerDetail.backToDashboard}
          </Link>
          <div className="empty-state" role="alert">
            <h2>{STRINGS.dashboard.loadErrorTitle}</h2>
            <p>
              {STRINGS.dashboard.loadErrorDesc} ({dataError})
            </p>
            <button
              type="button"
              className="btn pri sm"
              onClick={() => void refreshAll().catch(() => undefined)}
            >
              <Icon name="refresh" size="sm" />
              {STRINGS.dashboard.retryBtn}
            </button>
          </div>
        </div>
      );
    }
    if (!initialDataLoaded) {
      return (
        <div className="panel-inner">
          <div className="empty-state" role="status">
            <p>{STRINGS.printerDetail.loadingPrinter}</p>
          </div>
        </div>
      );
    }
    return (
      <div className="panel-inner">
        <Link className="back-link" to={{ name: "dashboard" }}>
          <Icon name="arrow-left" size="sm" />
          {STRINGS.printerDetail.backToDashboard}
        </Link>
        <div className="empty-state">
          <h2>{STRINGS.printerDetail.notFoundTitle}</h2>
          <p>{STRINGS.printerDetail.notFoundDesc}</p>
          <Link className="btn pri sm" to={{ name: "dashboard" }}>
            {STRINGS.printerDetail.backToDashboard}
          </Link>
        </div>
      </div>
    );
  }

  const { profile, status } = printer;
  const visualState = deriveCardVisualState(profile, status);
  const busy = isPrinterBusy(status);
  const isActive = status.state === "printing" || status.state === "heating";
  const isPaused = status.state === "paused";
  const pct = Math.round(status.progress * 100);
  const eta = formatEtaSummary(status);
  const endpoint = formatPrinterEndpoint(profile);

  const nozzleHot = status.temperatures.nozzleTarget > 0;
  const bedHot = status.temperatures.bedTarget > 0;
  const nozzlePct = computeThermalBarPercent(
    status.temperatures.nozzleCurrent,
    status.temperatures.nozzleTarget,
    profile.maxNozzleTemp,
  );
  const bedPct = computeThermalBarPercent(
    status.temperatures.bedCurrent,
    status.temperatures.bedTarget,
    profile.maxBedTemp,
  );

  const handlePauseResume = async () => {
    if (actionPendingRef.current) return;
    actionPendingRef.current = true;
    setActionPending(true);
    try {
      if (isPaused) {
        await resumePrinter(profile.id);
      } else {
        await pausePrinter(profile.id);
      }
      await loadAudit();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.ADAPTER_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setActionPending(false);
    }
  };

  const handleCancelClick = async () => {
    if (actionPendingRef.current) return;
    if (!cancelArmed) {
      setCancelArmed(true);
      if (armTimerRef.current !== null) window.clearTimeout(armTimerRef.current);
      armTimerRef.current = window.setTimeout(() => {
        setCancelArmed(false);
        armTimerRef.current = null;
      }, 3600);
      return;
    }
    if (armTimerRef.current !== null) {
      window.clearTimeout(armTimerRef.current);
      armTimerRef.current = null;
    }
    setCancelArmed(false);
    actionPendingRef.current = true;
    setActionPending(true);
    try {
      await cancelPrinter(profile.id);
      await loadAudit();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.ADAPTER_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setActionPending(false);
    }
  };

  const handleCopyEndpoint = async () => {
    if (!navigator.clipboard?.writeText) {
      showToast(STRINGS.printerCard.copyFailed, "err");
      return;
    }
    try {
      await navigator.clipboard.writeText(endpoint.copyValue);
      setCopied(true);
      showToast(STRINGS.printerCard.copySuccess);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      showToast(STRINGS.printerCard.copyFailed, "err");
    }
  };

  return (
    <div className="panel-inner">
      <Link className="back-link" to={{ name: "dashboard" }}>
        <Icon name="arrow-left" size="sm" />
        {STRINGS.printerDetail.backToDashboard}
      </Link>

      <div className="ph">
        <div className="ph-row">
          <div>
            <h1>
              {bayIndex} · {profile.name}
            </h1>
            <p>
              {profile.model} · {STRINGS.labels.adapterType[profile.adapterType]} ·{" "}
              {profile.bedX} × {profile.bedY} × {profile.bedZ} mm
            </p>
          </div>
          {!busy &&
            !profile.maintenanceMode &&
            status.state === "idle" &&
            profile.bedState === "clear_confirmed" && (
              <Link
                className="btn pri"
                to={{ name: "upload", preselectPrinterId: profile.id }}
              >
                <Icon name="upload" />
                {STRINGS.printerDetail.openUpload}
              </Link>
            )}
        </div>
      </div>

      <div className="detail-grid">
        <div className="card detail-cam-card">
          <CameraView
            printer={printer}
            autoRefreshMs={isActive ? 2500 : 8000}
            showRefreshButton
            onRefreshed={() => showToast(STRINGS.camera.refreshedToast)}
          />
          <div className="detail-section">
            <div className="temp-strip">
              <div className="temp-cell">
                <div className="temp-top">
                  <span className={`temp-lbl${nozzleHot ? " hot" : ""}`}>
                    <Icon name="nozzle" size="sm" />
                    {STRINGS.printerCard.nozzle}
                  </span>
                  <span className="temp-val">
                    {Math.round(status.temperatures.nozzleCurrent)}°
                    <small>
                      {formatTemperatureSubLabel(
                        status.temperatures.nozzleCurrent,
                        status.temperatures.nozzleTarget,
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
                    {Math.round(status.temperatures.bedCurrent)}°
                    <small>
                      {formatTemperatureSubLabel(
                        status.temperatures.bedCurrent,
                        status.temperatures.bedTarget,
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
          </div>
        </div>

        <div className="card printer-card" data-state={visualState}>
          <div className="detail-section">
            <h2>{STRINGS.printerDetail.controlsTitle}</h2>

            {busy ? (
              <div className="prog-wrap">
                <div className="job-file" title={status.currentFilename ?? undefined}>
                  {status.currentFilename ?? STRINGS.printerCard.noActiveJob}
                </div>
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
                  aria-label={`Progresso de ${profile.name}: ${pct}%`}
                />
              </div>
            ) : status.state === "offline" ? (
              <div className="state-callout err">
                <h3>
                  <Icon name="alert" />
                  {STRINGS.printerCard.callouts.offlineTitle}
                </h3>
                <p>
                  {status.message ?? STRINGS.printerCard.callouts.offlineDesc}
                </p>
              </div>
            ) : status.state === "error" ? (
              <div className="state-callout err">
                <h3>
                  <Icon name="alert" />
                  {STRINGS.printerCard.callouts.errorTitle}
                </h3>
                <p>
                  {status.message ?? STRINGS.printerCard.callouts.errorDesc}
                </p>
              </div>
            ) : profile.maintenanceMode ? (
              <div className="state-callout warn">
                <h3>
                  <Icon name="wrench" />
                  {STRINGS.printerCard.callouts.maintenanceTitle}
                </h3>
                <p>{STRINGS.printerCard.callouts.maintenanceDesc}</p>
              </div>
            ) : profile.bedState === "clear_confirmed" && status.state === "idle" ? (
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
            ) : (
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
            )}

            <div className="acts">
              {busy ? (
                <>
                  <button
                    type="button"
                    className="btn sec"
                    disabled={actionPending}
                    onClick={() => void handlePauseResume()}
                  >
                    <Icon name={isPaused ? "play" : "pause"} />
                    <span>
                      {isPaused
                        ? STRINGS.printerCard.resume
                        : STRINGS.printerCard.pause}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`btn dan${cancelArmed ? " arm" : ""}`}
                    disabled={actionPending}
                    onClick={() => void handleCancelClick()}
                  >
                    <Icon name="stop" />
                    <span>
                      {cancelArmed
                        ? STRINGS.printerCard.cancelConfirm
                        : STRINGS.printerCard.cancel}
                    </span>
                  </button>
                </>
              ) : (
                <>
                  {status.state === "idle" && !profile.maintenanceMode && (
                    <button
                      type="button"
                      className={`btn ${profile.bedState === "clear_confirmed" ? "sec" : "acc"}`}
                      onClick={() => setBedModalOpen(true)}
                    >
                      <Icon name="camera" />
                      {STRINGS.printerCard.confirmBed}
                    </button>
                  )}
                  {profile.bedState === "clear_confirmed" &&
                    status.state === "idle" &&
                    !profile.maintenanceMode && (
                      <Link
                        className="btn pri"
                        to={{ name: "upload", preselectPrinterId: profile.id }}
                      >
                        <Icon name="upload" />
                        {STRINGS.printerCard.sendGcode}
                      </Link>
                    )}
                </>
              )}
            </div>
          </div>

          <div className="detail-section">
            <h2>{STRINGS.printerDetail.specsTitle}</h2>
            <dl className="tech-grid" style={{ padding: 0 }}>
              <div>
                <dt>{STRINGS.printerDetail.modelLabel}</dt>
                <dd>{profile.model}</dd>
              </div>
              <div>
                <dt>{STRINGS.printerDetail.dimensionsLabel}</dt>
                <dd>
                  {profile.bedX} × {profile.bedY} × {profile.bedZ} mm
                </dd>
              </div>
              <div>
                <dt>{STRINGS.printerCard.thermalLimits}</dt>
                <dd>
                  {STRINGS.printerCard.thermalLimitsValue(
                    profile.maxNozzleTemp,
                    profile.maxBedTemp,
                  )}
                </dd>
              </div>
              <div>
                <dt>{STRINGS.printerDetail.maintenanceLabel}</dt>
                <dd>
                  {profile.maintenanceMode
                    ? STRINGS.printerDetail.maintenanceOn
                    : STRINGS.printerDetail.maintenanceOff}
                </dd>
              </div>
              <div>
                <dt>{endpoint.label}</dt>
                <dd>
                  <span className="tech-path" title={endpoint.copyValue}>
                    {endpoint.displayValue}
                  </span>
                  <button
                    type="button"
                    className={`copy-btn${copied ? " copied" : ""}`}
                    onClick={() => void handleCopyEndpoint()}
                    aria-label={STRINGS.printerCard.copyAria}
                  >
                    <Icon name={copied ? "check" : "copy"} size="sm" />
                  </button>
                </dd>
              </div>
              <div>
                <dt>{STRINGS.printerDetail.cameraUrlLabel}</dt>
                <dd>
                  <span className="tech-path">
                    {profile.cameraUrl ?? STRINGS.printerDetail.cameraDefault}
                  </span>
                </dd>
              </div>
            </dl>
          </div>
        </div>
      </div>

      <div className="detail-lower">
        <div className="card detail-section">
          <h2>{STRINGS.printerDetail.recentJobsTitle}</h2>
          {printerJobs.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: "0.84375rem" }}>
              {STRINGS.printerDetail.recentJobsEmpty}
            </p>
          ) : (
            <ul className="audit-list">
              {printerJobs.map((job) => (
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
              <button
                type="button"
                className="btn sec sm"
                onClick={() => void loadAudit()}
              >
                <Icon name="refresh" size="sm" />
                {STRINGS.dashboard.retryBtn}
              </button>
            </div>
          ) : auditEntries.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: "0.84375rem" }}>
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

      <BedConfirmModal
        printer={bedModalOpen ? printer : null}
        bayIndex={bayIndex}
        lastJob={printerJobs[0]}
        onClose={() => setBedModalOpen(false)}
        onConfirmed={() => void loadAudit()}
      />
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
    parts.push(details["errorCode"]);
  }
  return parts.join(" · ");
}
