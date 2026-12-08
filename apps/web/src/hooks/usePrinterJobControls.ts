import { useEffect, useRef, useState } from "react";
import { HubApiError } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { STRINGS } from "../strings/pt-br.js";

export interface UsePrinterJobControlsOptions {
  printerId: string | undefined;
  busy: boolean;
  isPaused: boolean;
  onAfterAction?: () => void;
}

export interface PrinterJobControls {
  actionPending: boolean;
  pauseResumePending: boolean;
  cancelPending: boolean;
  cancelModalOpen: boolean;
  cancelError: string | null;
  handlePauseResume: () => Promise<void>;
  openCancelModal: () => void;
  closeCancelModal: () => void;
  handleConfirmCancel: () => Promise<void>;
}

/**
 * Shared pause/resume/cancel state machine with synchronous double-submit locks.
 * Cancel uses an independent lock so an emergency cancel can always preempt a slow
 * pause or resume (e.g. Marlin M190/M109 reheat), and critical cancel failures always
 * surface a persistent toast even if live telemetry closes the modal.
 */
export function usePrinterJobControls({
  printerId,
  busy,
  isPaused,
  onAfterAction,
}: UsePrinterJobControlsOptions): PrinterJobControls {
  const { pausePrinter, resumePrinter, cancelPrinter, showToast } = useHub();
  const [pauseResumePending, setPauseResumePending] = useState(false);
  const [cancelPending, setCancelPending] = useState(false);
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const pauseResumePendingRef = useRef(false);
  const cancelPendingRef = useRef(false);
  const cancelGenRef = useRef(0);
  const mountedRef = useRef(true);
  const currentPrinterIdRef = useRef(printerId);
  currentPrinterIdRef.current = printerId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCancelModalOpen(false);
    setCancelError(null);
  }, [printerId]);

  useEffect(() => {
    if (!busy && cancelModalOpen) {
      setCancelModalOpen(false);
      setCancelError(null);
    }
  }, [busy, cancelModalOpen]);

  const handlePauseResume = async () => {
    const targetId = printerId;
    if (!targetId || pauseResumePendingRef.current || cancelPendingRef.current) return;
    pauseResumePendingRef.current = true;
    const cancelGen = cancelGenRef.current;
    setPauseResumePending(true);
    try {
      if (isPaused) {
        await resumePrinter(targetId);
      } else {
        await pausePrinter(targetId);
      }
      if (
        mountedRef.current &&
        currentPrinterIdRef.current === targetId &&
        cancelGen === cancelGenRef.current
      ) {
        onAfterAction?.();
      }
    } catch (err) {
      if (
        cancelGen === cancelGenRef.current &&
        !(err instanceof HubApiError && err.statusCode === 401)
      ) {
        showToast(
          err instanceof HubApiError ? err.userMessage : STRINGS.errors.ADAPTER_ERROR,
          "err",
        );
      }
    } finally {
      pauseResumePendingRef.current = false;
      if (mountedRef.current) {
        setPauseResumePending(false);
      }
    }
  };

  const openCancelModal = () => {
    setCancelError(null);
    setCancelModalOpen(true);
  };

  const closeCancelModal = () => {
    setCancelModalOpen(false);
    setCancelError(null);
  };

  const handleConfirmCancel = async () => {
    const targetId = printerId;
    if (!targetId || cancelPendingRef.current) return;
    cancelPendingRef.current = true;
    cancelGenRef.current += 1;
    setCancelPending(true);
    setCancelError(null);
    try {
      await cancelPrinter(targetId);
      if (mountedRef.current && currentPrinterIdRef.current === targetId) {
        setCancelModalOpen(false);
        onAfterAction?.();
      }
    } catch (err) {
      const msg =
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.ADAPTER_ERROR;
      const isUnconfirmedCancel =
        err instanceof HubApiError &&
        err.code === "ADAPTER_ERROR" &&
        typeof err.details?.["reason"] === "string" &&
        err.details["reason"].includes("MARLIN_CANCEL_UNCONFIRMED");
      if (mountedRef.current && currentPrinterIdRef.current === targetId) {
        setCancelError(msg);
      }
      // Always surface a toast (unless session expired) because a live `state: "error"`
      // WS event can close CancelPrintModal (busy -> false) while the 502 arrives.
      if (!(err instanceof HubApiError && err.statusCode === 401)) {
        showToast(msg, "err", isUnconfirmedCancel ? 12000 : 7500);
      }
    } finally {
      cancelPendingRef.current = false;
      if (mountedRef.current) {
        setCancelPending(false);
      }
    }
  };

  return {
    actionPending: pauseResumePending || cancelPending,
    pauseResumePending,
    cancelPending,
    cancelModalOpen,
    cancelError,
    handlePauseResume,
    openCancelModal,
    closeCancelModal,
    handleConfirmCancel,
  };
}
