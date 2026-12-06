import { useEffect, useRef, useState } from "react";
import type { PrintJob } from "@lapam/shared";
import { hubApi } from "../api/client.js";
import { HubApiError, type PrinterWithStatus } from "../api/types.js";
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
import { STRINGS } from "../strings/pt-br.js";
import { CameraView } from "./CameraView.js";
import { Icon } from "./Icon.js";

export interface PrinterCardProps {
  printer: PrinterWithStatus;
  bayIndex: string;
  latestJob?: PrintJob | undefined;
  onConfirmBed: (printer: PrinterWithStatus, bayIndex: string) => void;
  onExpandCamera: (printer: PrinterWithStatus, bayIndex: string) => void;
}

export function PrinterCard({
  printer,
  bayIndex,
  latestJob,
  onConfirmBed,
  onExpandCamera,
}: PrinterCardProps) {
  const { pausePrinter, resumePrinter, cancelPrinter, showToast } = useHub();
  const { profile, status } = printer;
  const visualState = deriveCardVisualState(profile, status);
  const busy = isPrinterBusy(status);
  const isActive = status.state === "printing" || status.state === "heating";
  const isPaused = status.state === "paused";
  const pct = Math.round(status.progress * 100);

  const [actionPending, setActionPending] = useState(false);
  const [cancelArmed, setCancelArmed] = useState(false);
  const [copied, setCopied] = useState(false);
  const armTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const actionPendingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (armTimerRef.current !== null) {
        window.clearTimeout(armTimerRef.current);
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!busy && cancelArmed) {
      setCancelArmed(false);
    }
  }, [busy, cancelArmed]);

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

  const endpoint = formatPrinterEndpoint(profile);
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

  const renderBadge = () => {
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
    if (isActive) {
      return (
        <span className="badge b-run">
          <span className="mark pulse" />
          {STRINGS.labels.operationalState[status.state]}
        </span>
      );
    }
    if (isPaused) {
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
  };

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

  const eta = formatEtaSummary(status);
  const activeFilename = busy ? status.currentFilename : null;
  const activeJob =
    busy &&
    latestJob &&
    (latestJob.state === "starting" ||
      latestJob.state === "printing" ||
      latestJob.state === "paused")
      ? latestJob
      : undefined;
  const thumbJob = busy
    ? activeJob
    : profile.bedState === "occupied"
      ? latestJob
      : undefined;
  const displayThumbSrc = thumbJob?.hasThumbnail
    ? hubApi.jobThumbnailUrl(thumbJob.id)
    : thumbJob?.metadata?.thumbnail?.dataBase64
      ? `data:image/png;base64,${thumbJob.metadata.thumbnail.dataBase64}`
      : undefined;
  const jobMetaText = busy
    ? [
        activeJob?.userDisplayName,
        activeJob?.metadata?.filamentType
          ? `${activeJob.metadata.filamentType}${activeJob.metadata.filamentGrams ? ` ${Math.round(activeJob.metadata.filamentGrams)} g` : ""}`
          : null,
        activeJob?.startedAt
          ? STRINGS.printerCard.startedAtPrefix(
              formatRelativeDateTime(activeJob.startedAt),
            )
          : null,
      ]
        .filter(Boolean)
        .join(" · ") || STRINGS.labels.operationalState[status.state]
    : latestJob
      ? `${STRINGS.printerCard.lastJobPrefix} ${latestJob.filename} · ${latestJob.userDisplayName} (${formatRelativeDateTime(latestJob.finishedAt ?? latestJob.createdAt)})`
      : profile.model;

  return (
    <article
      className="card printer-card"
      data-state={visualState}
      aria-label={profile.name}
    >
      <div className="pc-head">
        <span className="bay-id" title={STRINGS.printerCard.bayTitle(bayIndex)}>
          {bayIndex}
        </span>
        <h2>
          <Link
            className="pc-title-link"
            to={{ name: "printer-detail", printerId: profile.id }}
          >
            {profile.name}
          </Link>
        </h2>
        {renderBadge()}
        <div className="pc-sub">
          {STRINGS.labels.adapterType[profile.adapterType]} · {profile.bedX} ×{" "}
          {profile.bedY} × {profile.bedZ} mm
        </div>
      </div>

      <CameraView
        printer={printer}
        autoRefreshMs={isActive ? 2500 : 0}
        showRefreshButton={!isActive}
        onExpand={() => onExpandCamera(printer, bayIndex)}
        onRefreshed={() => showToast(STRINGS.camera.refreshedToast)}
      />

      <div className="pc-body">
        <div className="job-row">
          <div className="job-thumb">
            {displayThumbSrc ? (
              <img src={displayThumbSrc} alt="" aria-hidden="true" />
            ) : (
              <Icon
                name={
                  visualState === "ready"
                    ? "check"
                    : visualState === "attention"
                      ? "lock"
                      : "printer"
                }
                size="sm"
              />
            )}
          </div>
          <div className="job-info">
            <span
              className={`job-file${activeFilename ? "" : " sans-txt"}`}
              title={activeFilename ?? STRINGS.printerCard.noActiveJob}
            >
              {activeFilename ?? STRINGS.printerCard.noActiveJob}
            </span>
            <div className="job-meta trunc" title={jobMetaText}>
              {jobMetaText}
            </div>
          </div>
        </div>

        <div className="state-slot">
          {busy ? (
            <div className="prog-wrap">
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
                aria-label={`Progresso da impressão em ${profile.name}: ${pct}%`}
              />
            </div>
          ) : status.state === "offline" ? (
            <div className="state-callout err">
              <h3>
                <Icon name="alert" />
                {STRINGS.printerCard.callouts.offlineTitle}
              </h3>
              <p>{status.message ?? STRINGS.printerCard.callouts.offlineDesc}</p>
            </div>
          ) : status.state === "error" ? (
            <div className="state-callout err">
              <h3>
                <Icon name="alert" />
                {STRINGS.printerCard.callouts.errorTitle}
              </h3>
              <p>{status.message ?? STRINGS.printerCard.callouts.errorDesc}</p>
            </div>
          ) : profile.maintenanceMode ? (
            <div className="state-callout warn">
              <h3>
                <Icon name="wrench" />
                {STRINGS.printerCard.callouts.maintenanceTitle}
              </h3>
              <p>{STRINGS.printerCard.callouts.maintenanceDesc}</p>
            </div>
          ) : profile.bedState === "clear_confirmed" ? (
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
        </div>

        <div
          className="temp-strip"
          aria-label={`Temperaturas de ${profile.name}`}
        >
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
          ) : profile.maintenanceMode ||
            status.state === "offline" ||
            status.state === "error" ? (
            <Link
              className="btn sec"
              to={{ name: "printer-detail", printerId: profile.id }}
            >
              <Icon name="info" />
              {STRINGS.printerCard.details}
            </Link>
          ) : profile.bedState === "clear_confirmed" && status.state === "idle" ? (
            <>
              <Link
                className="btn pri"
                to={{ name: "upload", preselectPrinterId: profile.id }}
              >
                <Icon name="upload" />
                {STRINGS.printerCard.sendGcode}
              </Link>
              <Link
                className="btn sec"
                to={{ name: "printer-detail", printerId: profile.id }}
              >
                {STRINGS.printerCard.details}
              </Link>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn acc"
                onClick={() => onConfirmBed(printer, bayIndex)}
              >
                <Icon name="camera" />
                {STRINGS.printerCard.confirmBed}
              </button>
              <Link
                className="btn sec"
                to={{ name: "printer-detail", printerId: profile.id }}
              >
                {STRINGS.printerCard.details}
              </Link>
            </>
          )}
        </div>
      </div>

      <details className="tech-details">
        <summary>
          <span className="summary-left">{STRINGS.printerCard.techSummary}</span>
        </summary>
        <dl className="tech-grid">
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
            <dt>{STRINGS.printerCard.thermalLimits}</dt>
            <dd>
              {STRINGS.printerCard.thermalLimitsValue(
                profile.maxNozzleTemp,
                profile.maxBedTemp,
              )}
            </dd>
          </div>
          <div>
            <dt>{STRINGS.printerCard.bedStateLabel}</dt>
            <dd>{STRINGS.labels.bedState[profile.bedState]}</dd>
          </div>
          <div>
            <dt>
              {busy
                ? STRINGS.printerCard.elapsedLabel
                : STRINGS.printerCard.lastConfirmLabel}
            </dt>
            <dd>
              {busy
                ? formatDuration(status.printDurationSec)
                : profile.bedConfirmedBy && profile.bedConfirmedAt
                  ? `${profile.bedConfirmedBy} · ${formatRelativeDateTime(profile.bedConfirmedAt)}`
                  : "—"}
            </dd>
          </div>
        </dl>
      </details>
    </article>
  );
}
