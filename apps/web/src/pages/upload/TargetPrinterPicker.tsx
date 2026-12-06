import { useRef, type KeyboardEvent } from "react";
import type {
  PrinterWithStatus,
  ValidateUploadResponse,
} from "../../api/types.js";
import { STRINGS } from "../../strings/pt-br.js";
import { getTargetPrinterHint } from "./upload-view-model.js";

export interface TargetPrinterPickerProps {
  printers: PrinterWithStatus[];
  selectedPrinterId: string;
  validationResult: ValidateUploadResponse | null;
  disabled: boolean;
  onSelect: (printerId: string) => void;
}

export function TargetPrinterPicker({
  printers,
  selectedPrinterId,
  validationResult,
  disabled,
  onSelect,
}: TargetPrinterPickerProps) {
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const targetIndex = printers.findIndex(
    (p) => p.profile.id === selectedPrinterId,
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (printers.length <= 1 || disabled) return;
    const delta =
      e.key === "ArrowDown" || e.key === "ArrowRight"
        ? 1
        : e.key === "ArrowUp" || e.key === "ArrowLeft"
          ? -1
          : 0;
    if (!delta) return;
    e.preventDefault();
    const nextIdx = (targetIndex + delta + printers.length) % printers.length;
    const nextPrinter = printers[nextIdx];
    if (nextPrinter) {
      onSelect(nextPrinter.profile.id);
      radioRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <div className="step">
      <h2>{STRINGS.upload.step2Heading}</h2>
      <div
        role="radiogroup"
        aria-label={STRINGS.upload.targetAria}
        onKeyDown={handleKeyDown}
      >
        {printers.map((item, idx) => {
          const selected = item.profile.id === selectedPrinterId;
          const hint = getTargetPrinterHint(item);
          const selectedTag =
            selected && validationResult
              ? !validationResult.validation.ok
                ? { cls: "err", label: STRINGS.upload.matchTags.incompatible }
                : validationResult.validation.requiresConfirmation
                  ? { cls: "warn", label: STRINGS.upload.matchTags.warning }
                  : hint.cls === "st-ok"
                    ? { cls: "ok", label: STRINGS.upload.matchTags.compatible }
                    : hint.tag
              : hint.tag;

          return (
            <button
              key={item.profile.id}
              ref={(el) => {
                radioRefs.current[idx] = el;
              }}
              type="button"
              className="opt"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              tabIndex={selected ? 0 : -1}
              onClick={() => onSelect(item.profile.id)}
            >
              <span className="radio" />
              <span className="grow">
                <span className="opt-top">
                  <b>{item.profile.name}</b>
                  <span className={`match-tag ${selectedTag.cls}`}>
                    {selectedTag.label}
                  </span>
                </span>
                <small>
                  {STRINGS.upload.targetBedLimits(
                    item.profile.bedX,
                    item.profile.bedY,
                    item.profile.bedZ,
                    item.profile.maxNozzleTemp,
                  )}
                </small>
                <small className={hint.cls}>{hint.text}</small>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
