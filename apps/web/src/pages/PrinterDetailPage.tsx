import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAdminRole, normalizePrinterModel } from "@lapin/shared";
import { hubApi } from "../api/client.js";
import { HubApiError, type AuditEntry } from "../api/types.js";
import { BedConfirmModal } from "../components/BedConfirmModal.js";
import { CameraView, printerHasCamera } from "../components/CameraView.js";
import { CancelPrintModal } from "../components/CancelPrintModal.js";
import { ConfirmDangerModal } from "../components/ConfirmDangerModal.js";
import { Icon } from "../components/Icon.js";
import { PrinterStateCallout } from "../components/PrinterStateCallout.js";
import { PrinterStatusBadge } from "../components/PrinterStatusBadge.js";
import { PrintProgressBlock } from "../components/PrintProgressBlock.js";
import { LoadErrorState } from "../components/StateFeedback.js";
import { ThermalStrip } from "../components/ThermalStrip.js";
import { useHub } from "../context/HubContext.js";
import { formatDuration } from "../core/formatters.js";
import {
  canStartNewPrint,
  deriveCardVisualState,
  formatPrinterEndpoint,
  isPrinterBusy,
} from "../core/printer-view-model.js";
import {
  isPrinterReadyForQueueStart,
  isQueueSyncHealthy,
} from "../core/queue-view-model.js";
import { usePrinterJobControls } from "../hooks/usePrinterJobControls.js";
import { Link } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { PrinterActivityPanels } from "./printer-detail/PrinterActivityPanels.js";

export function PrinterDetailPage({ printerId }: { printerId: string }) {
  const {
    user,
    printers,
    jobs,
    queueSnapshot,
    queueLoaded,
    queueLoading,
    queueError,
    bedClockMs,
    openQueueDrawer,
    startQueuedItem,
    enqueueFromJob,
    refreshQueue,
    initialDataLoaded,
    dataError,
    refreshAll,
    resetPrinterError,
    showToast,
  } = useHub();

  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [bedModalOpen, setBedModalOpen] = useState(false);
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetPending, setResetPending] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [startingQueued, setStartingQueued] = useState(false);
  const [requeuingJob, setRequeuingJob] = useState(false);
  const [copied, setCopied] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const auditAbortRef = useRef<AbortController | null>(null);
  const resetPendingRef = useRef(false);
  const startingQueuedRef = useRef(false);
  const requeuingJobRef = useRef(false);
  const mountedRef = useRef(true);

  const printerIndex = printers.findIndex((p) => p.profile.id === printerId);
  const printer = printerIndex >= 0 ? printers[printerIndex] : undefined;
  const bayIndex = String(Math.max(1, printerIndex + 1)).padStart(2, "0");
  const busy = printer ? isPrinterBusy(printer.status) : false;
  const isPaused = printer?.status.state === "paused";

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

  const controls = usePrinterJobControls({
    printerId: printer?.profile.id,
    busy,
    isPaused,
    onAfterAction: () => {
      void loadAudit();
    },
  });

  useEffect(() => {
    setAuditEntries([]);
    setAuditError(null);
    setBedModalOpen(false);
    setResetModalOpen(false);
    setResetError(null);
    setCopied(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [printerId]);

  useEffect(() => {
    if (
      printer?.status.state !== "error" &&
      resetModalOpen &&
      !resetPending &&
      !resetError
    ) {
      setResetModalOpen(false);
      setResetError(null);
    }
  }, [printer?.status.state, resetModalOpen, resetPending, resetError]);

  useEffect(() => {
    void loadAudit();
    return () => {
      auditAbortRef.current?.abort();
    };
  }, [loadAudit, printer?.profile.bedState, printer?.status.state]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
          <LoadErrorState
            errorDetail={dataError}
            onRetry={() => void refreshAll().catch(() => undefined)}
          />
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
  const visualState = deriveCardVisualState(profile, status, bedClockMs);
  const isActive = status.state === "printing" || status.state === "heating";
  const hasCamera = printerHasCamera(printer);
  const endpoint = formatPrinterEndpoint(profile);
  const canStartNow = canStartNewPrint(profile, status, bedClockMs);
  const modelKey =
    normalizePrinterModel(profile.model) || profile.model.toLowerCase();
  const nextQueued = queueSnapshot.nextByPrinterId[profile.id] ?? null;
  const queueSyncHealthy = isQueueSyncHealthy(queueLoaded, queueError);
  const readyForQueueStart = isPrinterReadyForQueueStart(
    printer,
    nextQueued,
    bedClockMs,
    queueSyncHealthy,
  );
  const latestJob = printerJobs[0];
  const canRequeueLatestFailed = Boolean(
    latestJob &&
      latestJob.state === "failed" &&
      latestJob.startedAt !== null &&
      user &&
      (isAdminRole(user.role) || latestJob.userId === user.id),
  );

  const handleStartNextFromDetail = async () => {
    if (!nextQueued || !readyForQueueStart || startingQueuedRef.current) return;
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
      void loadAudit();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
        6000,
      );
    } finally {
      startingQueuedRef.current = false;
      if (mountedRef.current) {
        setStartingQueued(false);
      }
    }
  };

  const handleRequeueLatestFailed = async () => {
    if (!latestJob || requeuingJobRef.current) return;
    requeuingJobRef.current = true;
    setRequeuingJob(true);
    try {
      await enqueueFromJob(latestJob.id);
      showToast(STRINGS.printerDetail.requeueSuccessToast(latestJob.filename));
      void loadAudit();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
        6000,
      );
    } finally {
      requeuingJobRef.current = false;
      if (mountedRef.current) {
        setRequeuingJob(false);
      }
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

  const handleConfirmResetError = async () => {
    if (resetPendingRef.current) return;
    resetPendingRef.current = true;
    setResetPending(true);
    setResetError(null);
    try {
      await resetPrinterError(profile.id);
      if (mountedRef.current) {
        setResetModalOpen(false);
        void loadAudit();
      }
    } catch (err) {
      const msg =
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.ADAPTER_ERROR;
      if (mountedRef.current) {
        setResetError(msg);
      }
      if (!(err instanceof HubApiError && err.statusCode === 401)) {
        showToast(msg, "err", 7500);
      }
    } finally {
      resetPendingRef.current = false;
      if (mountedRef.current) {
        setResetPending(false);
      }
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
          <PrinterStatusBadge
            profile={profile}
            status={status}
            nowMs={bedClockMs}
          />
        </div>
      </div>

      <div className="detail-grid">
        <div className="card detail-cam-card">
          <CameraView
            key={profile.id}
            printer={printer}
            autoRefreshMs={isActive ? 2500 : 8000}
            showRefreshButton
            onRefreshed={() => showToast(STRINGS.camera.refreshedToast)}
          />
          <div className="detail-section detail-cam-foot">
            <ThermalStrip
              profile={profile}
              temperatures={status.temperatures}
              status={status}
            />
          </div>
        </div>

        <div className="card printer-card detail-info-card" data-state={visualState}>
          <div className="detail-section">
            <h2>{STRINGS.printerDetail.controlsTitle}</h2>

            {busy ? (
              <PrintProgressBlock
                printerName={profile.name}
                status={status}
                showFilename
              />
            ) : (
              <PrinterStateCallout
                profile={profile}
                status={status}
                hasCamera={hasCamera}
                nowMs={bedClockMs}
              />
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
                </>
              ) : (
                <>
                  {status.state === "error" && (
                    <button
                      type="button"
                      className="btn acc"
                      disabled={resetPending}
                      onClick={() => {
                        setResetError(null);
                        setResetModalOpen(true);
                      }}
                    >
                      <Icon name="refresh" />
                      {STRINGS.printerDetail.resetErrorBtn}
                    </button>
                  )}
                  {status.state === "idle" && !profile.maintenanceMode && (
                    <button
                      type="button"
                      className={`btn ${canStartNow ? "sec" : "acc"}`}
                      onClick={() => setBedModalOpen(true)}
                    >
                      <Icon name={hasCamera ? "camera" : "check"} />
                      {canStartNow
                        ? STRINGS.printerDetail.reconfirmBed
                        : STRINGS.printerCard.confirmBed}
                    </button>
                  )}
                  {canStartNow && (
                    <Link
                      className="btn pri"
                      to={{ name: "upload", preselectPrinterId: profile.id }}
                    >
                      <Icon name="upload" />
                      {STRINGS.printerCard.sendGcode}
                    </Link>
                  )}
                  {canRequeueLatestFailed && (
                    <button
                      type="button"
                      className="btn sec"
                      disabled={requeuingJob}
                      onClick={() => void handleRequeueLatestFailed()}
                    >
                      <Icon name="list" size="sm" />
                      {STRINGS.printerDetail.requeueFailedBtn}
                    </button>
                  )}
                </>
              )}
            </div>
            {canRequeueLatestFailed && !busy && (
              <p className="muted">{STRINGS.printerDetail.requeueFailedHint}</p>
            )}
          </div>

          <div className="detail-section detail-queue-card">
            <h2>{STRINGS.printerDetail.nextQueueTitle}</h2>
            {queueError !== null && (
              <div className="detail-queue-alert" role="alert">
                <div className="detail-queue-alert-copy">
                  <Icon name="alert" size="sm" />
                  <div>
                    <strong>
                      {queueLoaded
                        ? STRINGS.queue.staleBannerTitle
                        : STRINGS.queue.errorTitle}
                    </strong>
                    <span>
                      {queueLoaded
                        ? STRINGS.queue.staleBannerBlockedDesc(queueError)
                        : STRINGS.queue.errorBlockedDesc(queueError)}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn sec sm"
                  disabled={queueLoading}
                  onClick={() => void refreshQueue()}
                >
                  <Icon name="refresh" size="sm" />
                  {STRINGS.queue.errorRetryBtn}
                </button>
              </div>
            )}
            {nextQueued ? (
              <div className="detail-queue-row">
                <div className="detail-queue-info">
                  {queueError !== null && (
                    <span className="q-tag err detail-queue-stale-tag">
                      {STRINGS.queue.lastKnownTag}
                    </span>
                  )}
                  <strong>
                    {nextQueued.filename}
                    {nextQueued.copyTotal > 1
                      ? ` (${STRINGS.queue.tagCopy(nextQueued.copyIndex, nextQueued.copyTotal)})`
                      : ""}
                  </strong>
                  <span>
                    {[
                      nextQueued.userDisplayName,
                      formatDuration(nextQueued.estimatedDurationSec),
                      nextQueued.filamentType
                        ? `${nextQueued.filamentType}${nextQueued.filamentGrams ? ` ${Math.round(nextQueued.filamentGrams)} g` : ""}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {nextQueued.note && <span>{nextQueued.note}</span>}
                </div>
                <div className="detail-queue-acts">
                  {readyForQueueStart ? (
                    <button
                      type="button"
                      className="btn pri sm"
                      disabled={startingQueued}
                      onClick={() => void handleStartNextFromDetail()}
                    >
                      <Icon name="play" size="sm" />
                      {startingQueued
                        ? STRINGS.queue.startingNextBtn
                        : STRINGS.printerDetail.startNextFromQueueBtn}
                    </button>
                  ) : (
                    queueSyncHealthy &&
                    !canStartNow &&
                    !busy &&
                    status.state === "idle" &&
                    !profile.maintenanceMode &&
                    !profile.queuePaused && (
                      <button
                        type="button"
                        className="btn acc sm"
                        onClick={() => setBedModalOpen(true)}
                      >
                        <Icon name={hasCamera ? "camera" : "check"} size="sm" />
                        {STRINGS.printerDetail.confirmAndStartNextBtn}
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    className="btn sec sm"
                    onClick={() => openQueueDrawer(modelKey)}
                  >
                    <Icon name="list" size="sm" />
                    {STRINGS.queue.cardQueueView(nextQueued.eligibleCount)}
                  </button>
                </div>
              </div>
            ) : (
              <div className="detail-queue-row">
                <p className="muted detail-empty-msg">
                  {queueError !== null
                    ? queueLoaded
                      ? STRINGS.printerDetail.nextQueueStaleEmpty
                      : STRINGS.printerDetail.nextQueueUnavailable
                    : STRINGS.printerDetail.nextQueueEmpty}
                </p>
                <button
                  type="button"
                  className="btn sec sm"
                  onClick={() => openQueueDrawer(modelKey)}
                >
                  <Icon name="list" size="sm" />
                  {STRINGS.printerDetail.openQueueBtn}
                </button>
              </div>
            )}
          </div>

          <div className="detail-section">
            <h2>{STRINGS.printerDetail.specsTitle}</h2>
            <dl className="tech-grid">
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
                  {profile.cameraUrl ? (
                    <span className="tech-path" title={profile.cameraUrl}>
                      {profile.cameraUrl}
                    </span>
                  ) : (
                    <span className="muted">{STRINGS.printerDetail.cameraDefault}</span>
                  )}
                </dd>
              </div>
            </dl>
          </div>
        </div>
      </div>

      <PrinterActivityPanels
        recentJobs={printerJobs}
        auditEntries={auditEntries}
        auditError={auditError}
        onRetryAudit={() => void loadAudit()}
      />

      <BedConfirmModal
        printer={bedModalOpen ? printer : null}
        bayIndex={bayIndex}
        lastJob={printerJobs[0]}
        onClose={() => setBedModalOpen(false)}
        onConfirmed={() => void loadAudit()}
      />

      <CancelPrintModal
        printer={controls.cancelModalOpen ? printer : null}
        bayIndex={bayIndex}
        activeJob={printerJobs.find(
          (j) =>
            j.state === "printing" ||
            j.state === "paused" ||
            j.state === "starting",
        )}
        pending={controls.cancelPending}
        errorMsg={controls.cancelError}
        onClose={controls.closeCancelModal}
        onConfirm={controls.handleConfirmCancel}
      />

      <ConfirmDangerModal
        open={resetModalOpen}
        titleId="reset-printer-error-title"
        title={STRINGS.printerDetail.resetErrorModalTitle}
        message={STRINGS.printerDetail.resetErrorModalDesc(profile.name)}
        note={STRINGS.printerDetail.resetErrorModalNote}
        errorMsg={resetError}
        pending={resetPending}
        confirmLabel={STRINGS.printerDetail.resetErrorModalConfirm}
        pendingLabel={STRINGS.printerDetail.resetErrorModalPending}
        confirmIcon="refresh"
        confirmVariant="acc"
        onClose={() => {
          setResetModalOpen(false);
          setResetError(null);
        }}
        onConfirm={() => void handleConfirmResetError()}
      />
    </div>
  );
}
