import { useEffect, useMemo, useState } from "react";
import { isAdminRole, type PrintJob } from "@lapin/shared";
import type { PrinterWithStatus } from "../api/types.js";
import { BedConfirmModal } from "../components/BedConfirmModal.js";
import { CameraModal } from "../components/CameraModal.js";
import { Icon } from "../components/Icon.js";
import { PrinterCard } from "../components/PrinterCard.js";
import { PrinterSearchBox } from "../components/PrinterSearchBox.js";
import { LoadErrorState } from "../components/StateFeedback.js";
import { useHub } from "../context/HubContext.js";
import {
  buildPrinterSuggestions,
  deriveCardVisualState,
  isFleetSearchEnabled,
  matchesPrinterFilter,
  matchesPrinterSearch,
  PRINTER_SORT_KEYS,
  sortDashboardPrinters,
  type PrinterFilterKey,
  type PrinterSortKey,
  type PrinterSuggestionItem,
} from "../core/printer-view-model.js";
import { Link } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";

export function DashboardPage() {
  const {
    user,
    printers,
    jobs,
    queueSnapshot,
    queueLoaded,
    queueLoading,
    queueError,
    queueDrawerOpen,
    bedClockMs,
    openQueueDrawer,
    refreshQueue,
    initialDataLoaded,
    dataError,
    refreshAll,
  } = useHub();
  const [filter, setFilter] = useState<PrinterFilterKey>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedPrinterId, setSelectedPrinterId] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<PrinterSortKey>("bay");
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
      const vs = deriveCardVisualState(item.profile, item.status, bedClockMs);
      if (matchesPrinterFilter(vs, "printing")) c.printing += 1;
      if (matchesPrinterFilter(vs, "attention")) c.attention += 1;
      if (matchesPrinterFilter(vs, "ready")) c.ready += 1;
    }
    return c;
  }, [printers, bedClockMs]);

  const fleetSearchActive = isFleetSearchEnabled(printers.length);

  const printersById = useMemo(() => {
    const map = new Map<string, PrinterWithStatus>();
    for (const item of printers) {
      map.set(item.profile.id, item);
    }
    return map;
  }, [printers]);

  // Clear hidden search/selection state whenever fleet drops below threshold
  useEffect(() => {
    if (!fleetSearchActive) {
      setSearchQuery("");
      setSelectedPrinterId(null);
      setSortKey("bay");
    }
  }, [fleetSearchActive]);

  // Clear selectedPrinterId if that printer was deleted via Admin/WS
  const effectiveSelectedPrinterId =
    selectedPrinterId && printersById.has(selectedPrinterId)
      ? selectedPrinterId
      : null;

  useEffect(() => {
    if (selectedPrinterId && !printersById.has(selectedPrinterId)) {
      setSelectedPrinterId(null);
    }
  }, [selectedPrinterId, printersById]);

  const searchSuggestions = useMemo(
    () =>
      fleetSearchActive
        ? buildPrinterSuggestions(
            printers,
            latestJobByPrinter,
            searchQuery,
            undefined,
            bedClockMs,
          )
        : [],
    [fleetSearchActive, printers, latestJobByPrinter, searchQuery, bedClockMs],
  );

  const handleSearchChange = (nextValue: string) => {
    setSearchQuery(nextValue);
    setSelectedPrinterId(null);
  };

  const handleSelectSuggestion = (suggestion: PrinterSuggestionItem) => {
    setSearchQuery(suggestion.name);
    setSelectedPrinterId(suggestion.printerId);
    if (!matchesPrinterFilter(suggestion.visualState, filter)) {
      setFilter("all");
    }
  };

  const visiblePrinters = useMemo(() => {
    const filtered = printers
      .map((item, idx) => ({
        item,
        bayIndex: String(idx + 1).padStart(2, "0"),
        visualState: deriveCardVisualState(item.profile, item.status, bedClockMs),
      }))
      .filter(({ item, bayIndex, visualState }) => {
        if (!matchesPrinterFilter(visualState, filter)) {
          return false;
        }
        if (!fleetSearchActive) {
          return true;
        }
        if (effectiveSelectedPrinterId) {
          return item.profile.id === effectiveSelectedPrinterId;
        }
        return matchesPrinterSearch(
          item.profile,
          item.status,
          bayIndex,
          latestJobByPrinter.get(item.profile.id),
          searchQuery,
        );
      });

    return fleetSearchActive
      ? sortDashboardPrinters(filtered, sortKey)
      : filtered;
  }, [
    printers,
    filter,
    fleetSearchActive,
    effectiveSelectedPrinterId,
    latestJobByPrinter,
    searchQuery,
    sortKey,
    bedClockMs,
  ]);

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
  const kpiDotClass: Record<PrinterFilterKey, string> = {
    all: "kpi-dot",
    printing: "kpi-dot run",
    attention: "kpi-dot warn",
    ready: "kpi-dot ok",
  };
  const hasActiveSearch = fleetSearchActive && searchQuery.trim().length > 0;

  return (
    <div className="panel-inner">
      <div className="ph ph-dashboard">
        <div className="ph-row">
          <div className="ph-head-copy">
            <h1>{STRINGS.dashboard.title}</h1>
            <p>{STRINGS.dashboard.subtitle}</p>
          </div>
          <div className="ph-head-acts">
            <button
              type="button"
              className="btn sec"
              aria-controls="queue-drawer"
              aria-expanded={queueDrawerOpen}
              title={
                queueError !== null
                  ? queueLoaded
                    ? STRINGS.queue.staleBannerTitle
                    : STRINGS.queue.errorSub
                  : undefined
              }
              onClick={() => openQueueDrawer()}
            >
              <Icon name="list" size="sm" />
              <span>{STRINGS.dashboard.openQueueBtn}</span>
              {queueError !== null ? (
                <span
                  className="count-tag err"
                  aria-label={
                    queueLoaded
                      ? STRINGS.queue.staleBannerTitle
                      : STRINGS.queue.errorSub
                  }
                >
                  !
                </span>
              ) : !queueLoaded && queueLoading ? (
                <span className="count-tag" aria-label={STRINGS.queue.loadingSub}>
                  …
                </span>
              ) : (
                <span className="count-tag">{queueSnapshot.items.length}</span>
              )}
            </button>
            <Link className="btn pri ph-cta" to={{ name: "upload" }}>
              <Icon name="upload" size="sm" />
              <span className="ph-cta-full">{STRINGS.dashboard.sendCta}</span>
              <span className="ph-cta-short">{STRINGS.nav.uploadShort}</span>
            </Link>
          </div>
        </div>
      </div>

      <button
        type="button"
        className="edge-tab"
        aria-controls="queue-drawer"
        aria-expanded={queueDrawerOpen}
        aria-label={
          queueError !== null
            ? queueLoaded
              ? STRINGS.dashboard.edgeQueueStaleAria(queueSnapshot.items.length)
              : STRINGS.queue.errorSub
            : STRINGS.dashboard.edgeQueueAria(queueSnapshot.items.length)
        }
        onClick={() => openQueueDrawer()}
      >
        <Icon name="chevron-left" size="sm" />
        <span className="edge-tab-label">{STRINGS.dashboard.edgeQueueLabel}</span>
        {queueError !== null ? (
          <span className="count-tag err" aria-hidden="true">
            !
          </span>
        ) : !queueLoaded && queueLoading ? (
          <span className="count-tag" aria-hidden="true">
            …
          </span>
        ) : (
          <span className="count-tag">{queueSnapshot.items.length}</span>
        )}
      </button>

      {queueError !== null && (initialDataLoaded || printers.length > 0) && (
        <div className="dash-queue-alert" role="alert">
          <div className="dash-queue-alert-copy">
            <Icon name="alert" size="sm" />
            <div>
              <strong>
                {queueLoaded
                  ? STRINGS.queue.staleBannerTitle
                  : STRINGS.queue.errorTitle}
              </strong>
              <span>
                {queueLoaded
                  ? STRINGS.queue.staleBannerBlockedDesc(queueError)
                  : STRINGS.queue.errorBlockedDesc(queueError)}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="btn sec sm"
            disabled={queueLoading}
            onClick={() => void refreshQueue()}
          >
            <Icon name="refresh" size="sm" />
            {STRINGS.queue.errorRetryBtn}
          </button>
        </div>
      )}

      <div
        className="kpi-strip"
        role="group"
        aria-label={STRINGS.dashboard.filterAria}
      >
        {filterKeys.map((key) => (
          <button
            key={key}
            type="button"
            className={`kpi-btn${counts[key] === 0 ? " is-zero" : ""}`}
            aria-pressed={filter === key}
            onClick={() => {
              setFilter(key);
              setSelectedPrinterId(null);
            }}
          >
            <span className="kpi-meta">
              <span className={kpiDotClass[key]} aria-hidden="true" />
              <span className="kpi-lbl">{STRINGS.dashboard.filters[key]}</span>
            </span>
            <span className="kpi-val">{counts[key]}</span>
          </button>
        ))}
      </div>

      {fleetSearchActive && (
        <div
          className="fleet-tools"
          role="search"
          aria-label={STRINGS.dashboard.fleetToolsAria}
        >
          <PrinterSearchBox
            value={searchQuery}
            suggestions={searchSuggestions}
            printersById={printersById}
            nowMs={bedClockMs}
            onChange={handleSearchChange}
            onSelectSuggestion={handleSelectSuggestion}
          />
          <div className="fleet-tools-r">
            <span className="fleet-result-count">
              {STRINGS.dashboard.resultCount(
                visiblePrinters.length,
                printers.length,
              )}
            </span>
            <select
              className="filter-select"
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as PrinterSortKey)}
              aria-label={STRINGS.dashboard.sortAria}
            >
              {PRINTER_SORT_KEYS.map((key) => (
                <option key={key} value={key}>
                  {STRINGS.dashboard.sortOptions[key]}
                </option>
              ))}
            </select>
          </div>
        </div>
      )}

      {!initialDataLoaded && dataError && printers.length === 0 ? (
        <LoadErrorState
          errorDetail={dataError}
          onRetry={() => void refreshAll().catch(() => undefined)}
        />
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
              : hasActiveSearch
                ? STRINGS.dashboard.emptySearchTitle
                : filter === "all"
                  ? STRINGS.dashboard.emptyAllTitle
                  : STRINGS.dashboard.emptyByFilter[filter].title}
          </h2>
          <p>
            {printers.length === 0
              ? STRINGS.dashboard.emptyAllDesc
              : hasActiveSearch
                ? STRINGS.dashboard.emptySearchDesc
                : filter === "all"
                  ? STRINGS.dashboard.emptyAllDesc
                  : STRINGS.dashboard.emptyByFilter[filter].desc}
          </p>
          {(filter !== "all" || hasActiveSearch) && printers.length > 0 && (
            <button
              type="button"
              className="btn sec sm"
              onClick={() => {
                setFilter("all");
                setSearchQuery("");
                setSelectedPrinterId(null);
                setSortKey("bay");
              }}
            >
              {hasActiveSearch
                ? STRINGS.dashboard.emptySearchClear
                : STRINGS.dashboard.emptyFilterShowAll}
            </button>
          )}
          {printers.length === 0 && isAdminRole(user?.role) && (
            <Link className="btn pri sm" to={{ name: "admin" }}>
              <Icon name="plus" size="sm" />
              {STRINGS.dashboard.addStripAction}
            </Link>
          )}
        </div>
      )}

      {isAdminRole(user?.role) && printers.length > 0 && (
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
