import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  isAdminRole,
  normalizePrinterModel,
  type QueueTimelineItem,
} from "@lapin/shared";
import { hubApi } from "../api/client.js";
import { HubApiError, type PrinterWithStatus } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { formatDuration } from "../core/formatters.js";
import { isBedConfirmationExpired } from "../core/printer-view-model.js";
import {
  buildQueueModelTabs,
  canEditQueueNote,
  canSelectQueueItem,
  formatExpiryWarning,
  formatHumanFinishClock,
  formatQueueModelTotalSubtitle,
  formatQueueSecondarySummary,
  formatQueueStartLabel,
  isPrinterReadyForQueueStart,
  isQueueSyncHealthy,
  pruneSelectedQueueIds,
  reorderIdList,
  resolveQueueClockAnchorMs,
  resolveQueueViewState,
} from "../core/queue-view-model.js";
import { useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { BedConfirmModal } from "./BedConfirmModal.js";
import { ConfirmDangerModal } from "./ConfirmDangerModal.js";
import { Icon } from "./Icon.js";

const DRAG_THRESHOLD_PX = 4;

interface DragState {
  itemId: string;
  modelKey: string;
  pointerId: number;
  startY: number;
  active: boolean;
  targetId: string | null;
  position: "before" | "after";
}

export function QueueDrawer() {
  const {
    user,
    printers,
    jobs,
    queueSnapshot,
    queueLoaded,
    queueLoading,
    queueError,
    queueReceivedAtMs,
    queueDrawerOpen,
    queueDrawerModel,
    bedClockMs,
    closeQueueDrawer,
    refreshQueue,
    startQueuedItem,
    setPrinterQueuePaused,
    showToast,
  } = useHub();
  const { navigate } = useRouter();

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const bodyListRef = useRef<HTMLDivElement | null>(null);
  const startingRef = useRef(false);
  const deletingRef = useRef(false);
  const actionPendingRef = useRef(false);
  const dragRef = useRef<DragState | null>(null);
  const appliedDrawerModelRef = useRef<string | null>(null);

  const [activeModel, setActiveModel] = useState<string>("");
  const [onlyMine, setOnlyMine] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [optimisticOrderByModel, setOptimisticOrderByModel] = useState<
    Record<string, string[]>
  >({});
  const [dragVisual, setDragVisual] = useState<{
    draggedId: string;
    targetId: string | null;
    position: "before" | "after";
  } | null>(null);

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);

  const [skippingId, setSkippingId] = useState<string | null>(null);
  const [skipReasonDraft, setSkipReasonDraft] = useState("");

  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [resumeConfirmPrinter, setResumeConfirmPrinter] =
    useState<PrinterWithStatus | null>(null);
  const [resumeConfirmPending, setResumeConfirmPending] = useState(false);

  const [bedModalPrinterId, setBedModalPrinterId] = useState<string | null>(null);
  const [startingNext, setStartingNext] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);

  const isAdmin = isAdminRole(user?.role);
  const queueSyncHealthy = isQueueSyncHealthy(queueLoaded, queueError);

  const modelTabs = useMemo(
    () => buildQueueModelTabs(printers, queueSnapshot, bedClockMs, queueSyncHealthy),
    [printers, queueSnapshot, bedClockMs, queueSyncHealthy],
  );

  // Apply requested queueDrawerModel once per drawer opening (never override manual tab clicks)
  useEffect(() => {
    if (!queueDrawerOpen) {
      appliedDrawerModelRef.current = null;
      return;
    }
    if (
      queueDrawerModel &&
      appliedDrawerModelRef.current !== queueDrawerModel &&
      modelTabs.some((t) => t.targetModel === queueDrawerModel)
    ) {
      appliedDrawerModelRef.current = queueDrawerModel;
      setActiveModel(queueDrawerModel);
    }
  }, [queueDrawerOpen, queueDrawerModel, modelTabs]);

  // Fallback only if activeModel is missing from current modelTabs
  useEffect(() => {
    if (
      modelTabs.length > 0 &&
      !modelTabs.some((t) => t.targetModel === activeModel)
    ) {
      const firstWithItems = modelTabs.find((t) => t.count > 0) ?? modelTabs[0]!;
      setActiveModel(firstWithItems.targetModel);
    }
  }, [modelTabs, activeModel]);

  // QOL-6: Automatically prune stale selected IDs when WS updates remove/dispatch items
  useEffect(() => {
    setSelectedIds((prev) => {
      const pruned = pruneSelectedQueueIds(prev, queueSnapshot.items, user);
      if (pruned.size === prev.size) {
        return prev;
      }
      return pruned;
    });
  }, [queueSnapshot.items, user]);

  // Close bulk-delete confirmation automatically if WS updates prune selection down to 0
  useEffect(() => {
    if (deleteModalOpen && !deletePending && selectedIds.size === 0) {
      setDeleteModalOpen(false);
      setDeleteError(null);
    }
  }, [deleteModalOpen, deletePending, selectedIds.size]);

  // Sync native <dialog> showModal / close
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (queueDrawerOpen) {
      if (!dlg.open) {
        dlg.showModal();
        dlg.scrollLeft = 0;
        closeBtnRef.current?.focus({ preventScroll: true });
      }
    } else if (dlg.open) {
      dlg.close();
      setEditingNoteId(null);
      setSkippingId(null);
      setDeleteModalOpen(false);
      setResumeConfirmPrinter(null);
      setBedModalPrinterId(null);
      setDragVisual(null);
      dragRef.current = null;
    }
  }, [queueDrawerOpen]);

  // QOL-6: First Esc clears inline editors/drag/selection before closing drawer; keep state synced on native close
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    const onCancel = (e: Event) => {
      e.preventDefault();
      if (editingNoteId !== null) {
        setEditingNoteId(null);
        return;
      }
      if (skippingId !== null) {
        setSkippingId(null);
        return;
      }
      if (dragRef.current?.active) {
        dragRef.current = null;
        setDragVisual(null);
        return;
      }
      if (selectedIds.size > 0) {
        setSelectedIds(new Set());
        return;
      }
      if (!deletePending && !startingRef.current) {
        closeQueueDrawer();
      }
    };
    const onClose = () => {
      if (queueDrawerOpen) {
        closeQueueDrawer();
      }
    };
    dlg.addEventListener("cancel", onCancel);
    dlg.addEventListener("close", onClose);
    return () => {
      dlg.removeEventListener("cancel", onCancel);
      dlg.removeEventListener("close", onClose);
    };
  }, [
    editingNoteId,
    skippingId,
    selectedIds.size,
    deletePending,
    queueDrawerOpen,
    closeQueueDrawer,
  ]);

  const printersById = useMemo(
    () => new Map(printers.map((p) => [p.profile.id, p])),
    [printers],
  );

  const printersForActiveModel = useMemo(
    () =>
      printers.filter(
        (p) =>
          (normalizePrinterModel(p.profile.model) || p.profile.model.toLowerCase()) ===
          activeModel,
      ),
    [printers, activeModel],
  );

  const modelItems = useMemo(() => {
    const raw = queueSnapshot.items.filter(
      (item) => item.targetModel === activeModel,
    );
    const optimistic = optimisticOrderByModel[activeModel];
    if (!optimistic || optimistic.length === 0) {
      return raw;
    }
    const orderIdx = new Map(optimistic.map((id, i) => [id, i]));
    return [...raw].sort((a, b) => {
      if (a.skipped !== b.skipped) return Number(a.skipped) - Number(b.skipped);
      const ia = orderIdx.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const ib = orderIdx.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return ia - ib || a.sortOrder - b.sortOrder;
    });
  }, [queueSnapshot.items, activeModel, optimisticOrderByModel]);

  const visibleItems = useMemo(
    () =>
      onlyMine && user
        ? modelItems.filter((item) => item.userId === user.id)
        : modelItems,
    [modelItems, onlyMine, user],
  );

  const activeSummary = useMemo(
    () =>
      queueSnapshot.modelSummaries.find((s) => s.targetModel === activeModel) ??
      null,
    [queueSnapshot.modelSummaries, activeModel],
  );

  const allPrintersPausedForModel =
    printersForActiveModel.length > 0 &&
    printersForActiveModel.every((p) => p.profile.queuePaused);

  const pausedPrintersForModel = printersForActiveModel.filter(
    (p) => p.profile.queuePaused,
  );

  // Ready printer banner (strictly checked against live bed expiry + paused + idle + healthy queue sync)
  const readyCandidate = useMemo(() => {
    if (!queueSyncHealthy) {
      return null;
    }
    for (const printer of printersForActiveModel) {
      const next = queueSnapshot.nextByPrinterId[printer.profile.id];
      if (
        isPrinterReadyForQueueStart(printer, next, bedClockMs, queueSyncHealthy) &&
        next
      ) {
        return { printer, next };
      }
    }
    return null;
  }, [
    printersForActiveModel,
    queueSnapshot.nextByPrinterId,
    bedClockMs,
    queueSyncHealthy,
  ]);

  // Idle compatible printer that needs bed confirmation (or expired confirmation)
  const needsBedCandidate = useMemo(() => {
    if (readyCandidate) return null;
    for (const printer of printersForActiveModel) {
      const next = queueSnapshot.nextByPrinterId[printer.profile.id];
      if (
        next &&
        !printer.profile.queuePaused &&
        !printer.profile.maintenanceMode &&
        printer.status.state === "idle" &&
        (next.blockedReason === "bed_not_confirmed" ||
          next.blockedReason === "bed_expired" ||
          isBedConfirmationExpired(printer.profile, bedClockMs))
      ) {
        return {
          printer,
          next,
          expired:
            next.blockedReason === "bed_expired" ||
            isBedConfirmationExpired(printer.profile, bedClockMs),
        };
      }
    }
    return null;
  }, [readyCandidate, printersForActiveModel, queueSnapshot.nextByPrinterId, bedClockMs]);

  const queueClockMs = resolveQueueClockAnchorMs(queueReceivedAtMs, bedClockMs);
  const expiryNowMs = Math.max(queueClockMs, bedClockMs);
  const queueViewState = resolveQueueViewState({
    loaded: queueLoaded,
    loading: queueLoading,
    error: queueError,
    itemCount: visibleItems.length,
  });

  const subtitle = useMemo(() => {
    if (queueViewState === "loading") {
      return STRINGS.queue.loadingSub;
    }
    if (queueViewState === "error_empty") {
      return STRINGS.queue.errorSub;
    }
    if (queueViewState === "error_stale") {
      return STRINGS.queue.staleSub;
    }
    if (queueSnapshot.items.length === 0) {
      return STRINGS.queue.subtitleEmpty;
    }
    if (allPrintersPausedForModel) {
      return STRINGS.queue.subtitlePaused;
    }
    if (!activeSummary || activeSummary.eligibleCount === 0) {
      return STRINGS.queue.subtitleEmpty;
    }
    return formatQueueModelTotalSubtitle(activeSummary, queueClockMs);
  }, [
    queueViewState,
    queueSnapshot.items.length,
    allPrintersPausedForModel,
    activeSummary,
    queueClockMs,
  ]);

  const toggleSelectItem = (itemId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  };

  const handleConfirmBulkDelete = async () => {
    if (deletingRef.current || selectedIds.size === 0) return;
    deletingRef.current = true;
    setDeletePending(true);
    setDeleteError(null);
    const ids = Array.from(selectedIds);
    try {
      const removed = await hubApi.bulkDeleteQueueItems(ids);
      setSelectedIds(new Set());
      setDeleteModalOpen(false);
      await refreshQueue();
      showToast(STRINGS.queue.deletedToast(removed.length || ids.length));
    } catch (err) {
      setDeleteError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
    } finally {
      deletingRef.current = false;
      setDeletePending(false);
    }
  };

  const handleStartNext = async () => {
    if (!readyCandidate || startingRef.current) return;
    startingRef.current = true;
    setStartingNext(true);
    try {
      const res = await startQueuedItem(
        readyCandidate.next.itemId,
        readyCandidate.printer.profile.id,
        readyCandidate.next.confirmWarnings,
      );
      showToast(
        STRINGS.upload.startedToast(
          res.job.filename,
          readyCandidate.printer.profile.name,
        ),
      );
      closeQueueDrawer();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
        6000,
      );
    } finally {
      startingRef.current = false;
      setStartingNext(false);
    }
  };

  const handleTogglePause = async (printer: PrinterWithStatus) => {
    if (actionPendingRef.current) return;
    const nextPaused = !printer.profile.queuePaused;
    // Per spec §1.2: resuming when bed is already clear_confirmed asks explicit confirmation
    // (never auto-starts silently).
    if (
      !nextPaused &&
      printer.status.state === "idle" &&
      printer.profile.bedState === "clear_confirmed" &&
      !isBedConfirmationExpired(printer.profile, bedClockMs)
    ) {
      setResumeConfirmPrinter(printer);
      return;
    }
    actionPendingRef.current = true;
    setBusyActionId(`pause:${printer.profile.id}`);
    try {
      await setPrinterQueuePaused(printer.profile.id, nextPaused);
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setBusyActionId(null);
    }
  };

  const handleConfirmResumeQueue = async () => {
    if (!resumeConfirmPrinter || resumeConfirmPending) return;
    setResumeConfirmPending(true);
    try {
      await setPrinterQueuePaused(resumeConfirmPrinter.profile.id, false);
      setResumeConfirmPrinter(null);
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      setResumeConfirmPending(false);
    }
  };

  const handleSaveNote = async (itemId: string) => {
    if (noteSaving) return;
    setNoteSaving(true);
    try {
      await hubApi.updateQueueNote(itemId, noteDraft.trim() || null);
      setEditingNoteId(null);
      await refreshQueue();
      showToast(STRINGS.queue.noteSavedToast);
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      setNoteSaving(false);
    }
  };

  const commitReorder = useCallback(
    async (modelKey: string, nextOrderedIds: string[]) => {
      if (actionPendingRef.current) return;
      actionPendingRef.current = true;
      setReordering(true);
      setOptimisticOrderByModel((prev) => ({
        ...prev,
        [modelKey]: nextOrderedIds,
      }));
      try {
        await hubApi.reorderQueueModel(modelKey, nextOrderedIds);
        await refreshQueue();
        showToast(STRINGS.queue.reorderedToast);
      } catch (err) {
        // R6: Visual rollback on API error
        showToast(
          err instanceof HubApiError
            ? err.userMessage
            : STRINGS.errors.NETWORK_ERROR,
          "err",
        );
        void refreshQueue();
      } finally {
        actionPendingRef.current = false;
        setReordering(false);
        setOptimisticOrderByModel((prev) => {
          const copy = { ...prev };
          delete copy[modelKey];
          return copy;
        });
      }
    },
    [refreshQueue, showToast],
  );

  const handlePromote = async (item: QueueTimelineItem) => {
    if (actionPendingRef.current) return;
    actionPendingRef.current = true;
    setBusyActionId(item.id);
    try {
      await hubApi.promoteQueueItem(item.id);
      await refreshQueue();
      showToast(STRINGS.queue.promotedToast(item.filename));
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setBusyActionId(null);
    }
  };

  const handleToggleUrgent = async (item: QueueTimelineItem) => {
    if (actionPendingRef.current) return;
    actionPendingRef.current = true;
    setBusyActionId(item.id);
    try {
      await hubApi.updateQueueItemAdmin(item.id, {
        priority: item.priority === "urgent" ? "normal" : "urgent",
      });
      await refreshQueue();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setBusyActionId(null);
    }
  };

  const handleSkipSubmit = async (item: QueueTimelineItem, skip: boolean, reason?: string) => {
    if (actionPendingRef.current) return;
    actionPendingRef.current = true;
    setBusyActionId(item.id);
    try {
      await hubApi.updateQueueItemAdmin(item.id, {
        skipped: skip,
        skipReason: skip ? reason?.trim() || null : null,
      });
      setSkippingId(null);
      setSkipReasonDraft("");
      await refreshQueue();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setBusyActionId(null);
    }
  };

  const handleReleaseTargetPrinter = async (item: QueueTimelineItem) => {
    if (actionPendingRef.current || item.modelUnknown) return;
    actionPendingRef.current = true;
    setBusyActionId(item.id);
    try {
      await hubApi.updateQueueItemAdmin(item.id, {
        targetScope: "model",
        targetPrinterId: null,
      });
      await refreshQueue();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setBusyActionId(null);
    }
  };

  const handleRetargetPrinter = async (
    item: QueueTimelineItem,
    nextPrinterId: string,
  ) => {
    if (actionPendingRef.current || !nextPrinterId) return;
    actionPendingRef.current = true;
    setBusyActionId(item.id);
    try {
      await hubApi.updateQueueItemAdmin(item.id, {
        targetScope: "printer",
        targetPrinterId: nextPrinterId,
      });
      await refreshQueue();
    } catch (err) {
      showToast(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        "err",
      );
    } finally {
      actionPendingRef.current = false;
      setBusyActionId(null);
    }
  };

  const handleMoveRelative = async (
    item: QueueTimelineItem,
    direction: -1 | 1,
  ) => {
    if (onlyMine || actionPendingRef.current) return;
    const eligibleIds = modelItems
      .filter((i) => i.status === "queued" && !i.skipped)
      .map((i) => i.id);
    const idx = eligibleIds.indexOf(item.id);
    if (idx === -1) return;
    const swapWith = idx + direction;
    if (swapWith < 0 || swapWith >= eligibleIds.length) return;
    const next = eligibleIds.slice();
    const tmp = next[idx]!;
    next[idx] = next[swapWith]!;
    next[swapWith] = tmp;
    await commitReorder(item.targetModel, next);
  };

  // Pointer Events drag-and-drop captured strictly on the handle `≡` (R6)
  const handleGripPointerDown = (
    e: ReactPointerEvent<HTMLButtonElement>,
    item: QueueTimelineItem,
  ) => {
    if (
      !isAdmin ||
      onlyMine ||
      actionPendingRef.current ||
      item.status !== "queued" ||
      item.skipped
    ) {
      return;
    }
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      itemId: item.id,
      modelKey: item.targetModel,
      pointerId: e.pointerId,
      startY: e.clientY,
      active: false,
      targetId: null,
      position: "before",
    };
  };

  const handleGripPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.active) {
      if (Math.abs(e.clientY - d.startY) < DRAG_THRESHOLD_PX) {
        return;
      }
      d.active = true;
    }

    const container = bodyListRef.current;
    if (!container) return;
    const rowEls = Array.from(
      container.querySelectorAll<HTMLElement>("[data-qid][data-draggable='true']"),
    );
    let targetId: string | null = null;
    let position: "before" | "after" = "before";
    for (const el of rowEls) {
      const qid = el.dataset["qid"];
      if (!qid || qid === d.itemId) continue;
      const rect = el.getBoundingClientRect();
      if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
        targetId = qid;
        position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
        break;
      }
    }
    if (!targetId && rowEls.length > 0) {
      const first = rowEls[0]!;
      const last = rowEls[rowEls.length - 1]!;
      const firstRect = first.getBoundingClientRect();
      const lastRect = last.getBoundingClientRect();
      if (e.clientY < firstRect.top && first.dataset["qid"] !== d.itemId) {
        targetId = first.dataset["qid"] ?? null;
        position = "before";
      } else if (e.clientY > lastRect.bottom && last.dataset["qid"] !== d.itemId) {
        targetId = last.dataset["qid"] ?? null;
        position = "after";
      }
    }
    d.targetId = targetId;
    d.position = position;
    setDragVisual({
      draggedId: d.itemId,
      targetId,
      position,
    });
  };

  const handleGripPointerUpOrCancel = (
    e: ReactPointerEvent<HTMLButtonElement>,
    canceled: boolean,
  ) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    setDragVisual(null);
    if (canceled || !d.active || !d.targetId || d.targetId === d.itemId) {
      return;
    }
    const eligibleIds = modelItems
      .filter((i) => i.status === "queued" && !i.skipped)
      .map((i) => i.id);
    const reordered = reorderIdList(
      eligibleIds,
      d.itemId,
      d.targetId,
      d.position,
    );
    if (reordered.join(",") !== eligibleIds.join(",")) {
      void commitReorder(d.modelKey, reordered);
    }
  };

  const selectedItemsList = useMemo(
    () => queueSnapshot.items.filter((i) => selectedIds.has(i.id)),
    [queueSnapshot.items, selectedIds],
  );

  const bedModalPrinter = bedModalPrinterId
    ? printersById.get(bedModalPrinterId) ?? null
    : null;
  const bedModalBay = bedModalPrinterId
    ? String(
        Math.max(
          1,
          printers.findIndex((p) => p.profile.id === bedModalPrinterId) + 1,
        ),
      ).padStart(2, "0")
    : "01";
  const bedModalLastJob = bedModalPrinterId
    ? jobs.find((j) => j.printerId === bedModalPrinterId)
    : undefined;

  return (
    <>
      <dialog
        ref={dialogRef}
        id="queue-drawer"
        className="q-drawer"
        aria-labelledby="queue-drawer-heading"
        onClick={(e) => {
          if (
            e.target === dialogRef.current &&
            !deletePending &&
            !startingRef.current
          ) {
            closeQueueDrawer();
          }
        }}
      >
        <div className="q-drawer-sheet">
          <div className="q-panel">
            <div className="q-head">
              <div className="q-head-top">
                <div className="q-head-row">
                  <div className="q-head-title">
                    <h2 id="queue-drawer-heading">{STRINGS.queue.title}</h2>
                    {queueViewState === "loading" ? (
                      <span className="count-tag" aria-label={STRINGS.queue.loadingSub}>
                        …
                      </span>
                    ) : queueViewState === "error_empty" ? (
                      <span className="count-tag err" aria-label={STRINGS.queue.errorSub}>
                        !
                      </span>
                    ) : queueViewState === "error_stale" ? (
                      <span
                        className="count-tag err"
                        aria-label={STRINGS.queue.staleBannerTitle}
                      >
                        {queueSnapshot.items.length}
                      </span>
                    ) : (
                      <span className="count-tag">{queueSnapshot.items.length}</span>
                    )}
                  </div>
                  <div className="q-head-tools">
                    <button
                      ref={closeBtnRef}
                      type="button"
                      className="x"
                      onClick={closeQueueDrawer}
                      aria-label={STRINGS.queue.closeAria}
                    >
                      <Icon name="x" />
                    </button>
                  </div>
                </div>

                {selectedIds.size > 0 && (
                  <div
                    className="q-bulk-bar"
                    role="region"
                    aria-label={STRINGS.queue.selectedRegionAria}
                  >
                    <span className="q-bulk-bar-info">
                      {STRINGS.queue.selectedCount(selectedIds.size)}
                    </span>
                    <div className="q-bulk-bar-acts">
                      <button
                        type="button"
                        className="btn sec sm"
                        onClick={() => setSelectedIds(new Set())}
                      >
                        {STRINGS.queue.clearSelectionBtn}
                      </button>
                      <button
                        type="button"
                        className="btn dan sm"
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteModalOpen(true);
                        }}
                      >
                        <Icon name="trash" size="sm" />
                        <span>{STRINGS.queue.deleteSelectedBtn}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="q-head-controls">
                <div className="q-head-sub">{subtitle}</div>

                {queueLoaded && modelTabs.length > 0 && (
                  <div className="q-tabs-row">
                    <div
                      className="q-model-tabs"
                      role="tablist"
                      aria-label={STRINGS.queue.modelTabsAria}
                    >
                      {modelTabs.map((tab) => (
                        <button
                          key={tab.targetModel}
                          type="button"
                          role="tab"
                          className="q-tab"
                          aria-selected={activeModel === tab.targetModel}
                          onClick={() => setActiveModel(tab.targetModel)}
                        >
                          {tab.hasReadyPrinter && (
                            <span className="q-tab-ready-dot" aria-hidden="true" />
                          )}
                          <span>{tab.label}</span>
                          <span className="count-tag">{tab.count}</span>
                        </button>
                      ))}
                    </div>

                    <div className="q-tabs-tools">
                      <button
                        type="button"
                        className="q-filter-toggle"
                        aria-pressed={onlyMine}
                        onClick={() => setOnlyMine((v) => !v)}
                      >
                        {STRINGS.queue.onlyMineLabel}
                      </button>
                      {isAdmin &&
                        printersForActiveModel.map((printer) => (
                          <button
                            key={printer.profile.id}
                            type="button"
                            className="q-filter-toggle"
                            aria-pressed={printer.profile.queuePaused}
                            disabled={busyActionId === `pause:${printer.profile.id}`}
                            onClick={() => void handleTogglePause(printer)}
                            title={
                              printersForActiveModel.length > 1
                                ? printer.profile.name
                                : undefined
                            }
                          >
                            <Icon
                              name={printer.profile.queuePaused ? "play" : "pause"}
                              size="xs"
                            />
                            <span className="q-filter-toggle-label">
                              {printer.profile.queuePaused
                                ? STRINGS.queue.resumeBtn
                                : STRINGS.queue.pauseBtn}
                              {printersForActiveModel.length > 1
                                ? ` · ${printer.profile.name}`
                                : ""}
                            </span>
                          </button>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="q-body" ref={bodyListRef}>
              {queueViewState === "error_stale" && (
                <div className="q-banner err" role="alert">
                  <div className="q-banner-copy">
                    <strong>{STRINGS.queue.staleBannerTitle}</strong>
                    <span>
                      {STRINGS.queue.staleBannerBlockedDesc(queueError)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn pri sm"
                    disabled={queueLoading}
                    onClick={() => void refreshQueue()}
                  >
                    <Icon name="refresh" size="sm" />
                    {STRINGS.queue.errorRetryBtn}
                  </button>
                </div>
              )}

              {queueLoaded && pausedPrintersForModel.length > 0 && (
                <div className="q-banner paused" role="status">
                  <div className="q-banner-copy">
                    <strong>
                      {STRINGS.queue.pauseBannerTitle(
                        pausedPrintersForModel.map((p) => p.profile.name).join(", "),
                      )}
                    </strong>
                    <span>{STRINGS.queue.pauseBannerDesc}</span>
                  </div>
                </div>
              )}

              {queueSyncHealthy && readyCandidate && (
                <div className="q-banner ok">
                  <div className="q-banner-copy">
                    <strong>
                      {STRINGS.queue.readyBannerTitle(
                        readyCandidate.printer.profile.name,
                      )}
                    </strong>
                    <span>
                      {STRINGS.queue.readyBannerSub(
                        readyCandidate.next.filename,
                        formatDuration(readyCandidate.next.estimatedDurationSec),
                      )}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn pri sm"
                    disabled={startingNext}
                    onClick={() => void handleStartNext()}
                  >
                    <Icon name="play" size="sm" />
                    {startingNext
                      ? STRINGS.queue.startingNextBtn
                      : STRINGS.queue.startNextBtn}
                  </button>
                </div>
              )}

              {queueLoaded && !readyCandidate && needsBedCandidate && (
                <div className="q-banner warn">
                  <div className="q-banner-copy">
                    <strong>
                      {STRINGS.queue.confirmBedBannerTitle(
                        needsBedCandidate.printer.profile.name,
                        needsBedCandidate.expired,
                      )}
                    </strong>
                    <span>{STRINGS.queue.confirmBedBannerDesc}</span>
                  </div>
                  <button
                    type="button"
                    className="btn acc sm"
                    onClick={() =>
                      setBedModalPrinterId(needsBedCandidate.printer.profile.id)
                    }
                  >
                    <Icon name="check" size="sm" />
                    {STRINGS.queue.confirmBedBannerBtn}
                  </button>
                </div>
              )}

              {queueViewState === "loading" ? (
                <div className="q-empty" role="status">
                  <strong>{STRINGS.queue.loadingTitle}</strong>
                  <span>{STRINGS.queue.loadingDesc}</span>
                </div>
              ) : queueViewState === "error_empty" ? (
                <div className="q-empty is-error" role="alert">
                  <strong>{STRINGS.queue.errorTitle}</strong>
                  <span>{queueError ?? STRINGS.errors.NETWORK_ERROR}</span>
                  <button
                    type="button"
                    className="btn pri sm"
                    disabled={queueLoading}
                    onClick={() => void refreshQueue()}
                  >
                    <Icon name="refresh" size="sm" />
                    {STRINGS.queue.errorRetryBtn}
                  </button>
                </div>
              ) : visibleItems.length === 0 ? (
                <div className="q-empty">
                  <strong>
                    {onlyMine
                      ? STRINGS.queue.emptyMineTitle
                      : STRINGS.queue.emptyTitle}
                  </strong>
                  <span>
                    {onlyMine
                      ? STRINGS.queue.emptyMineDesc
                      : STRINGS.queue.emptyDesc}
                  </span>
                  {!onlyMine && (
                    <button
                      type="button"
                      className="btn pri sm"
                      onClick={() => {
                        closeQueueDrawer();
                        navigate({ name: "upload" });
                      }}
                    >
                      <Icon name="upload" size="sm" />
                      {STRINGS.queue.emptyCta}
                    </button>
                  )}
                </div>
              ) : (
                <>
                  <div className="q-group-label">
                    <span>
                      {isAdmin
                        ? STRINGS.queue.groupHintAdmin
                        : STRINGS.queue.groupHintMember}
                    </span>
                  </div>

                  {visibleItems.map((item) => {
                    const selectable = canSelectQueueItem(item, user);
                    const selected = selectedIds.has(item.id);
                    const isMine = Boolean(user && item.userId === user.id);
                    const editableNote = canEditQueueNote(item, user);
                    const targetPrinterName = item.targetPrinterId
                      ? printersById.get(item.targetPrinterId)?.profile.name ??
                        STRINGS.queue.scopePrinterMissing
                      : null;
                    const scopePrefix =
                      item.targetScope === "printer"
                        ? item.printerMissing
                          ? STRINGS.queue.scopePrinterMissing
                          : STRINGS.queue.scopeFixed(
                              targetPrinterName ?? STRINGS.queue.scopePrinterMissing,
                            )
                        : item.targetModelLabel;
                    const secondaryTime = formatQueueSecondarySummary(
                      item,
                      allPrintersPausedForModel,
                      queueClockMs,
                    );
                    const expiryWarn = formatExpiryWarning(
                      item.expiresAt,
                      expiryNowMs,
                    );
                    const isDragging = dragVisual?.draggedId === item.id;
                    const dropClass =
                      dragVisual?.targetId === item.id
                        ? dragVisual.position === "before"
                          ? " drop-before"
                          : " drop-after"
                        : "";
                    const eligibleIndex = modelItems
                      .filter((x) => x.status === "queued" && !x.skipped)
                      .findIndex((x) => x.id === item.id);
                    const eligibleTotal = modelItems.filter(
                      (x) => x.status === "queued" && !x.skipped,
                    ).length;

                    return (
                      <div
                        key={item.id}
                        className={`q-item${selected ? " is-selected" : ""}${item.skipped ? " is-skipped" : ""}${isDragging ? " is-dragging" : ""}${dropClass}`}
                        data-qid={item.id}
                        data-draggable={
                          isAdmin && item.status === "queued" && !item.skipped
                            ? "true"
                            : "false"
                        }
                      >
                        <div className="q-row-shell">
                          <div className="q-select-slot">
                            {selectable ? (
                              <button
                                type="button"
                                className="q-select-btn"
                                aria-pressed={selected}
                                aria-label={STRINGS.queue.selectItemAria(
                                  item.filename,
                                )}
                                onClick={() => toggleSelectItem(item.id)}
                              >
                                <span className="q-circle">
                                  <Icon name="check" size="xs" />
                                </span>
                              </button>
                            ) : (
                              <span className="q-select-placeholder">
                                {item.positionInModel ? `#${item.positionInModel}` : "-"}
                              </span>
                            )}
                          </div>

                          <details className="q-details">
                            <summary className="q-summary">
                              <Icon name="chevron-down" className="q-chevron" size="sm" />
                              <div className="q-main-copy">
                                <div className="q-title-line">
                                  <span className="q-name" title={item.filename}>
                                    {item.filename}
                                  </span>
                                  {item.copyTotal > 1 && (
                                    <span className="q-tag copy">
                                      {STRINGS.queue.tagCopy(
                                        item.copyIndex,
                                        item.copyTotal,
                                      )}
                                    </span>
                                  )}
                                  {item.priority === "urgent" && (
                                    <span className="q-tag urgent">
                                      {STRINGS.queue.tagUrgent}
                                    </span>
                                  )}
                                  {item.skipped && (
                                    <span className="q-tag skipped">
                                      {STRINGS.queue.tagSkipped}
                                    </span>
                                  )}
                                  {item.status === "dispatching" && (
                                    <span className="q-tag">
                                      {STRINGS.queue.tagDispatching}
                                    </span>
                                  )}
                                  {item.printerMissing && (
                                    <span className="q-tag err">
                                      {STRINGS.queue.scopePrinterMissing}
                                    </span>
                                  )}
                                  {!isAdmin && isMine && (
                                    <span className="q-tag mine">
                                      {STRINGS.queue.tagMine}
                                    </span>
                                  )}
                                </div>
                                <div className="q-sub-line">
                                  <span>
                                    {scopePrefix} · {secondaryTime}
                                  </span>
                                </div>
                              </div>
                            </summary>

                            <div className="q-expanded">
                              <div className="q-times-grid">
                                <div className="q-time-box">
                                  <span>{STRINGS.queue.timeDurationLabel}</span>
                                  <b>
                                    {item.estimatedDurationSec !== null
                                      ? formatDuration(item.estimatedDurationSec)
                                      : STRINGS.queue.timeUnavailable}
                                  </b>
                                </div>
                                <div className="q-time-box">
                                  <span>{STRINGS.queue.timeStartLabel}</span>
                                  <b>{formatQueueStartLabel(item)}</b>
                                </div>
                                <div className="q-time-box">
                                  <span>{STRINGS.queue.timeFinishLabel}</span>
                                  <b>
                                    {item.estimatedFinishInSec !== null
                                      ? `${item.etaIsLowerBound ? STRINGS.queue.timeLowerBoundPrefix : ""}~${formatDuration(item.estimatedFinishInSec)} (${formatHumanFinishClock(item.estimatedFinishInSec, queueClockMs)})`
                                      : STRINGS.queue.timeUnavailable}
                                  </b>
                                </div>
                              </div>

                              <div className="q-meta-strip">
                                {(item.metadata?.filamentType ||
                                  item.metadata?.filamentGrams !== null) && (
                                  <span>
                                    {STRINGS.queue.metaMaterial}:{" "}
                                    <b>
                                      {[
                                        item.metadata?.filamentType,
                                        item.metadata?.filamentGrams !== null &&
                                        item.metadata?.filamentGrams !== undefined
                                          ? `${Math.round(item.metadata.filamentGrams)} g`
                                          : null,
                                      ]
                                        .filter(Boolean)
                                        .join(" · ")}
                                    </b>
                                  </span>
                                )}
                                <span>
                                  {STRINGS.queue.metaAuthor}:{" "}
                                  <b>{item.userDisplayName}</b>
                                </span>
                                {expiryWarn && (
                                  <span>
                                    <b>{expiryWarn}</b>
                                  </span>
                                )}
                              </div>

                              {editingNoteId === item.id ? (
                                <div className="q-note-edit">
                                  <input
                                    type="text"
                                    maxLength={140}
                                    value={noteDraft}
                                    placeholder={STRINGS.queue.notePlaceholder}
                                    onChange={(e) => setNoteDraft(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        e.preventDefault();
                                        void handleSaveNote(item.id);
                                      } else if (e.key === "Escape") {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setEditingNoteId(null);
                                      }
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="q-mini-btn"
                                    disabled={noteSaving}
                                    onClick={() => void handleSaveNote(item.id)}
                                  >
                                    {STRINGS.queue.noteSaveBtn}
                                  </button>
                                  <button
                                    type="button"
                                    className="q-mini-btn"
                                    disabled={noteSaving}
                                    onClick={() => setEditingNoteId(null)}
                                  >
                                    {STRINGS.queue.noteCancelBtn}
                                  </button>
                                </div>
                              ) : (
                                <div className="q-note-box">
                                  <span>
                                    {item.note ? (
                                      item.note
                                    ) : (
                                      <em>{STRINGS.queue.noteEmpty}</em>
                                    )}
                                  </span>
                                  {editableNote && (
                                    <button
                                      type="button"
                                      className="q-mini-btn"
                                      onClick={() => {
                                        setEditingNoteId(item.id);
                                        setNoteDraft(item.note ?? "");
                                      }}
                                    >
                                      {STRINGS.queue.noteEditBtn}
                                    </button>
                                  )}
                                </div>
                              )}

                              {isAdmin && item.status === "queued" && (
                                <>
                                  <div className="q-item-acts">
                                    <button
                                      type="button"
                                      className="q-mini-btn"
                                      disabled={busyActionId === item.id}
                                      onClick={() => void handlePromote(item)}
                                    >
                                      {STRINGS.queue.actPromote}
                                    </button>
                                    <button
                                      type="button"
                                      className={`q-mini-btn${item.priority === "urgent" ? " active" : ""}`}
                                      disabled={busyActionId === item.id}
                                      onClick={() => void handleToggleUrgent(item)}
                                    >
                                      {item.priority === "urgent"
                                        ? STRINGS.queue.actUrgentOff
                                        : STRINGS.queue.actUrgentOn}
                                    </button>
                                    {item.skipped ? (
                                      <button
                                        type="button"
                                        className="q-mini-btn"
                                        disabled={busyActionId === item.id}
                                        onClick={() =>
                                          void handleSkipSubmit(item, false)
                                        }
                                      >
                                        {STRINGS.queue.actUnskip}
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        className="q-mini-btn"
                                        disabled={busyActionId === item.id}
                                        onClick={() => {
                                          setSkippingId(
                                            skippingId === item.id ? null : item.id,
                                          );
                                          setSkipReasonDraft(item.skipReason ?? "");
                                        }}
                                      >
                                        {STRINGS.queue.actSkip}
                                      </button>
                                    )}
                                    {item.targetScope === "printer" &&
                                      !item.modelUnknown && (
                                        <button
                                          type="button"
                                          className="q-mini-btn"
                                          disabled={busyActionId === item.id}
                                          onClick={() =>
                                            void handleReleaseTargetPrinter(item)
                                          }
                                        >
                                          {STRINGS.queue.actReleaseMachine}
                                        </button>
                                      )}
                                    {printersForActiveModel.length > 1 && (
                                      <select
                                        className="q-mini-btn"
                                        aria-label={STRINGS.queue.actMovePrinterLabel}
                                        value={item.targetPrinterId ?? ""}
                                        disabled={busyActionId === item.id}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          if (val) {
                                            void handleRetargetPrinter(item, val);
                                          } else if (!item.modelUnknown) {
                                            void handleReleaseTargetPrinter(item);
                                          }
                                        }}
                                      >
                                        {!item.modelUnknown && (
                                          <option value="">
                                            {STRINGS.upload.scopeAnyModel(
                                              item.targetModelLabel,
                                            )}
                                          </option>
                                        )}
                                        {printersForActiveModel.map((p) => (
                                          <option
                                            key={p.profile.id}
                                            value={p.profile.id}
                                          >
                                            {p.profile.name}
                                          </option>
                                        ))}
                                      </select>
                                    )}
                                    {!item.skipped && !onlyMine && eligibleTotal > 1 && (
                                      <>
                                        <button
                                          type="button"
                                          className="q-mini-btn"
                                          disabled={reordering || eligibleIndex <= 0}
                                          onClick={() =>
                                            void handleMoveRelative(item, -1)
                                          }
                                        >
                                          <Icon name="arrow-up" size="xs" />
                                          {STRINGS.queue.actMoveUp}
                                        </button>
                                        <button
                                          type="button"
                                          className="q-mini-btn"
                                          disabled={
                                            reordering ||
                                            eligibleIndex < 0 ||
                                            eligibleIndex >= eligibleTotal - 1
                                          }
                                          onClick={() =>
                                            void handleMoveRelative(item, 1)
                                          }
                                        >
                                          <Icon name="arrow-down" size="xs" />
                                          {STRINGS.queue.actMoveDown}
                                        </button>
                                      </>
                                    )}
                                  </div>

                                  {skippingId === item.id && (
                                    <div className="q-skip-inline">
                                      <input
                                        type="text"
                                        maxLength={100}
                                        value={skipReasonDraft}
                                        placeholder={
                                          STRINGS.queue.skipReasonPlaceholder
                                        }
                                        onChange={(e) =>
                                          setSkipReasonDraft(e.target.value)
                                        }
                                        onKeyDown={(e) => {
                                          if (e.key === "Enter") {
                                            e.preventDefault();
                                            void handleSkipSubmit(
                                              item,
                                              true,
                                              skipReasonDraft,
                                            );
                                          } else if (e.key === "Escape") {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            setSkippingId(null);
                                          }
                                        }}
                                      />
                                      <button
                                        type="button"
                                        className="q-mini-btn"
                                        disabled={busyActionId === item.id}
                                        onClick={() =>
                                          void handleSkipSubmit(
                                            item,
                                            true,
                                            skipReasonDraft,
                                          )
                                        }
                                      >
                                        {STRINGS.queue.skipConfirmBtn}
                                      </button>
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          </details>

                          {isAdmin &&
                            !onlyMine &&
                            item.status === "queued" &&
                            !item.skipped && (
                              <button
                                type="button"
                                className="q-drag-handle"
                                disabled={reordering}
                                aria-label={STRINGS.queue.dragHandleAria(
                                  item.filename,
                                )}
                                title={STRINGS.queue.dragHandleTitle}
                                onPointerDown={(e) =>
                                  handleGripPointerDown(e, item)
                                }
                                onPointerMove={handleGripPointerMove}
                                onPointerUp={(e) =>
                                  handleGripPointerUpOrCancel(e, false)
                                }
                                onPointerCancel={(e) =>
                                  handleGripPointerUpOrCancel(e, true)
                                }
                              >
                                <Icon name="grip" size="sm" />
                              </button>
                            )}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          </div>
        </div>
      </dialog>

      <ConfirmDangerModal
        open={deleteModalOpen}
        titleId="queue-bulk-delete-title"
        title={STRINGS.queue.deleteModalTitle}
        message={STRINGS.queue.deleteModalMessage(selectedItemsList.length)}
        note={
          selectedItemsList.length > 0
            ? `${selectedItemsList.map((i) => i.filename).slice(0, 5).join(", ")}${selectedItemsList.length > 5 ? "…" : ""}. ${STRINGS.queue.deleteModalNote}`
            : STRINGS.queue.deleteModalNote
        }
        errorMsg={deleteError}
        pending={deletePending}
        confirmLabel={STRINGS.queue.deleteModalConfirm}
        pendingLabel={STRINGS.queue.deleteModalPending}
        confirmIcon="trash"
        confirmVariant="dan"
        onClose={() => {
          setDeleteModalOpen(false);
          setDeleteError(null);
        }}
        onConfirm={() => void handleConfirmBulkDelete()}
      />

      <ConfirmDangerModal
        open={resumeConfirmPrinter !== null}
        titleId="queue-resume-confirm-title"
        title={STRINGS.queue.resumeConfirmTitle}
        message={
          resumeConfirmPrinter
            ? STRINGS.queue.resumeConfirmDesc(resumeConfirmPrinter.profile.name)
            : ""
        }
        pending={resumeConfirmPending}
        confirmLabel={STRINGS.queue.resumeConfirmBtn}
        pendingLabel={STRINGS.queue.resumeBtn}
        confirmIcon="play"
        confirmVariant="pri"
        onClose={() => setResumeConfirmPrinter(null)}
        onConfirm={() => void handleConfirmResumeQueue()}
      />

      <BedConfirmModal
        printer={bedModalPrinter}
        bayIndex={bedModalBay}
        lastJob={bedModalLastJob}
        onClose={() => setBedModalPrinterId(null)}
        onConfirmed={() => void refreshQueue()}
      />
    </>
  );
}
