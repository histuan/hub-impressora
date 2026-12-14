import { useEffect, useMemo, useRef, useState } from "react";
import { isAdminRole, type PrintJob } from "@lapin/shared";
import { HubApiError } from "../api/types.js";
import { ConfirmDangerModal } from "../components/ConfirmDangerModal.js";
import { Icon } from "../components/Icon.js";
import { JobThumbnail } from "../components/JobThumbnail.js";
import { TableErrorRow, TableStatusRow } from "../components/StateFeedback.js";
import { useHub } from "../context/HubContext.js";
import {
  formatDuration,
  formatRelativeDateTime,
  getInitials,
} from "../core/formatters.js";
import { Link } from "../lib/router.js";
import { formatErrorCodeString, STRINGS } from "../strings/pt-br.js";

type HistoryStatusFilter = "all" | "active" | "completed" | "issues";

export function HistoryPage() {
  const {
    user,
    printers,
    jobs,
    initialDataLoaded,
    dataError,
    refreshAll,
    enqueueFromJob,
    openQueueDrawer,
    showToast,
  } = useHub();
  const [statusFilter, setStatusFilter] = useState<HistoryStatusFilter>("all");
  const [printerFilter, setPrinterFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [requeueTarget, setRequeueTarget] = useState<PrintJob | null>(null);
  const [requeuePending, setRequeuePending] = useState(false);
  const [requeueError, setRequeueError] = useState<string | null>(null);
  const requeuePendingRef = useRef(false);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const handleConfirmRequeue = async () => {
    if (!requeueTarget || requeuePendingRef.current) return;
    requeuePendingRef.current = true;
    setRequeuePending(true);
    setRequeueError(null);
    try {
      const created = await enqueueFromJob(requeueTarget.id);
      const model = created[0]?.targetModel ?? null;
      showToast(STRINGS.printerDetail.requeueSuccessToast(requeueTarget.filename));
      setRequeueTarget(null);
      if (model) {
        openQueueDrawer(model);
      }
    } catch (err) {
      setRequeueError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
    } finally {
      requeuePendingRef.current = false;
      setRequeuePending(false);
    }
  };

  // Accessible modifier keyboard shortcuts: Alt+/ or Ctrl+K focuses search, Esc clears query
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) {
        return;
      }
      const el = document.activeElement;
      if (el === searchRef.current && e.key === "Escape" && query) {
        e.preventDefault();
        setQuery("");
        return;
      }
      if (
        (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "/") ||
        ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k")
      ) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [query]);

  const printerById = useMemo(
    () => new Map(printers.map((p) => [p.profile.id, p])),
    [printers],
  );

  // If the selected printer was deleted via WebSocket, fall back cleanly to "all"
  const effectivePrinterFilter =
    printerFilter === "all" || printerById.has(printerFilter)
      ? printerFilter
      : "all";

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return jobs.filter((job) => {
      if (
        effectivePrinterFilter !== "all" &&
        job.printerId !== effectivePrinterFilter
      ) {
        return false;
      }
      if (statusFilter === "active") {
        if (
          job.state !== "queued" &&
          job.state !== "starting" &&
          job.state !== "printing" &&
          job.state !== "paused"
        ) {
          return false;
        }
      } else if (statusFilter === "completed") {
        if (job.state !== "completed") return false;
      } else if (statusFilter === "issues") {
        if (job.state !== "failed" && job.state !== "canceled") return false;
      }
      if (!q) return true;
      const printerName =
        printerById.get(job.printerId)?.profile.name ??
        job.printerName ??
        job.printerId;
      return (
        job.filename.toLowerCase().includes(q) ||
        job.userDisplayName.toLowerCase().includes(q) ||
        printerName.toLowerCase().includes(q)
      );
    });
  }, [jobs, statusFilter, effectivePrinterFilter, query, printerById]);

  const completedCount = filtered.filter((j) => j.state === "completed").length;
  const issueCount = filtered.filter(
    (j) => j.state === "failed" || j.state === "canceled",
  ).length;

  const computeJobDuration = (job: PrintJob): string => {
    if (job.startedAt && job.finishedAt) {
      const diffSec = Math.max(
        0,
        (Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000,
      );
      return formatDuration(diffSec);
    }
    const live = printerById.get(job.printerId);
    if (
      live &&
      (job.state === "printing" || job.state === "paused") &&
      live.status.printDurationSec > 0
    ) {
      return formatDuration(live.status.printDurationSec);
    }
    if (job.startedAt && (job.state === "printing" || job.state === "paused")) {
      const elapsedSec = Math.max(0, (Date.now() - Date.parse(job.startedAt)) / 1000);
      return formatDuration(elapsedSec);
    }
    // Never show slicer estimate as actual duration for failed/canceled/unstarted jobs
    return "—";
  };

  const renderStatusBadge = (job: PrintJob) => {
    const live = printerById.get(job.printerId);
    const livePct =
      live && (job.state === "printing" || job.state === "paused")
        ? Math.round(live.status.progress * 100)
        : null;

    switch (job.state) {
      case "printing":
        return (
          <span className="badge b-run">
            <span className="mark pulse" />
            {livePct !== null && livePct > 0
              ? STRINGS.history.printingPct(livePct)
              : STRINGS.labels.jobState.printing}
          </span>
        );
      case "starting":
        return (
          <span className="badge b-run">
            <span className="mark pulse" />
            {STRINGS.labels.jobState.starting}
          </span>
        );
      case "paused":
        return (
          <span className="badge b-idle">
            <span className="mark muted-dot" />
            {livePct !== null
              ? STRINGS.history.pausedPct(livePct)
              : STRINGS.labels.jobState.paused}
          </span>
        );
      case "queued":
        return (
          <span className="badge b-idle">
            <span className="mark sec-dot" />
            {STRINGS.labels.jobState.queued}
          </span>
        );
      case "completed":
        return (
          <span className="badge b-ok">
            <Icon name="check" size="sm" />
            {STRINGS.labels.jobState.completed}
          </span>
        );
      case "canceled":
        return (
          <span className="badge b-idle">
            <Icon name="stop" size="sm" />
            {STRINGS.labels.jobState.canceled}
          </span>
        );
      case "failed":
        return (
          <span className="badge b-err">
            <Icon name="alert" size="sm" />
            {STRINGS.labels.jobState.failed}
          </span>
        );
    }
  };

  return (
    <div className="panel-inner">
      <div className="ph">
        <h1 id="hist-heading">{STRINGS.history.title}</h1>
        <p>{STRINGS.history.subtitle}</p>
      </div>

      <div className="hist-controls">
        <div
          className="seg"
          role="group"
          aria-label={STRINGS.history.filterAria}
        >
          <button
            type="button"
            aria-pressed={statusFilter === "all"}
            onClick={() => setStatusFilter("all")}
          >
            {STRINGS.history.filterAll}
          </button>
          <button
            type="button"
            aria-pressed={statusFilter === "active"}
            onClick={() => setStatusFilter("active")}
          >
            {STRINGS.history.filterActive}
          </button>
          <button
            type="button"
            aria-pressed={statusFilter === "completed"}
            onClick={() => setStatusFilter("completed")}
          >
            {STRINGS.history.filterCompleted}
          </button>
          <button
            type="button"
            aria-pressed={statusFilter === "issues"}
            onClick={() => setStatusFilter("issues")}
          >
            {STRINGS.history.filterIssues}
          </button>
        </div>

        <div className="hist-right-controls">
          {printers.length > 0 && (
            <select
              className="filter-select"
              aria-label={STRINGS.history.printerFilterAria}
              value={effectivePrinterFilter}
              onChange={(e) => setPrinterFilter(e.target.value)}
            >
              <option value="all">{STRINGS.history.allPrintersOption}</option>
              {printers.map((p) => (
                <option key={p.profile.id} value={p.profile.id}>
                  {p.profile.name}
                </option>
              ))}
            </select>
          )}

          <div className="search-box search-box-shortcut">
            <Icon name="search" size="sm" />
            <input
              ref={searchRef}
              type="search"
              placeholder={STRINGS.history.searchPlaceholder}
              aria-label={STRINGS.history.searchAria}
              aria-keyshortcuts="Control+K Meta+K Alt+/"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {!query && (
              <kbd className="search-kbd" aria-hidden="true">
                {STRINGS.history.searchShortcutHint}
              </kbd>
            )}
          </div>
        </div>
      </div>

      <div
        className="card table-wrap resp-table"
        tabIndex={0}
        role="region"
        aria-labelledby="hist-heading"
      >
        <table>
          <thead>
            <tr>
              <th scope="col">{STRINGS.history.columns.file}</th>
              <th scope="col">{STRINGS.history.columns.printer}</th>
              <th scope="col">{STRINGS.history.columns.user}</th>
              <th scope="col">{STRINGS.history.columns.time}</th>
              <th scope="col">{STRINGS.history.columns.duration}</th>
              <th scope="col">{STRINGS.history.columns.status}</th>
              <th scope="col" className="col-act">
                {STRINGS.history.columns.action}
              </th>
            </tr>
          </thead>
          <tbody>
            {!initialDataLoaded && dataError ? (
              <TableErrorRow
                colSpan={7}
                errorDetail={dataError}
                onRetry={() => void refreshAll().catch(() => undefined)}
              />
            ) : !initialDataLoaded && jobs.length === 0 ? (
              <TableStatusRow
                colSpan={7}
                message={STRINGS.history.loadingHistory}
                isLoading
              />
            ) : filtered.length === 0 ? (
              <tr className="empty-row">
                <td colSpan={7} className="empty-cell">
                  <div className="empty-cell-title">
                    {jobs.length === 0
                      ? STRINGS.history.emptyNoJobsTitle
                      : STRINGS.history.emptyTitle}
                  </div>
                  <div className="muted empty-cell-sub">
                    {jobs.length === 0
                      ? STRINGS.history.emptyNoJobsDesc
                      : STRINGS.history.emptyDesc}
                  </div>
                  {jobs.length > 0 &&
                    (statusFilter !== "all" || printerFilter !== "all" || query) && (
                    <button
                      type="button"
                      className="btn sec sm"
                      onClick={() => {
                        setStatusFilter("all");
                        setPrinterFilter("all");
                        setQuery("");
                      }}
                    >
                      {STRINGS.history.clearFilters}
                    </button>
                  )}
                </td>
              </tr>
            ) : (
              filtered.map((job) => {
                const printerEntry = printerById.get(job.printerId);
                const isActive =
                  job.state === "printing" ||
                  job.state === "paused" ||
                  job.state === "starting";
                return (
                  <tr key={job.id}>
                    <th scope="row" className="hc-file">
                      <span className="hist-file">
                        <JobThumbnail job={job} className="hist-th" as="span" />
                        <span className="mono">{job.filename}</span>
                      </span>
                    </th>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.history.columns.printer}
                    >
                      {printerEntry?.profile.name ?? job.printerName ?? job.printerId}
                    </td>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.history.columns.user}
                    >
                      <span className="who">
                        <span className="av" aria-hidden="true">
                          {getInitials(job.userDisplayName)}
                        </span>
                        {job.userDisplayName}
                      </span>
                    </td>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.history.columns.time}
                    >
                      {formatRelativeDateTime(job.createdAt)}
                    </td>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.history.columns.duration}
                    >
                      {computeJobDuration(job)}
                    </td>
                    <td className="hc-status">
                      <span>
                        {renderStatusBadge(job)}
                        {job.errorCode && (
                          <span className="note-sub">
                            {formatErrorCodeString(job.errorCode)}
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="hc-act">
                      <div className="hist-acts">
                        {!isActive &&
                          user &&
                          (isAdminRole(user.role) || job.userId === user.id) && (
                            <button
                              type="button"
                              className="btn sec xs"
                              onClick={() => {
                                setRequeueError(null);
                                setRequeueTarget(job);
                              }}
                            >
                              <Icon name="list" size="xs" />
                              {STRINGS.queue.requeueHistoryBtn}
                            </button>
                          )}
                        {printerEntry ? (
                          <Link
                            className="btn sec xs"
                            aria-label={STRINGS.history.actionAria(
                              isActive
                                ? STRINGS.history.actionTrack
                                : STRINGS.history.actionInspect,
                              job.filename,
                            )}
                            to={{
                              name: "printer-detail",
                              printerId: printerEntry.profile.id,
                            }}
                          >
                            {isActive
                              ? STRINGS.history.actionTrack
                              : STRINGS.history.actionInspect}
                          </Link>
                        ) : (
                          !user && <span className="muted">—</span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
        <div className="table-foot">
          <span>
            {STRINGS.history.footerCount(filtered.length, jobs.length)}
          </span>
          <span>
            {STRINGS.history.footerSummary(completedCount, issueCount)}
          </span>
        </div>
      </div>

      <ConfirmDangerModal
        open={requeueTarget !== null}
        titleId="history-requeue-title"
        title={STRINGS.queue.requeueHistoryConfirmTitle}
        message={
          requeueTarget
            ? STRINGS.queue.requeueHistoryConfirmMessage(requeueTarget.filename)
            : ""
        }
        errorMsg={requeueError}
        pending={requeuePending}
        confirmLabel={STRINGS.queue.requeueHistoryConfirmBtn}
        pendingLabel={STRINGS.queue.requeueHistoryPending}
        confirmIcon="list"
        confirmVariant="pri"
        onClose={() => {
          setRequeueTarget(null);
          setRequeueError(null);
        }}
        onConfirm={() => void handleConfirmRequeue()}
      />
    </div>
  );
}
