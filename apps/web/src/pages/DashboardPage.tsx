import { useMemo, useState } from "react";
import type { PrintJob } from "@lapin/shared";
import type { PrinterWithStatus } from "../api/types.js";
import { BedConfirmModal } from "../components/BedConfirmModal.js";
import { CameraModal } from "../components/CameraModal.js";
import { Icon } from "../components/Icon.js";
import { PrinterCard } from "../components/PrinterCard.js";
import { useHub } from "../context/HubContext.js";
import {
  deriveCardVisualState,
  matchesPrinterFilter,
  type PrinterFilterKey,
} from "../core/printer-view-model.js";
import { Link } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";

export function DashboardPage() {
  const { user, printers, jobs, initialDataLoaded, dataError, refreshAll } =
    useHub();
  const [filter, setFilter] = useState<PrinterFilterKey>("all");
  const [bedModalTarget, setBedModalTarget] = useState<{
    printerId: string;
    bayIndex: string;
  } | null>(null);
  const [camModalTarget, setCamModalTarget] = useState<{
    printerId: string;
    bayIndex: string;
  } | null>(null);

  const latestJobByPrinter = useMemo(() => {
    const map = new Map<string, PrintJob>();
    for (const job of jobs) {
      if (!map.has(job.printerId)) {
        map.set(job.printerId, job);
      }
    }
    return map;
  }, [jobs]);

  const counts = useMemo(() => {
    const c: Record<PrinterFilterKey, number> = {
      all: printers.length,
      printing: 0,
      attention: 0,
      ready: 0,
    };
    for (const item of printers) {
      const vs = deriveCardVisualState(item.profile, item.status);
      if (matchesPrinterFilter(vs, "printing")) c.printing += 1;
      if (matchesPrinterFilter(vs, "attention")) c.attention += 1;
      if (matchesPrinterFilter(vs, "ready")) c.ready += 1;
    }
    return c;
  }, [printers]);

  const visiblePrinters = useMemo(
    () =>
      printers
        .map((item, idx) => ({
          item,
          bayIndex: String(idx + 1).padStart(2, "0"),
          visualState: deriveCardVisualState(item.profile, item.status),
        }))
        .filter(({ visualState }) => matchesPrinterFilter(visualState, filter)),
    [printers, filter],
  );

  const activeBedPrinter: PrinterWithStatus | null = bedModalTarget
    ? printers.find((p) => p.profile.id === bedModalTarget.printerId) ?? null
    : null;
  const activeCamPrinter: PrinterWithStatus | null = camModalTarget
    ? printers.find((p) => p.profile.id === camModalTarget.printerId) ?? null
    : null;

  const filterKeys: PrinterFilterKey[] = [
    "all",
    "printing",
    "attention",
    "ready",
  ];

  return (
    <div className="panel-inner">
      <div className="ph">
        <h1>{STRINGS.dashboard.title}</h1>
        <p>{STRINGS.dashboard.subtitle}</p>
      </div>

      <div className="toolbar">
        <div
          className="seg"
          role="group"
          aria-label={STRINGS.dashboard.filterAria}
        >
          {filterKeys.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {STRINGS.dashboard.filters[key]}
              <span className="cnt">{counts[key]}</span>
            </button>
          ))}
        </div>

        <Link className="btn pri" to={{ name: "upload" }}>
          <Icon name="upload" />
          {STRINGS.dashboard.sendCta}
        </Link>
      </div>

      {!initialDataLoaded && dataError && printers.length === 0 ? (
        <div className="empty-state" role="alert">
          <h2>{STRINGS.dashboard.loadErrorTitle}</h2>
          <p>
            {STRINGS.dashboard.loadErrorDesc} ({dataError})
          </p>
          <button
            type="button"
            className="btn pri sm"
            onClick={() => void refreshAll().catch(() => undefined)}
          >
            <Icon name="refresh" size="sm" />
            {STRINGS.dashboard.retryBtn}
          </button>
        </div>
      ) : !initialDataLoaded && printers.length === 0 ? (
        <div className="empty-state" role="status">
          <p>{STRINGS.dashboard.loadingPrinters}</p>
        </div>
      ) : visiblePrinters.length > 0 ? (
        <div className="grid">
          {visiblePrinters.map(({ item, bayIndex }) => (
            <PrinterCard
              key={item.profile.id}
              printer={item}
              bayIndex={bayIndex}
              latestJob={latestJobByPrinter.get(item.profile.id)}
              onConfirmBed={(p, bay) =>
                setBedModalTarget({ printerId: p.profile.id, bayIndex: bay })
              }
              onExpandCamera={(p, bay) =>
                setCamModalTarget({ printerId: p.profile.id, bayIndex: bay })
              }
            />
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <h2>
            {printers.length === 0
              ? STRINGS.dashboard.emptyAllTitle
              : filter === "all"
                ? STRINGS.dashboard.emptyAllTitle
                : STRINGS.dashboard.emptyByFilter[filter].title}
          </h2>
          <p>
            {printers.length === 0
              ? STRINGS.dashboard.emptyAllDesc
              : filter === "all"
                ? STRINGS.dashboard.emptyAllDesc
                : STRINGS.dashboard.emptyByFilter[filter].desc}
          </p>
          {filter !== "all" && printers.length > 0 && (
            <button
              type="button"
              className="btn sec sm"
              onClick={() => setFilter("all")}
            >
              {STRINGS.dashboard.emptyFilterShowAll}
            </button>
          )}
          {printers.length === 0 && user?.role === "admin" && (
            <Link className="btn pri sm" to={{ name: "admin" }}>
              <Icon name="plus" size="sm" />
              {STRINGS.dashboard.addStripAction}
            </Link>
          )}
        </div>
      )}

      {user?.role === "admin" && (
        <div className="add-strip">
          <div className="add-strip-l">
            <div className="add-ic">
              <Icon name="plus" />
            </div>
            <div>
              <b>{STRINGS.dashboard.addStripTitle}</b>
              <span>{STRINGS.dashboard.addStripDesc}</span>
            </div>
          </div>
          <Link className="btn sec sm" to={{ name: "admin" }}>
            {STRINGS.dashboard.addStripAction}
          </Link>
        </div>
      )}

      <BedConfirmModal
        printer={activeBedPrinter}
        bayIndex={bedModalTarget?.bayIndex ?? "01"}
        lastJob={
          activeBedPrinter
            ? latestJobByPrinter.get(activeBedPrinter.profile.id)
            : undefined
        }
        onClose={() => setBedModalTarget(null)}
      />

      <CameraModal
        printer={activeCamPrinter}
        bayIndex={camModalTarget?.bayIndex ?? "01"}
        onClose={() => setCamModalTarget(null)}
      />
    </div>
  );
}
