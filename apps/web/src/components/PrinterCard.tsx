import { useRef, useState } from "react";
import { normalizePrinterModel, type PrintJob } from "@lapin/shared";
import { HubApiError, type PrinterWithStatus } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { formatDuration, formatRelativeDateTime } from "../core/formatters.js";
import {
  canStartNewPrint,
  deriveCardVisualState,
  isPrinterBusy,
} from "../core/printer-view-model.js";
import {
  isPrinterReadyForQueueStart,
  isQueueSyncHealthy,
} from "../core/queue-view-model.js";
import { usePrinterJobControls } from "../hooks/usePrinterJobControls.js";
import { Link } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { CameraView, printerHasCamera } from "./CameraView.js";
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
  const canStartNow = canStartNewPrint(profile, status, bedClockMs);
  const modelKey =
    normalizePrinterModel(profile.model) || profile.model.toLowerCase();
  const nextQueued = queueSnapshot.nextByPrinterId[profile.id] ?? null;
  const queueSyncHealthy = isQueueSyncHealthy(queueLoaded, queueError);
  const isQueueStale = queueError !== null;
  const readyForQueueStart = isPrinterReadyForQueueStart(
    printer,
    nextQueued,
    bedClockMs,
    queueSyncHealthy,
  );

  const handleStartNextFromCard = async () => {
    if (!nextQueued || !readyForQueueStart || startingQueuedRef.current) return;
    startingQueuedRef.current = true;
    setStartingQueued(true);
    try {
      const res = await startQueuedItem(
        nextQueued.itemId,
        profile.id,
        nextQueued.confirmWarnings,
      );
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
        <PrinterStatusBadge
          profile={profile}
          status={status}
          nowMs={bedClockMs}
        />
        <div className="pc-sub">
          {STRINGS.labels.adapterType[profile.adapterType]} · {profile.bedX} ×{" "}
          {profile.bedY} × {profile.bedZ} mm
        </div>
      </div>

      <CameraView
        printer={printer}
        autoRefreshMs={isActive ? 2500 : 0}
        showRefreshButton={!isActive}
        onExpand={hasCamera ? () => onExpandCamera(printer, bayIndex) : undefined}
        onRefreshed={() => showToast(STRINGS.camera.refreshedToast)}
      />

      <div className="pc-body">
        <div className="job-row">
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
            <PrintProgressBlock printerName={profile.name} status={status} />
          ) : (
            <PrinterStateCallout
              profile={profile}
              status={status}
              hasCamera={hasCamera}
              nowMs={bedClockMs}
            />
          )}
        </div>

        <ThermalStrip
          profile={profile}
          temperatures={status.temperatures}
          status={status}
        />

        {nextQueued && (
          <div
            className={`card-queue-foot${
              isQueueStale
                ? " stale-callout"
                : readyForQueueStart
                  ? " ready-callout"
                  : profile.queuePaused
                    ? " paused-callout"
                    : ""
            }`}
          >
            <div className="card-queue-foot-txt">
              <strong title={nextQueued.filename}>
                {isQueueStale
                  ? STRINGS.queue.cardQueueStaleTitle
                  : readyForQueueStart
                    ? STRINGS.queue.cardQueueReadyTitle
                    : profile.queuePaused
                      ? STRINGS.queue.cardQueuePausedTitle(nextQueued.eligibleCount)
                      : STRINGS.queue.cardQueueNextLabel(nextQueued.filename)}
              </strong>
              <span>
                {isQueueStale
                  ? STRINGS.queue.cardQueueStaleSub(nextQueued.filename)
                  : readyForQueueStart
                    ? `${nextQueued.filename} · ${formatDuration(nextQueued.estimatedDurationSec)}`
                    : `${nextQueued.userDisplayName} · ${formatDuration(nextQueued.estimatedDurationSec)}`}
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
                readyForQueueStart && (
                  <button
                    type="button"
                    className="btn pri sm"
                    disabled={startingQueued}
                    onClick={() => void handleStartNextFromCard()}
                  >
                    <Icon name="play" size="xs" />
                    {startingQueued
                      ? STRINGS.queue.startingNextBtn
                      : STRINGS.queue.startNextBtn}
                  </button>
                )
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
        )}

        <div className="acts">
          {busy ? (
            <>
              <button
                type="button"
                className="btn sec"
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
                className="btn sec acts-detail-compact"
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
