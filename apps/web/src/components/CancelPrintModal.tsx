import type { PrintJob } from "@lapin/shared";
import type { PrinterWithStatus } from "../api/types.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";
import { ModalDialog } from "./ModalDialog.js";

export interface CancelPrintModalProps {
  printer: PrinterWithStatus | null;
  bayIndex: string;
  activeJob?: PrintJob | undefined;
  pending: boolean;
  errorMsg?: string | null;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export function CancelPrintModal({
  printer,
  bayIndex,
  activeJob,
  pending,
  errorMsg,
  onClose,
  onConfirm,
}: CancelPrintModalProps) {
  const filename =
    printer?.status.currentFilename ?? activeJob?.filename ?? STRINGS.printerCard.noActiveJob;

  return (
    <ModalDialog
      open={printer !== null}
      onClose={() => {
        if (!pending) onClose();
      }}
      labelledBy="cancel-print-title"
      closedBy={pending ? "none" : "closerequest"}
    >
      {printer && (
        <>
          <div className="dlg-h">
            <div>
              <h2 id="cancel-print-title">{STRINGS.cancelModal.title}</h2>
              <p className="dlg-sub">
                {STRINGS.printerCard.bayTitle(bayIndex)} · {printer.profile.name}
              </p>
            </div>
            <button
              type="button"
              className="x"
              disabled={pending}
              onClick={onClose}
              aria-label={STRINGS.cancelModal.closeAria}
            >
              <Icon name="x" />
            </button>
          </div>

          <div className="dlg-b">
            <div className="sum">
              <div>
                <span>{STRINGS.bedModal.summaryPrinter}</span>
                <b>{printer.profile.name}</b>
              </div>
              <div>
                <span>{STRINGS.cancelModal.fileLabel}</span>
                <b className="mono">{filename}</b>
              </div>
              {activeJob && (
                <div>
                  <span>{STRINGS.cancelModal.authorLabel}</span>
                  <b>{activeJob.userDisplayName}</b>
                </div>
              )}
            </div>

            <div className="alert-box warn" role="note">
              <Icon name="alert" size="sm" />
              <span>{STRINGS.cancelModal.safetyNote}</span>
            </div>

            {errorMsg && (
              <div className="alert-box err" role="alert">
                <Icon name="alert" size="sm" />
                <span>{errorMsg}</span>
              </div>
            )}
          </div>

          <div className="dlg-f">
            <button
              type="button"
              className="btn sec"
              data-autofocus="true"
              disabled={pending}
              onClick={onClose}
            >
              {STRINGS.cancelModal.keepBtn}
            </button>
            <button
              type="button"
              className="btn dan arm"
              disabled={pending}
              onClick={() => void onConfirm()}
            >
              <Icon name="stop" size="sm" />
              {pending
                ? STRINGS.cancelModal.cancelingBtn
                : STRINGS.cancelModal.confirmBtn}
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
