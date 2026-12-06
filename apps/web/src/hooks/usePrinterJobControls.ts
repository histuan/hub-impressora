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
  cancelModalOpen: boolean;
  cancelError: string | null;
  handlePauseResume: () => Promise<void>;
  openCancelModal: () => void;
  closeCancelModal: () => void;
  handleConfirmCancel: () => Promise<void>;
}

/**
 * Shared pause/resume/cancel state machine with synchronous double-submit lock
 * and automatic modal teardown if the active job finishes in the background.
 */
export function usePrinterJobControls({
  printerId,
  busy,
  isPaused,
  onAfterAction,
}: UsePrinterJobControlsOptions): PrinterJobControls {
  const { pausePrinter, resumePrinter, cancelPrinter, showToast } = useHub();
  const [actionPending, setActionPending] = useState(false);
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const actionPendingRef = useRef(false);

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
    if (!printerId || actionPendingRef.current) return;
    actionPendingRef.current = true;
    setActionPending(true);
    try {
      if (isPaused) {
        await resumePrinter(printerId);
      } else {
        await pausePrinter(printerId);
      }
      onAfterAction?.();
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

  const openCancelModal = () => {
    setCancelError(null);
    setCancelModalOpen(true);
  };

  const closeCancelModal = () => {
    setCancelModalOpen(false);
    setCancelError(null);
  };

  const handleConfirmCancel = async () => {
    if (!printerId || actionPendingRef.current) return;
    actionPendingRef.current = true;
    setActionPending(true);
    setCancelError(null);
    try {
      await cancelPrinter(printerId);
      setCancelModalOpen(false);
      onAfterAction?.();
    } catch (err) {
      setCancelError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.ADAPTER_ERROR,
      );
    } finally {
      actionPendingRef.current = false;
      setActionPending(false);
    }
  };

  return {
    actionPending,
    cancelModalOpen,
    cancelError,
    handlePauseResume,
    openCancelModal,
    closeCancelModal,
    handleConfirmCancel,
  };
}
