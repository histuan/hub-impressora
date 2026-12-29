import { useMemo, useRef, type KeyboardEvent } from "react";
import type {
  GcodeMultiAnalyzeResponse,
  GcodePrinterMatch,
  QueueSnapshotResponse,
} from "@lapin/shared";
import type { PrinterWithStatus } from "../../api/types.js";
import { STRINGS } from "../../strings/pt-br.js";
import {
  getTargetPrinterHint,
  resolveLivePrinterAvailability,
  withoutOutdatedResult,
} from "./upload-view-model.js";

export interface TargetPrinterPickerProps {
  printers: PrinterWithStatus[];
  selectedPrinterId: string;
  analysis: GcodeMultiAnalyzeResponse | null;
  /** Printers that changed after the analysis, so its result does not count for them. */
  outdatedPrinterIds: ReadonlySet<string>;
  queueSnapshot: QueueSnapshotResponse | null;
  nowMs: number;
  disabled: boolean;
  onSelect: (printerId: string) => void;
}

interface OrderedPrinterOption {
  item: PrinterWithStatus;
  match: GcodePrinterMatch | undefined;
  primary: boolean;
}

export function TargetPrinterPicker({
  printers,
  selectedPrinterId,
  analysis,
  outdatedPrinterIds,
  queueSnapshot,
  nowMs,
  disabled,
  onSelect,
}: TargetPrinterPickerProps) {
  const radioRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const { primaryOptions, collapsedOptions, flatOrder } = useMemo(() => {
    const byId = new Map(printers.map((p) => [p.profile.id, p]));
    const ordered: OrderedPrinterOption[] = [];

    if (analysis) {
      const seen = new Set<string>();
      for (const analyzed of analysis.matches) {
        const item = byId.get(analyzed.printerId);
        if (!item) continue;
        seen.add(analyzed.printerId);
        const match = withoutOutdatedResult(
          analyzed,
          outdatedPrinterIds.has(analyzed.printerId),
        );
        const live = resolveLivePrinterAvailability(
          item,
          match,
          queueSnapshot,
          nowMs,
        );
        const isPrimary =
          match.compatible &&
          live.availability !== "offline" &&
          live.availability !== "error" &&
          live.availability !== "maintenance";
        ordered.push({ item, match, primary: isPrimary });
      }
      for (const item of printers) {
        if (!seen.has(item.profile.id)) {
          ordered.push({ item, match: undefined, primary: true });
        }
      }
    } else {
      for (const item of printers) {
        ordered.push({ item, match: undefined, primary: true });
      }
    }

    const primary = ordered.filter((o) => o.primary);
    const collapsed = ordered.filter((o) => !o.primary);
    // If nothing is primary (e.g. all incompatible or offline), keep everything visible
    if (primary.length === 0) {
      return {
        primaryOptions: ordered,
        collapsedOptions: [] as OrderedPrinterOption[],
        flatOrder: ordered,
      };
    }
    return {
      primaryOptions: primary,
      collapsedOptions: collapsed,
      flatOrder: [...primary, ...collapsed],
    };
  }, [printers, analysis, outdatedPrinterIds, queueSnapshot, nowMs]);

  const selectedInCollapsed = collapsedOptions.some(
    (o) => o.item.profile.id === selectedPrinterId,
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (flatOrder.length <= 1 || disabled) return;
    const delta =
      e.key === "ArrowDown" || e.key === "ArrowRight"
        ? 1
        : e.key === "ArrowUp" || e.key === "ArrowLeft"
          ? -1
          : 0;
    if (!delta) return;
    e.preventDefault();
    const curIdx = flatOrder.findIndex(
      (o) => o.item.profile.id === selectedPrinterId,
    );
    const nextIdx =
      ((curIdx < 0 ? 0 : curIdx) + delta + flatOrder.length) % flatOrder.length;
    const nextOpt = flatOrder[nextIdx];
    if (nextOpt) {
      onSelect(nextOpt.item.profile.id);
      radioRefs.current.get(nextOpt.item.profile.id)?.focus();
    }
  };

  const renderOption = (opt: OrderedPrinterOption) => {
    const { item, match } = opt;
    const selected = item.profile.id === selectedPrinterId;
    const hint = getTargetPrinterHint(
      item,
      nowMs,
      match,
      queueSnapshot,
      outdatedPrinterIds.has(item.profile.id),
    );

    return (
      <button
        key={item.profile.id}
        ref={(el) => {
          radioRefs.current.set(item.profile.id, el);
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
            <span className={`match-tag ${hint.tag.cls}`}>
              {hint.tag.label}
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
  };

  return (
    <div className="step">
      <h2>{STRINGS.upload.step2Heading}</h2>
      <div
        role="radiogroup"
        aria-label={STRINGS.upload.targetAria}
        onKeyDown={handleKeyDown}
      >
        {primaryOptions.map(renderOption)}

        {collapsedOptions.length > 0 && (
          <details
            className="up-incompat-details"
            open={selectedInCollapsed || undefined}
          >
            <summary>
              {STRINGS.upload.incompatibleToggle(collapsedOptions.length)}
            </summary>
            <div className="up-incompat-list">
              {collapsedOptions.map(renderOption)}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
