import { useEffect, useRef, useState } from "react";
import type { PrinterWithStatus } from "../../api/types.js";

/** What holds for one printer only: what the person accepted for it and what the Hub said about it. */
export interface UploadTargetState {
  confirmWarnings: boolean;
  overrideQueue: boolean;
  duplicateConflict: boolean;
  allowDuplicate: boolean;
  bedExpired: boolean;
  bedModalOpen: boolean;
}

export interface UploadTarget extends UploadTargetState {
  printerId: string;
}

function newTarget(printerId: string): UploadTarget {
  return {
    printerId,
    confirmWarnings: false,
    overrideQueue: false,
    duplicateConflict: false,
    allowDuplicate: false,
    bedExpired: false,
    bedModalOpen: false,
  };
}

/**
 * The printer that the picked file goes to. The person, the page address, the analysis and the
 * removal of a printer can all change it, and each change starts over: nothing accepted for one
 * printer is ever sent to another.
 */
export function useUploadTarget({
  printers,
  preselectPrinterId,
  onPrinterChange,
}: {
  printers: readonly PrinterWithStatus[];
  preselectPrinterId: string | undefined;
  onPrinterChange: () => void;
}) {
  const [target, setTarget] = useState(() => newTarget(preselectPrinterId ?? ""));
  /** The printer asked for last, which may not be on screen yet. */
  const printerIdRef = useRef(target.printerId);
  const appliedPreselectRef = useRef<string | undefined>(undefined);
  const pinnedByPersonRef = useRef(Boolean(preselectPrinterId));

  const startOver = (printerId: string) => {
    printerIdRef.current = printerId;
    setTarget(newTarget(printerId));
    onPrinterChange();
  };

  // Apply URL preselection once per distinct preselectPrinterId once printers are loaded
  useEffect(() => {
    if (
      preselectPrinterId &&
      appliedPreselectRef.current !== preselectPrinterId &&
      printers.some((p) => p.profile.id === preselectPrinterId)
    ) {
      appliedPreselectRef.current = preselectPrinterId;
      pinnedByPersonRef.current = true;
      if (printerIdRef.current !== preselectPrinterId) startOver(preselectPrinterId);
    }
  }, [printers, preselectPrinterId]);

  // Fallback to first printer if current selection is empty or was deleted
  useEffect(() => {
    if (
      printers.length > 0 &&
      !printers.some((p) => p.profile.id === printerIdRef.current)
    ) {
      startOver(printers[0]!.profile.id);
    }
  }, [printers, target.printerId]);

  const { printerId } = target;
  return {
    target,
    selectPrinter: (id: string) => {
      pinnedByPersonRef.current = true;
      startOver(id);
    },
    /** Follows the analysis, unless the person chose a printer. Returns the printer that stays. */
    followRecommendation: (recommendedId: string | null) => {
      const pinned = pinnedByPersonRef.current;
      if (!pinned && recommendedId && recommendedId !== printerIdRef.current) {
        startOver(recommendedId);
      }
      return { printerId: printerIdRef.current, pinned };
    },
    /** Changes the printer of this render only, so a late answer never reaches the next one. */
    updateTarget: (changes: Partial<UploadTargetState>) =>
      setTarget((current) =>
        current.printerId === printerId ? { ...current, ...changes } : current,
      ),
    resetTarget: () => setTarget((current) => newTarget(current.printerId)),
  };
}
