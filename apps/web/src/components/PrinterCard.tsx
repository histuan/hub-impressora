import { useRef, useState } from "react";
import { normalizePrinterModel, type PrintJob } from "@lapin/shared";
import { HubApiError, type PrinterWithStatus } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { formatDuration, formatRelativeDateTime } from "../core/formatters.js";
import {
  canStartNewPrint,
  deriveCardVisualState,
  hasThermalUnconfirmedAlert,
  isPrinterBusy,
  splitCardFilename,
} from "../core/printer-view-model.js";
import {
  isPrinterReadyForQueueStart,
  isQueueSyncHealthy,
} from "../core/queue-view-model.js";
import { usePrinterJobControls } from "../hooks/usePrinterJobControls.js";
import { Link } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { CameraView, printerHasCamera, type CameraLoadState } from "./CameraView.js";
import { CancelPrintModal } from "./CancelPrintModal.js";
import { Icon } from "./Icon.js";
import { JobThumbnail } from "./JobThumbnail.js";
import { PrinterStateCallout } from "./PrinterStateCallout.js";
import { PrinterStatusBadge } from "./PrinterStatusBadge.js";
import { PrintProgressBlock } from "./PrintProgressBlock.js";
import { ThermalStrip } from "./ThermalStrip.js";

export interface PrinterCardProps {
  printer: PrinterWithStatus;
  bayIndex: string;
  latestJob?: PrintJob | undefined;
  onConfirmBed: (printer: PrinterWithStatus, bayIndex: string) => void;
  onExpandCamera: (printer: PrinterWithStatus, bayIndex: string) => void;
}

function CardFilename({ name }: { name: string }) {
  const [prefix, suffix] = splitCardFilename(name);
  if (!suffix) return <>{prefix}</>;
  return (
    <span className="file-parts" dir="ltr">
      <span>{prefix}</span>
      <span>{suffix}</span>
    </span>
  );
}

export function PrinterCard({
  printer,
  bayIndex,
  latestJob,
  onConfirmBed,
  onExpandCamera,
}: PrinterCardProps) {
  const {
    queueSnapshot,
    queueLoaded,
    queueLoading,
    queueError,
    bedClockMs,
    openQueueDrawer,
    startQueuedItem,
    refreshQueue,
    showToast,
  } = useHub();
  const [startingQueued, setStartingQueued] = useState(false);
  const startingQueuedRef = useRef(false);
  const { profile, status } = printer;
  const visualState = deriveCardVisualState(profile, status, bedClockMs);
  const busy = isPrinterBusy(status);
  const isActive = status.state === "printing" || status.state === "heating";
  const isPaused = status.state === "paused";
  const hasCamera = printerHasCamera(printer);
  const [photo, setPhoto] = useState<CameraLoadState>("loading");
  const currentPhoto = hasCamera && photo === "loaded" && status.state !== "offline";
  const canStartNow = canStartNewPrint(profile, status, bedClockMs);
  const modelKey =
    normalizePrinterModel(profile.model) || profile.model.toLowerCase();
  const nextQueued = queueSnapshot.nextByPrinterId[profile.id] ?? null;
  const isQueueStale = queueError !== null;
  const queueSyncHealthy = isQueueSyncHealthy(queueLoaded, queueError);
  const queueLabel = isQueueStale
    ? queueLoaded ? STRINGS.queue.cardQueueStaleTitle : STRINGS.queue.errorSub
    : !queueLoaded
      ? STRINGS.queue.loadingSub
      : profile.queuePaused
        ? STRINGS.queue.cardQueuePausedTitle
        : nextQueued
          ? STRINGS.printerCard.nextJob(nextQueued.userDisplayName, formatDuration(nextQueued.estimatedDurationSec))
          : queueSnapshot.modelSummaries.some(item => item.targetModel === modelKey && item.activeCount > 0)
            ? STRINGS.printerCard.noEligible
            : STRINGS.printerCard.emptyQueue;
  const readyForQueueStart = isPrinterReadyForQueueStart(
    printer,
    nextQueued,
    bedClockMs,
    queueSyncHealthy,
  );

  const handleStartNextFromCard = async () => {
    if (
      !nextQueued || startingQueuedRef.current || queueLoading ||
      !isPrinterReadyForQueueStart(printer, nextQueued, Date.now(), queueSyncHealthy)
    ) return;
    startingQueuedRef.current = true;
    setStartingQueued(true);
    try {
      const res = await startQueuedItem(
        nextQueued.itemId,
        profile.id,
        nextQueued.confirmWarnings,
      );
      if (!res) return;
      showToast(STRINGS.upload.startedToast(res.job.filename, profile.name));
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
        6000,
      );
    } finally {
      startingQueuedRef.current = false;
      setStartingQueued(false);
    }
  };

  const controls = usePrinterJobControls({
    printerId: profile.id,
    busy,
    isPaused,
  });

  const thermalAlert = hasThermalUnconfirmedAlert(status.message);
  const completed = !thermalAlert && status.state === "idle" && !profile.maintenanceMode &&
    profile.bedState === "occupied" && latestJob?.state === "completed" ? latestJob : undefined;
  const activeFilename = busy ? status.currentFilename : completed?.filename;
  const fileLabel = activeFilename ?? (status.state === "offline"
    ? STRINGS.printerCard.unknownJob : STRINGS.printerCard.noActiveJob);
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

  const completedSeconds = completed?.startedAt && completed.finishedAt
    ? (Date.parse(completed.finishedAt) - Date.parse(completed.startedAt)) / 1000
    : NaN;
  const jobMetaText = busy || completed
    ? [
        thumbJob?.userDisplayName,
        thumbJob?.metadata?.filamentType
          ? `${thumbJob.metadata.filamentType}${thumbJob.metadata.filamentGrams ? ` ${Math.round(thumbJob.metadata.filamentGrams)} g` : ""}`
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
        {completed ? (
          <span className="badge b-warn">
            <Icon name="lock" size="sm" />
            {STRINGS.printerCard.pickup}
          </span>
        ) : (
          <PrinterStatusBadge
            profile={profile}
            status={status}
            nowMs={bedClockMs}
          />
        )}
        <div className="pc-sub">
          {STRINGS.labels.adapterType[profile.adapterType]} · {profile.bedX} ×{" "}
          {profile.bedY} × {profile.bedZ} mm
        </div>
      </div>

      <div className="pc-body">
        <div className={busy || completed || hasCamera ? "job-row job-featured" : "job-row"}>
          <div className="job-media">
            {hasCamera && (
              <CameraView
                key={profile.id + ":" + status.state}
                printer={printer}
                compact
                autoRefreshMs={isActive ? 2500 : 0}
                onLoadStateChange={setPhoto}
                onExpand={() => onExpandCamera(printer, bayIndex)}
              />
            )}
            {(!hasCamera || thumbJob?.hasThumbnail || thumbJob?.metadata?.thumbnail?.dataBase64) && (
              <JobThumbnail
                job={thumbJob}
                className="job-thumb"
                fallbackIcon={
                  visualState === "ready"
                    ? "check"
                    : visualState === "attention"
                      ? "lock"
                      : "printer"
                }
              />
            )}
          </div>
          <div className="job-info">
            <span
              className={`job-file${activeFilename ? "" : " sans-txt"}`}
              title={fileLabel}
            >
              {activeFilename ? <CardFilename name={activeFilename} /> : fileLabel}
            </span>
            <div className="job-meta trunc" title={jobMetaText}>
              {jobMetaText}
            </div>
            {busy && <PrintProgressBlock printerName={profile.name} status={status} />}
            {completed?.finishedAt && (
              <div className="job-completion">
                <strong>{STRINGS.printerCard.completedAt(formatRelativeDateTime(completed.finishedAt))}</strong>
                {Number.isFinite(completedSeconds) && completedSeconds >= 0 && (
                  <span>{STRINGS.printerCard.duration(formatDuration(completedSeconds))}</span>
                )}
              </div>
            )}
          </div>
        </div>

        <ThermalStrip
          profile={profile}
          temperatures={status.temperatures}
          status={status}
        />

        {busy && !thermalAlert ? (
          <div className="card-inspection">
            <Icon name={currentPhoto ? "camera" : "camera-off"} size="sm" />
            {currentPhoto ? STRINGS.printerCard.photoCheck
              : hasCamera ? STRINGS.printerCard.noCurrentPhoto : STRINGS.printerCard.noCameraCheck}
          </div>
        ) : completed ? (
          <div className="card-inspection pickup">
            <Icon name="lock" size="sm" />
            {currentPhoto ? STRINGS.printerCard.callouts.pickupPhoto : STRINGS.printerCard.callouts.pickupCheck}
          </div>
        ) : (
          <PrinterStateCallout
            profile={profile}
            status={status}
            hasCamera={currentPhoto}
            nowMs={bedClockMs}
          />
        )}

        <div className="acts">
          {busy ? (
            <>
              <button
                type="button"
                className={isPaused ? "btn pri pause-toggle" : "btn sec pause-toggle"}
                disabled={controls.pauseResumePending || controls.cancelPending}
                onClick={() => void controls.handlePauseResume()}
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
                className="btn dan"
                disabled={controls.cancelPending}
                onClick={controls.openCancelModal}
              >
                <Icon name="stop" />
                <span>{STRINGS.printerCard.cancel}</span>
              </button>
              <Link
                className="btn sec"
                to={{ name: "printer-detail", printerId: profile.id }}
                aria-label={STRINGS.printerCard.detailsAria(profile.name)}
              >
                {STRINGS.printerCard.details}
                <Icon name="chevron-right" size="sm" />
              </Link>
            </>
          ) : profile.maintenanceMode ||
            status.state === "offline" ||
            status.state === "error" ? (
            <Link
              className="btn sec"
              to={{ name: "printer-detail", printerId: profile.id }}
              aria-label={STRINGS.printerCard.detailsAria(profile.name)}
            >
              <Icon name="info" />
              {STRINGS.printerCard.details}
            </Link>
          ) : canStartNow ? (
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
                aria-label={STRINGS.printerCard.detailsAria(profile.name)}
              >
                {STRINGS.printerCard.details}
                <Icon name="chevron-right" size="sm" />
              </Link>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn acc"
                onClick={() => onConfirmBed(printer, bayIndex)}
              >
                <Icon name={hasCamera ? "camera" : "check"} />
                {STRINGS.printerCard.confirmBed}
              </button>
              <Link
                className="btn sec"
                to={{ name: "printer-detail", printerId: profile.id }}
                aria-label={STRINGS.printerCard.detailsAria(profile.name)}
              >
                {STRINGS.printerCard.details}
                <Icon name="chevron-right" size="sm" />
              </Link>
            </>
          )}
        </div>
        {nextQueued && (readyForQueueStart || isQueueStale) ? (
          <div className={isQueueStale ? "card-queue-foot stale-callout" : "card-queue-foot ready-callout"}>
            <div className="card-queue-foot-txt">
              <strong title={nextQueued.filename}>
                {isQueueStale
                  ? STRINGS.queue.cardQueueStaleTitle
                  : STRINGS.queue.cardQueueReadyTitle}
              </strong>
              <span>
                {isQueueStale
                  ? STRINGS.queue.cardQueueStaleSub(nextQueued.filename)
                  : `${nextQueued.filename} · ${formatDuration(nextQueued.estimatedDurationSec)}`}
              </span>
            </div>
            <div className="card-queue-foot-acts">
              {isQueueStale ? (
                <button
                  type="button"
                  className="btn sec sm"
                  disabled={queueLoading}
                  onClick={() => void refreshQueue()}
                >
                  <Icon name="refresh" size="xs" />
                  {STRINGS.queue.cardQueueRefreshBtn}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn pri sm"
                  disabled={startingQueued || queueLoading}
                  onClick={() => void handleStartNextFromCard()}
                >
                  <Icon name="play" size="xs" />
                  {startingQueued
                    ? STRINGS.queue.startingNextBtn
                    : STRINGS.queue.startNextBtn}
                </button>
              )}
              <button
                type="button"
                className="btn sec sm"
                onClick={() => openQueueDrawer(modelKey)}
              >
                {STRINGS.queue.cardQueueView(nextQueued.eligibleCount)}
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="card-queue-link" onClick={() => openQueueDrawer(modelKey)}>
            <Icon name="list" size="sm" />
            <span>
              {queueLabel}
              {nextQueued && (
                <strong className="trunc" title={nextQueued.filename}>
                  <CardFilename name={nextQueued.filename} />
                </strong>
              )}
            </span>
            <b>{queueSyncHealthy && nextQueued
              ? STRINGS.queue.cardQueueView(nextQueued.eligibleCount)
              : STRINGS.dashboard.openQueueBtn}</b>
            <Icon name="chevron-right" size="sm" />
          </button>
        )}
      </div>

      <CancelPrintModal
        printer={controls.cancelModalOpen ? printer : null}
        bayIndex={bayIndex}
        activeJob={activeJob}
        pending={controls.cancelPending}
        errorMsg={controls.cancelError}
        onClose={controls.closeCancelModal}
        onConfirm={controls.handleConfirmCancel}
      />
    </article>
  );
}
