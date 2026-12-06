import { useCallback, useEffect, useRef, useState } from "react";
import type { ConfirmBedInput, PrintJob } from "@lapin/shared";
import { HubApiError, type PrinterWithStatus } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { STRINGS } from "../strings/pt-br.js";
import { CameraView, type CameraLoadState } from "./CameraView.js";
import { Icon } from "./Icon.js";
import { ModalDialog } from "./ModalDialog.js";

export interface BedConfirmModalProps {
  printer: PrinterWithStatus | null;
  bayIndex: string;
  lastJob?: PrintJob | undefined;
  onClose: () => void;
  onConfirmed?: () => void;
}

export function BedConfirmModal({
  printer,
  bayIndex,
  lastJob,
  onClose,
  onConfirmed,
}: BedConfirmModalProps) {
  const { user, confirmBedClear } = useHub();
  const [mode, setMode] = useState<ConfirmBedInput["mode"]>("remote_camera");
  const [step, setStep] = useState<1 | 2>(1);
  const [check1, setCheck1] = useState(false);
  const [check2, setCheck2] = useState(false);
  const [submitting, setSubmitting] = useState(false);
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

  const printerId = printer?.profile.id;
  useEffect(() => {
    if (printerId) {
      setMode("remote_camera");
      setStep(1);
      setCheck1(false);
      setCheck2(false);
      setSubmitting(false);
      submittingRef.current = false;
      setErrorMsg(null);
      setCamState("loading");
    }
  }, [printerId]);

  const handleCamStateChange = useCallback((state: CameraLoadState) => {
    setCamState(state);
    if (state !== "loaded") {
      setCheck1(false);
    }
  }, []);

  const cameraErrored = mode === "remote_camera" && camState === "error";
  const cameraNotReady = mode === "remote_camera" && camState !== "loaded";

  const handleNextOrSubmit = async () => {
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

    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await confirmBedClear(printer.profile.id, {
        mode,
        confirmedTwice: true,
      });
      onConfirmed?.();
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof HubApiError
          ? err.userMessage
          : STRINGS.errors.INTERNAL_ERROR,
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <ModalDialog
      open={printer !== null}
      onClose={() => {
        if (!submittingRef.current) onClose();
      }}
      labelledBy="bed-dlg-title"
      closedBy={submitting ? "none" : "closerequest"}
    >
      {printer && (
        <>
          <div className="dlg-h">
            <div>
              <div className="field-label">
                {STRINGS.printerCard.bayTitle(bayIndex)} · {printer.profile.name}
              </div>
              <h2 id="bed-dlg-title">{STRINGS.bedModal.title}</h2>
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
                aria-pressed={mode === "remote_camera"}
                onClick={() => {
                  if (mode !== "remote_camera") {
                    setMode("remote_camera");
                    setCheck1(false);
                    setErrorMsg(null);
                  }
                }}
              >
                <Icon name="camera" size="sm" />
                {STRINGS.bedModal.modeCamera}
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

          <div className="stepper">
            <span className={`s ${step === 1 ? "cur" : "done"}`}>
              <span className="n">
                {step === 2 ? <Icon name="check" size="xs" /> : "1"}
              </span>
              {STRINGS.bedModal.step1}
            </span>
            <hr />
            <span className={`s ${step === 2 ? "cur" : ""}`}>
              <span className="n">2</span>
              {STRINGS.bedModal.step2}
            </span>
          </div>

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
                  ) : (
                    <p className="dlg-cam-hint">{STRINGS.bedModal.camHint}</p>
                  )}
                </>
              ) : (
                <div className="state-callout neutral">
                  <h3>{STRINGS.bedModal.localTitle}</h3>
                  <p>{STRINGS.bedModal.localDesc}</p>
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
              autoFocus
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
            <button
              type="button"
              className={`btn ${step === 1 ? "pri" : "acc"}`}
              disabled={
                submitting ||
                (step === 1 ? !check1 || cameraNotReady : !check2)
              }
              onClick={() => void handleNextOrSubmit()}
            >
              {submitting
                ? STRINGS.bedModal.submitting
                : step === 1
                  ? STRINGS.bedModal.next
                  : STRINGS.bedModal.confirm}
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
