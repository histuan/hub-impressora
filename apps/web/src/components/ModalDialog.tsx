import { useEffect, useRef, type ReactNode } from "react";

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  className?: string;
  closedBy?: "any" | "closerequest" | "none";
  children: ReactNode;
}

/**
 * Native modal <dialog> following modern-web-guidance:
 * - Uses showModal() (no role="dialog", no aria-modal, no manual focus trap).
 * - Progressive enhancement for closedby="any" with pointerdown+pointerup coordinate fallback.
 * - Resets dialog.returnValue on close so stale values never leak.
 */
export function ModalDialog({
  open,
  onClose,
  labelledBy,
  className = "",
  closedBy = "any",
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    dialog.setAttribute("closedby", closedBy);

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, closedBy]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = "";
      if (openRef.current) {
        onClose();
      }
    };

    dialog.addEventListener("close", handleClose);

    // Fallback light-dismiss when native closedBy is unavailable (e.g. Safari)
    const needsFallback =
      closedBy === "any" && !("closedBy" in HTMLDialogElement.prototype);
    if (!needsFallback) {
      return () => {
        dialog.removeEventListener("close", handleClose);
      };
    }

    const isOutside = (ev: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };

    let pressedOutside = false;
    const onPointerDown = (ev: PointerEvent) => {
      pressedOutside = isOutside(ev);
    };
    const onPointerUp = (ev: PointerEvent) => {
      if (pressedOutside && isOutside(ev)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointerup", onPointerUp);

    return () => {
      dialog.removeEventListener("close", handleClose);
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, [closedBy, onClose]);

  return (
    <dialog
      ref={dialogRef}
      className={className ? `dlg ${className}` : "dlg"}
      aria-labelledby={labelledBy}
    >
      {open ? children : null}
    </dialog>
  );
}
