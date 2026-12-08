import { STRINGS } from "../strings/pt-br.js";
import { Icon, type IconName } from "./Icon.js";
import { ModalDialog } from "./ModalDialog.js";

export interface ConfirmDangerModalProps {
  open: boolean;
  titleId: string;
  title: string;
  message: string;
  note?: string | null;
  errorMsg?: string | null;
  pending?: boolean;
  confirmLabel?: string;
  pendingLabel?: string;
  confirmIcon?: IconName;
  confirmVariant?: "dan" | "acc" | "pri";
  onClose: () => void;
  onConfirm: () => void;
}

/**
 * Reusable accessible modal for destructive or safety-sensitive actions.
 * Always defaults initial keyboard focus to the safe Cancel action.
 */
export function ConfirmDangerModal({
  open,
  titleId,
  title,
  message,
  note = null,
  errorMsg = null,
  pending = false,
  confirmLabel = STRINGS.admin.actions.delete,
  pendingLabel = STRINGS.admin.actions.saving,
  confirmIcon = "trash",
  confirmVariant = "dan",
  onClose,
  onConfirm,
}: ConfirmDangerModalProps) {
  const confirmClass =
    confirmVariant === "dan" ? "btn dan arm" : `btn ${confirmVariant}`;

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
            {note && (
              <div className="alert-box warn">
                <Icon name="alert" size="sm" />
                <span>{note}</span>
              </div>
            )}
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
              className={confirmClass}
              disabled={pending}
              onClick={onConfirm}
            >
              <Icon name={confirmIcon} size="sm" />
              {pending ? pendingLabel : confirmLabel}
            </button>
          </div>
        </>
      )}
    </ModalDialog>
  );
}
