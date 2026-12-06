import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";
import { ModalDialog } from "./ModalDialog.js";

export interface ConfirmDangerModalProps {
  open: boolean;
  titleId: string;
  title: string;
  message: string;
  errorMsg?: string | null;
  pending?: boolean;
  confirmLabel?: string;
  onClose: () => void;
  onConfirm: () => void;
}

/**
 * Reusable accessible modal for destructive admin actions.
 * Always defaults initial keyboard focus to the safe Cancel action.
 */
export function ConfirmDangerModal({
  open,
  titleId,
  title,
  message,
  errorMsg = null,
  pending = false,
  confirmLabel = STRINGS.admin.actions.delete,
  onClose,
  onConfirm,
}: ConfirmDangerModalProps) {
  return (
    <ModalDialog
      open={open}
      onClose={() => {
        if (!pending) onClose();
      }}
      labelledBy={titleId}
      closedBy={pending ? "none" : "closerequest"}
    >
      {open && (
        <>
          <div className="dlg-h">
            <div>
              <h2 id={titleId}>{title}</h2>
            </div>
            <button
              type="button"
              className="x"
              disabled={pending}
              onClick={onClose}
              aria-label={STRINGS.admin.actions.cancel}
            >
              <Icon name="x" />
            </button>
          </div>
          <div className="dlg-b">
            <p>{message}</p>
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
              {STRINGS.admin.actions.cancel}
            </button>
            <button
              type="button"
              className="btn dan arm"
              disabled={pending}
              onClick={onConfirm}
            >
              <Icon name="trash" size="sm" />
              {pending ? STRINGS.admin.actions.saving : confirmLabel}
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
