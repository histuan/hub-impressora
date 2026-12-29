import { useCallback, useEffect, useRef, useState } from "react";
import type { ConfirmBedInput, PrintJob } from "@lapin/shared";
import { HubApiError, type PrinterWithStatus } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { formatDuration } from "../core/formatters.js";
import { isQueueSyncHealthy } from "../core/queue-view-model.js";
import { STRINGS } from "../strings/pt-br.js";
import {
  CameraView,
  printerHasCamera,
  type CameraLoadState,
} from "./CameraView.js";
import { Icon } from "./Icon.js";
import { ModalDialog } from "./ModalDialog.js";

export interface BedConfirmModalProps {
  printer: PrinterWithStatus | null;
  bayIndex: string;
  lastJob?: PrintJob | undefined;
  allowStartNextFromQueue?: boolean | undefined;
  onClose: () => void;
  onConfirmed?: () => void;
}

export function BedConfirmModal({
  printer,
  bayIndex,
  lastJob,
  allowStartNextFromQueue = true,
  onClose,
  onConfirmed,
}: BedConfirmModalProps) {
  const {
    user,
    queueSnapshot,
    queueLoaded,
    queueLoading,
    queueError,
    refreshQueue,
    confirmBedClear,
    startQueuedItem,
    showToast,
  } = useHub();
  const [mode, setMode] = useState<ConfirmBedInput["mode"]>("remote_camera");
  const [step, setStep] = useState<1 | 2>(1);
  const [check1, setCheck1] = useState(false);
  const [check2, setCheck2] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submittingStartNext, setSubmittingStartNext] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [camState, setCamState] = useState<CameraLoadState>("loading");

  const check2Ref = useRef<HTMLInputElement | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
    };
  }, []);

  const hasCamera = printer ? printerHasCamera(printer) : false;
  const printerId = printer?.profile.id;
  const hasCameraRef = useRef(hasCamera);
  hasCameraRef.current = hasCamera;
  const prevHasCameraRef = useRef(hasCamera);
  const printerIdRef = useRef(printerId);
  printerIdRef.current = printerId;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    prevHasCameraRef.current = hasCameraRef.current;
    if (printerId) {
      const initialHasCamera = hasCameraRef.current;
      setMode(initialHasCamera ? "remote_camera" : "local");
      setStep(1);
      setCheck1(false);
      setCheck2(false);
      setSubmitting(false);
      submittingRef.current = false;
      setErrorMsg(null);
      setCamState(initialHasCamera ? "loading" : "unavailable");
    }
  }, [printerId]);

  useEffect(() => {
    if (submitting) {
      return;
    }
    const hadCamera = prevHasCameraRef.current;
    prevHasCameraRef.current = hasCamera;
    if (
      printerIdRef.current &&
      hadCamera &&
      !hasCamera &&
      modeRef.current === "remote_camera" &&
      !submittingRef.current
    ) {
      setMode("local");
      setStep(1);
      setCamState("unavailable");
      setCheck1(false);
      setCheck2(false);
      setErrorMsg(null);
    }
  }, [hasCamera, submitting]);

  const handleCamStateChange = useCallback((state: CameraLoadState) => {
    setCamState(state);
    if (state !== "loaded") {
      setCheck1(false);
    }
  }, []);

  const cameraErrored = mode === "remote_camera" && camState === "error";
  const cameraNotReady = mode === "remote_camera" && camState !== "loaded";

  const queueSyncHealthy = isQueueSyncHealthy(queueLoaded, queueError);
  const printerEligibleForQueueStart = Boolean(
    allowStartNextFromQueue &&
      printer &&
      !printer.profile.queuePaused &&
      !printer.profile.maintenanceMode &&
      printer.status.state === "idle",
  );
  const nextQueuedItem =
    printerEligibleForQueueStart && queueSyncHealthy && printer
      ? (queueSnapshot.nextByPrinterId[printer.profile.id] ?? null)
      : null;
  const showStaleQueueWarn = printerEligibleForQueueStart && queueError !== null;

  const handleNextOrSubmit = async (alsoStartNext = false) => {
    if (!printer || submittingRef.current) return;
    if (step === 1) {
      if (cameraNotReady) return;
      setStep(2);
      setErrorMsg(null);
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null;
        check2Ref.current?.focus();
      }, 0);
      return;
    }

    const willStartNext = alsoStartNext && queueSyncHealthy && nextQueuedItem !== null;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmittingStartNext(willStartNext);
    setErrorMsg(null);
    let bedConfirmedOk = false;
    try {
      const confirmedIn = await confirmBedClear(
        printer.profile.id,
        {
          mode,
          confirmedTwice: true,
        },
        { silentToast: willStartNext },
      );
      if (confirmedIn === null) return;
      bedConfirmedOk = true;
      if (willStartNext && nextQueuedItem) {
        const res = await startQueuedItem(
          nextQueuedItem.itemId,
          printer.profile.id,
          nextQueuedItem.confirmWarnings,
          confirmedIn,
        );
        if (!res) return;
        showToast(
          STRINGS.bedModal.confirmedAndStartedToast(
            res.job.filename,
            printer.profile.name,
          ),
        );
      }
      onConfirmed?.();
      onClose();
    } catch (err) {
      const detail =
        err instanceof HubApiError
          ? err.userMessage
          : STRINGS.errors.INTERNAL_ERROR;
      if (bedConfirmedOk) {
        onConfirmed?.();
        setErrorMsg(STRINGS.bedModal.confirmedButStartFailed(detail));
      } else {
        setErrorMsg(detail);
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      setSubmittingStartNext(false);
    }
  };

  return (
    <ModalDialog
      open={printer !== null}
      onClose={() => {
        if (!submittingRef.current) onClose();
      }}
      labelledBy="bed-dlg-title"
      className="bed-dlg"
      closedBy={submitting ? "none" : "closerequest"}
    >
      {printer && (
        <>
          <div className="dlg-h">
            <div>
              <h2 id="bed-dlg-title">{STRINGS.bedModal.title}</h2>
              <p className="dlg-sub">
                {STRINGS.printerCard.bayTitle(bayIndex)} · {printer.profile.name}
              </p>
            </div>
            <button
              type="button"
              className="x"
              disabled={submitting}
              onClick={onClose}
              aria-label={STRINGS.bedModal.closeAria}
            >
              <Icon name="x" />
            </button>
          </div>

          {step === 1 && (
            <div
              className="mode-switch"
              role="group"
              aria-label={STRINGS.bedModal.modeGroupAria}
            >
              <button
                type="button"
                className="mode-btn"
                disabled={!hasCamera}
                aria-pressed={mode === "remote_camera"}
                title={
                  hasCamera ? undefined : STRINGS.bedModal.modeCameraUnavailable
                }
                onClick={() => {
                  if (hasCamera && mode !== "remote_camera") {
                    setMode("remote_camera");
                    setCheck1(false);
                    setErrorMsg(null);
                  }
                }}
              >
                <Icon name={hasCamera ? "camera" : "camera-off"} size="sm" />
                <span>
                  {STRINGS.bedModal.modeCamera}
                  {!hasCamera && (
                    <small className="mode-sub">
                      {STRINGS.bedModal.modeCameraUnavailable}
                    </small>
                  )}
                </span>
              </button>
              <button
                type="button"
                className="mode-btn"
                aria-pressed={mode === "local"}
                onClick={() => {
                  if (mode !== "local") {
                    setMode("local");
                    setCheck1(false);
                    setErrorMsg(null);
                  }
                }}
              >
                <Icon name="user" size="sm" />
                {STRINGS.bedModal.modeLocal}
              </button>
            </div>
          )}

          <ol className="stepper">
            <li
              className={`s ${step === 1 ? "cur" : "done"}`}
              aria-current={step === 1 ? "step" : undefined}
            >
              <span className="n" aria-hidden="true">
                {step === 2 ? <Icon name="check" size="xs" /> : "1"}
              </span>
              {STRINGS.bedModal.step1}
            </li>
            <li className="stepper-sep" aria-hidden="true" />
            <li
              className={`s ${step === 2 ? "cur" : ""}`}
              aria-current={step === 2 ? "step" : undefined}
            >
              <span className="n" aria-hidden="true">2</span>
              {STRINGS.bedModal.step2}
            </li>
          </ol>

          {step === 1 ? (
            <div className="dlg-b">
              {mode === "remote_camera" ? (
                <>
                  <CameraView
                    key={printer.profile.id}
                    printer={printer}
                    showRefreshButton
                    onLoadStateChange={handleCamStateChange}
                  />
                  {cameraErrored ? (
                    <div className="alert-box warn" role="alert">
                      <Icon name="alert" size="sm" />
                      <span>{STRINGS.bedModal.camFailedWarn}</span>
                    </div>
                  ) : camState === "stale" ? (
                    <p className="dlg-cam-hint" role="status">{STRINGS.bedModal.camStale}</p>
                  ) : camState === "loading" ? (
                    <p className="dlg-cam-hint" role="status">
                      {STRINGS.bedModal.camLoadingHint}
                    </p>
                  ) : (
                    <p className="dlg-cam-hint">{STRINGS.bedModal.camHint}</p>
                  )}
                </>
              ) : (
                <div className="state-callout neutral">
                  <h3>{STRINGS.bedModal.localTitle}</h3>
                  <p>
                    {hasCamera
                      ? STRINGS.bedModal.localDesc
                      : STRINGS.bedModal.noCameraLocalNote}
                  </p>
                </div>
              )}

              {nextQueuedItem && (
                <div className="bed-next-queue-box">
                  <h4>{STRINGS.bedModal.nextQueueTitle}</h4>
                  <span className="mono">
                    {nextQueuedItem.filename}
                    {nextQueuedItem.copyTotal > 1
                      ? ` (${STRINGS.queue.tagCopy(nextQueuedItem.copyIndex, nextQueuedItem.copyTotal)})`
                      : ""}
                  </span>
                  <div className="bed-next-queue-meta">
                    {[
                      STRINGS.bedModal.nextQueueMeta(
                        nextQueuedItem.userDisplayName,
                        formatDuration(nextQueuedItem.estimatedDurationSec),
                      ),
                      nextQueuedItem.filamentType
                        ? `${nextQueuedItem.filamentType}${nextQueuedItem.filamentGrams ? ` ${Math.round(nextQueuedItem.filamentGrams)} g` : ""}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  {nextQueuedItem.note && (
                    <div className="bed-next-queue-note">
                      {nextQueuedItem.note}
                    </div>
                  )}
                </div>
              )}

              <label className="chk">
                <input
                  type="checkbox"
                  disabled={cameraNotReady}
                  checked={check1}
                  onChange={(e) => setCheck1(e.target.checked)}
                />
                <span>
                  <b>
                    {mode === "remote_camera"
                      ? STRINGS.bedModal.check1Camera
                      : STRINGS.bedModal.check1Local}
                  </b>
                  <br />
                  <span className="muted">{STRINGS.bedModal.check1Sub}</span>
                </span>
              </label>
            </div>
          ) : (
            <div className="dlg-b">
              <div className="sum">
                <div>
                  <span>{STRINGS.bedModal.summaryPrinter}</span>
                  <b>{printer.profile.name}</b>
                </div>
                <div>
                  <span>{STRINGS.bedModal.summaryMode}</span>
                  <b>
                    {mode === "remote_camera"
                      ? STRINGS.bedModal.modeCamera
                      : STRINGS.bedModal.modeLocal}
                  </b>
                </div>
                <div>
                  <span>{STRINGS.bedModal.summaryPrevJob}</span>
                  <b className={lastJob ? "mono" : ""}>
                    {lastJob ? lastJob.filename : STRINGS.bedModal.none}
                  </b>
                </div>
                <div>
                  <span>{STRINGS.bedModal.summaryActor}</span>
                  <b>{user?.displayName ?? "—"}</b>
                </div>
              </div>

              {nextQueuedItem && (
                <div className="bed-next-queue-box">
                  <h4>{STRINGS.bedModal.nextQueueTitle}</h4>
                  <span className="mono">
                    {nextQueuedItem.filename}
                    {nextQueuedItem.copyTotal > 1
                      ? ` (${STRINGS.queue.tagCopy(nextQueuedItem.copyIndex, nextQueuedItem.copyTotal)})`
                      : ""}
                  </span>
                  <div className="bed-next-queue-meta">
                    {[
                      STRINGS.bedModal.nextQueueMeta(
                        nextQueuedItem.userDisplayName,
                        formatDuration(nextQueuedItem.estimatedDurationSec),
                      ),
                      nextQueuedItem.filamentType
                        ? `${nextQueuedItem.filamentType}${nextQueuedItem.filamentGrams ? ` ${Math.round(nextQueuedItem.filamentGrams)} g` : ""}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                  {nextQueuedItem.note && (
                    <div className="bed-next-queue-note">
                      {nextQueuedItem.note}
                    </div>
                  )}
                </div>
              )}

              {showStaleQueueWarn && (
                <div className="alert-box warn bed-stale-queue-warn" role="alert">
                  <div className="bed-stale-queue-copy">
                    <Icon name="alert" size="sm" />
                    <div>
                      <strong>
                        {queueLoaded
                          ? STRINGS.bedModal.staleQueueWarnTitle
                          : STRINGS.bedModal.errorQueueWarnTitle}
                      </strong>
                      <p>
                        {queueLoaded
                          ? STRINGS.bedModal.staleQueueWarnDesc
                          : STRINGS.bedModal.errorQueueWarnDesc}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn sec sm"
                    disabled={queueLoading || submitting}
                    onClick={() => void refreshQueue()}
                  >
                    <Icon name="refresh" size="sm" />
                    {STRINGS.bedModal.refreshQueueBtn}
                  </button>
                </div>
              )}

              <label className="chk">
                <input
                  ref={check2Ref}
                  type="checkbox"
                  checked={check2}
                  onChange={(e) => setCheck2(e.target.checked)}
                />
                <span>
                  <b>{STRINGS.bedModal.check2Title}</b>
                  <br />
                  <span className="muted">{STRINGS.bedModal.check2Sub}</span>
                </span>
              </label>

              {errorMsg && (
                <div className="alert-box err" role="alert">
                  <Icon name="alert" size="sm" />
                  <span>{errorMsg}</span>
                </div>
              )}
            </div>
          )}

          <div className="dlg-f">
            <button
              type="button"
              className="btn sec"
              disabled={submitting}
              onClick={() => {
                if (step === 2) {
                  setStep(1);
                } else {
                  onClose();
                }
              }}
            >
              {step === 1 ? STRINGS.bedModal.close : STRINGS.bedModal.back}
            </button>
            {step === 2 && nextQueuedItem ? (
              <>
                <button
                  type="button"
                  className="btn sec"
                  disabled={submitting || !check2}
                  onClick={() => void handleNextOrSubmit(false)}
                >
                  {submitting && !submittingStartNext
                    ? STRINGS.bedModal.submitting
                    : STRINGS.bedModal.confirmOnly}
                </button>
                <button
                  type="button"
                  className="btn pri"
                  disabled={submitting || !check2}
                  onClick={() => void handleNextOrSubmit(true)}
                >
                  <Icon name="play" size="sm" />
                  {submittingStartNext
                    ? STRINGS.bedModal.submittingAndStarting
                    : STRINGS.bedModal.confirmAndStartNext}
                </button>
              </>
            ) : (
              <button
                type="button"
                className={`btn ${step === 1 ? "pri" : "acc"}`}
                disabled={
                  submitting ||
                  (step === 1 ? !check1 || cameraNotReady : !check2)
                }
                onClick={() => void handleNextOrSubmit(false)}
              >
                {submitting
                  ? STRINGS.bedModal.submitting
                  : step === 1
                    ? STRINGS.bedModal.next
                    : STRINGS.bedModal.confirm}
              </button>
            )}
          </div>
        </>
      )}
    </ModalDialog>
  );
}
