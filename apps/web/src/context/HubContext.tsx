import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ConfirmBedInput,
  EventCursor,
  HubEvent,
  LoginInput,
  PrinterOperationalState,
  PrintJob,
  QueueItem,
  QueueSnapshotResponse,
  SessionUser,
} from "@lapin/shared";
import {
  advanceSessionEpoch,
  getSessionEpoch,
  hubApi,
  setUnauthorizedHandler,
} from "../api/client.js";
import {
  HubApiError,
  type HealthResponse,
  type PrinterWithStatus,
  type WsConnectionState,
} from "../api/types.js";
import { HubSocketClient } from "../api/ws.js";
import {
  beginReconcileRefresh,
  clearReconcileState,
  completeReconcileRefresh,
  createAuthSyncBus,
  createReconcileState,
  endReconcileRefresh,
  hasPendingReconcile,
  markMutationDuringRefresh,
  markReconcileNeeded,
  mergeCurrentUser,
  needsReconcileRetry,
  resolveSnapshotIdentity,
  shouldTriggerReconcile,
  type AuthSyncBus,
  type CurrentUserPatch,
  type ReconcileState,
} from "../core/auth-sync.js";
import { computeNextBedExpiryDelayMs } from "../core/queue-view-model.js";
import { queueActionSession, startInSession } from "./queue-start.js";
import {
  applyLivePrinterStatus,
  clearWsRefreshOverlay,
  createWsRefreshOverlay,
  extractEventCursor,
  mergeJobsWithOverlay,
  mergePrintersWithOverlay,
  needsHelloReconcile,
  recordEventInOverlay,
  upsertJobInList,
  type WsRefreshOverlay,
} from "../core/ws-sync.js";
import { useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";

export interface ToastState {
  message: string;
  tone: "ok" | "err";
  id: number;
}

const EMPTY_QUEUE_SNAPSHOT: QueueSnapshotResponse = {
  items: [],
  modelSummaries: [],
  nextByPrinterId: {},
  serverTime: "",
};

interface HubContextValue {
  authChecked: boolean;
  bootstrapError: string | null;
  retryBootstrap: () => void;
  user: SessionUser | null;
  sessionExpiredNotice: boolean;
  health: HealthResponse | null;
  printers: PrinterWithStatus[];
  jobs: PrintJob[];
  queueSnapshot: QueueSnapshotResponse;
  queueLoaded: boolean;
  queueLoading: boolean;
  queueError: string | null;
  queueReceivedAtMs: number | null;
  queueCursor: EventCursor | null;
  queueDrawerOpen: boolean;
  queueDrawerModel: string | null;
  bedClockMs: number;
  openQueueDrawer: (modelKey?: string | null) => void;
  closeQueueDrawer: () => void;
  refreshQueue: () => Promise<void>;
  startQueuedItem: (
    itemId: string,
    printerId: string,
    confirmWarnings?: boolean,
    confirmedIn?: number,
  ) => Promise<{ job: PrintJob; item: QueueItem } | null>;
  setPrinterQueuePaused: (printerId: string, paused: boolean) => Promise<void>;
  enqueueFromJob: (jobId: string, note?: string | null) => Promise<QueueItem[]>;
  initialDataLoaded: boolean;
  dataError: string | null;
  loggingOut: boolean;
  wsState: WsConnectionState;
  toast: ToastState | null;
  showToast: (message: string, tone?: "ok" | "err", durationMs?: number) => void;
  login: (input: LoginInput) => Promise<void>;
  logout: () => Promise<void>;
  invalidateSession: (expired?: boolean) => void;
  updateCurrentUser: (patch: CurrentUserPatch) => void;
  notifyPasswordChanged: (userId: string) => void;
  refreshAll: () => Promise<void>;
  confirmBedClear: (
    printerId: string,
    input: ConfirmBedInput,
    options?: { silentToast?: boolean },
  ) => Promise<number | null>;
  pausePrinter: (printerId: string) => Promise<void>;
  resumePrinter: (printerId: string) => Promise<void>;
  cancelPrinter: (printerId: string) => Promise<void>;
  resetPrinterError: (printerId: string) => Promise<void>;
  upsertJob: (job: PrintJob) => void;
}

const HubContext = createContext<HubContextValue | null>(null);

export function HubProvider({ children }: { children: ReactNode }) {
  const { navigate } = useRouter();
  const [authChecked, setAuthChecked] = useState(false);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [printers, setPrinters] = useState<PrinterWithStatus[]>([]);
  const [jobs, setJobs] = useState<PrintJob[]>([]);
  const [queueSnapshot, setQueueSnapshot] =
    useState<QueueSnapshotResponse>(EMPTY_QUEUE_SNAPSHOT);
  const [queueLoaded, setQueueLoaded] = useState(false);
  const [queueLoading, setQueueLoading] = useState(false);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [queueReceivedAtMs, setQueueReceivedAtMs] = useState<number | null>(null);
  const [queueCursor, setQueueCursor] = useState<EventCursor | null>(null);
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);
  const [queueDrawerModel, setQueueDrawerModel] = useState<string | null>(null);
  const [bedClockMs, setBedClockMs] = useState<number>(() => Date.now());
  const [initialDataLoaded, setInitialDataLoaded] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [wsState, setWsState] = useState<WsConnectionState>("disconnected");
  const [toast, setToast] = useState<ToastState | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);
  const liveConnectionRef = useRef(false);
  const authEpochRef = useRef(0);
  const currentUserIdRef = useRef<string | null>(null);
  const cancelGenByPrinterRef = useRef(new Map<string, number>());
  const refreshAbortRef = useRef<AbortController | null>(null);
  const queueReadRef = useRef<{
    controller: AbortController;
    checking: Promise<unknown> | null;
  } | null>(null);
  const queueRefreshTimerRef = useRef<number | null>(null);
  const wsOverlayRef = useRef<WsRefreshOverlay>(createWsRefreshOverlay());
  const wsOverlayActiveRef = useRef(false);
  const lastSnapshotCursorsRef = useRef<{
    printers: EventCursor | null;
    jobs: EventCursor | null;
    queue: EventCursor | null;
  }>({ printers: null, jobs: null, queue: null });
  const statusBootIdByPrinterRef = useRef(new Map<string, string>());
  const lastPrinterStateRef = useRef(
    new Map<string, PrinterOperationalState>(),
  );
  const queueDirtyDuringRefreshRef = useRef(false);
  const pendingHelloCursorRef = useRef<EventCursor | null>(null);
  const reconciledHelloKeyRef = useRef<string | null>(null);
  const loggingOutRef = useRef(false);
  const identityPendingRef = useRef(false);
  const reconcileRef = useRef<ReconcileState>(createReconcileState());
  const authSyncBusRef = useRef<AuthSyncBus | null>(null);
  const revalidateAbortRef = useRef<AbortController | null>(null);
  const revalidateDebounceTimerRef = useRef<number | null>(null);
  const lastFocusRevalidateAtRef = useRef(0);

  const clearWsOverlay = useCallback(() => {
    wsOverlayActiveRef.current = false;
    clearWsRefreshOverlay(wsOverlayRef.current);
  }, []);

  const resetSyncCursors = useCallback(() => {
    lastSnapshotCursorsRef.current = { printers: null, jobs: null, queue: null };
    statusBootIdByPrinterRef.current.clear();
    lastPrinterStateRef.current.clear();
    queueDirtyDuringRefreshRef.current = false;
    pendingHelloCursorRef.current = null;
    reconciledHelloKeyRef.current = null;
    clearReconcileState(reconcileRef.current);
  }, []);

  const hideToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      queueReadRef.current?.controller.abort();
      queueReadRef.current = null;
      if (queueRefreshTimerRef.current !== null) {
        window.clearTimeout(queueRefreshTimerRef.current);
        queueRefreshTimerRef.current = null;
      }
      revalidateAbortRef.current?.abort();
      revalidateAbortRef.current = null;
      if (revalidateDebounceTimerRef.current !== null) {
        window.clearTimeout(revalidateDebounceTimerRef.current);
        revalidateDebounceTimerRef.current = null;
      }
      clearWsOverlay();
      resetSyncCursors();
    };
  }, [clearWsOverlay, resetSyncCursors]);

  const showToast = useCallback(
    (message: string, tone: "ok" | "err" = "ok", durationMs = 3600) => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      toastSeqRef.current += 1;
      setToast({ message, tone, id: toastSeqRef.current });
      toastTimerRef.current = window.setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, durationMs);
    },
    [],
  );

  const clearAuthenticatedState = useCallback(
    (expired: boolean) => {
      advanceSessionEpoch();
      authEpochRef.current += 1;
      currentUserIdRef.current = null;
      identityPendingRef.current = false;
      cancelGenByPrinterRef.current.clear();
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      queueReadRef.current?.controller.abort();
      queueReadRef.current = null;
      if (queueRefreshTimerRef.current !== null) {
        window.clearTimeout(queueRefreshTimerRef.current);
        queueRefreshTimerRef.current = null;
      }
      revalidateAbortRef.current?.abort();
      revalidateAbortRef.current = null;
      if (revalidateDebounceTimerRef.current !== null) {
        window.clearTimeout(revalidateDebounceTimerRef.current);
        revalidateDebounceTimerRef.current = null;
      }
      clearWsOverlay();
      resetSyncCursors();
      hideToast();
      setUser(null);
      setPrinters([]);
      setJobs([]);
      setQueueSnapshot(EMPTY_QUEUE_SNAPSHOT);
      setQueueLoaded(false);
      setQueueLoading(false);
      setQueueError(null);
      setQueueReceivedAtMs(null);
      setQueueCursor(null);
      setQueueDrawerOpen(false);
      setQueueDrawerModel(null);
      setDataError(null);
      setInitialDataLoaded(false);
      setSessionExpiredNotice(expired);
      navigate({ name: "dashboard" }, { replace: true });
    },
    [clearWsOverlay, hideToast, navigate, resetSyncCursors],
  );

  const switchAuthenticatedUser = useCallback(
    (nextUser: SessionUser) => {
      advanceSessionEpoch();
      authEpochRef.current += 1;
      currentUserIdRef.current = nextUser.id;
      cancelGenByPrinterRef.current.clear();
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      queueReadRef.current?.controller.abort();
      queueReadRef.current = null;
      if (queueRefreshTimerRef.current !== null) {
        window.clearTimeout(queueRefreshTimerRef.current);
        queueRefreshTimerRef.current = null;
      }
      revalidateAbortRef.current?.abort();
      revalidateAbortRef.current = null;
      if (revalidateDebounceTimerRef.current !== null) {
        window.clearTimeout(revalidateDebounceTimerRef.current);
        revalidateDebounceTimerRef.current = null;
      }
      clearWsOverlay();
      resetSyncCursors();
      setPrinters([]);
      setJobs([]);
      setQueueSnapshot(EMPTY_QUEUE_SNAPSHOT);
      setQueueLoaded(false);
      setQueueLoading(false);
      setQueueError(null);
      setQueueReceivedAtMs(null);
      setQueueCursor(null);
      setQueueDrawerOpen(false);
      setQueueDrawerModel(null);
      setDataError(null);
      setInitialDataLoaded(false);
      setUser(nextUser);
    },
    [clearWsOverlay, resetSyncCursors],
  );

  const readQueue = useCallback(async (forStart = false) => {
    if (identityPendingRef.current) return;
    const epoch = authEpochRef.current;
    const session = getSessionEpoch();
    // Opening the drawer or expiring a bed must not abort the operator's check.
    // Wait for it, then get a fresh snapshot for the new request.
    while (queueReadRef.current?.checking) {
      // Only the original operator handles this request's error.
      await queueReadRef.current.checking.catch(() => undefined);
      if (session !== getSessionEpoch() || loggingOutRef.current || identityPendingRef.current) return;
    }
    queueReadRef.current?.controller.abort();
    const controller = new AbortController();
    const request = hubApi.getQueueWithCursor(controller.signal);
    const read = {
      controller,
      checking: forStart ? request : null,
    };
    queueReadRef.current = read;
    setQueueLoading(true);
    try {
      const { snapshot, cursor } = await request;
      if (epoch !== authEpochRef.current || session !== getSessionEpoch() || controller.signal.aborted) {
        return;
      }
      const prevCursor = lastSnapshotCursorsRef.current.queue;
      const isStale =
        cursor !== null &&
        prevCursor !== null &&
        cursor.bootId === prevCursor.bootId &&
        cursor.seq < prevCursor.seq;
      if (!isStale) {
        setQueueSnapshot(snapshot);
        setQueueLoaded(true);
        setQueueReceivedAtMs(Date.now());
        setQueueCursor(cursor);
        lastSnapshotCursorsRef.current = {
          ...lastSnapshotCursorsRef.current,
          queue: cursor,
        };
        setQueueError(null);
        return snapshot;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (epoch !== authEpochRef.current || session !== getSessionEpoch() || controller.signal.aborted) {
        return;
      }
      setQueueError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
      if (forStart) throw err;
    } finally {
      if (queueReadRef.current === read) {
        queueReadRef.current = null;
        if (epoch === authEpochRef.current) {
          setQueueLoading(false);
        }
      }
    }
  }, []);

  const refreshQueue = useCallback(async () => {
    await readQueue();
  }, [readQueue]);

  const scheduleQueueRefresh = useCallback(() => {
    if (queueRefreshTimerRef.current !== null) {
      window.clearTimeout(queueRefreshTimerRef.current);
    }
    queueRefreshTimerRef.current = window.setTimeout(() => {
      queueRefreshTimerRef.current = null;
      void refreshQueue();
    }, 60);
  }, [refreshQueue]);

  // Precision single-shot timer: immediately ticks `bedClockMs` and refreshes queue the moment
  // the soonest `clear_confirmed` printer's server-computed `bedConfirmExpiresAt` expires.
  // A01: Also reconciles immediately (delay 0) if telemetry arrived just after expiry while
  // `bedClockMs` still precedes `bedConfirmExpiresAt`.
  useEffect(() => {
    const nowMs = Date.now();
    const delayMs = computeNextBedExpiryDelayMs(printers, nowMs, bedClockMs);
    if (delayMs === null) {
      return;
    }
    if (delayMs === 0) {
      setBedClockMs(nowMs);
      void refreshQueue();
      return;
    }
    const timer = window.setTimeout(() => {
      setBedClockMs(Date.now());
      void refreshQueue();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [printers, bedClockMs, refreshQueue]);

  const refreshAll = useCallback(async () => {
    const epoch = authEpochRef.current;
    const session = getSessionEpoch();
    const verifyIdentity = identityPendingRef.current;
    const reconcileToken = beginReconcileRefresh(reconcileRef.current, epoch);
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    if (!wsOverlayActiveRef.current) {
      clearWsRefreshOverlay(wsOverlayRef.current);
      wsOverlayActiveRef.current = true;
    }
    queueDirtyDuringRefreshRef.current = false;

    let reconcileAfterFinally = false;
    let refreshQueueAfterFinally = false;
    setQueueLoading(true);
    try {
      const [printersRes, jobsRes, queueOutcome, healthRes, meRes] =
        await Promise.all([
          hubApi.listPrintersWithCursor(controller.signal),
          hubApi.listJobsWithCursor({ limit: 100 }, controller.signal),
          hubApi
            .getQueueWithCursor(controller.signal)
            .then(
              (data) => ({ ok: true as const, data }),
              (error: unknown) => ({ ok: false as const, error }),
            ),
          hubApi.getHealth(controller.signal).catch(() => null),
          hubApi
            .getMe(controller.signal, { preserveCookieOn401: true })
            .catch(() => undefined),
        ]);
      if (
        epoch !== authEpochRef.current ||
        controller.signal.aborted ||
        loggingOutRef.current
      ) {
        return;
      }
      if (session !== getSessionEpoch()) {
        // A login broadcast superseded this snapshot, including its /me probe.
        reconcileAfterFinally = true;
        return;
      }
      const identity = resolveSnapshotIdentity(
        currentUserIdRef.current,
        meRes,
        verifyIdentity || identityPendingRef.current,
      );
      if (identity === "discard") {
        if (
          !identityPendingRef.current &&
          hasPendingReconcile(reconcileRef.current, epoch)
        ) {
          reconcileAfterFinally = true;
        }
        return;
      }
      if (identity === "expired") {
        clearAuthenticatedState(true);
        return;
      }
      if (meRes) {
        identityPendingRef.current = false;
        if (identity === "switch") {
          hideToast();
          switchAuthenticatedUser(meRes);
          return;
        }
        currentUserIdRef.current = meRes.id;
        setUser(meRes);
      }
      if (needsReconcileRetry(reconcileRef.current, reconcileToken)) {
        reconcileAfterFinally = true;
        return;
      }
      const mergedPrinters = mergePrintersWithOverlay(
        printersRes.printers,
        printersRes.cursor,
        wsOverlayRef.current,
      );
      statusBootIdByPrinterRef.current.clear();
      lastPrinterStateRef.current.clear();
      for (const item of mergedPrinters) {
        if (printersRes.cursor) {
          statusBootIdByPrinterRef.current.set(
            item.profile.id,
            printersRes.cursor.bootId,
          );
        }
        lastPrinterStateRef.current.set(item.profile.id, item.status.state);
      }
      setPrinters(mergedPrinters);
      setJobs(
        mergeJobsWithOverlay(
          jobsRes.jobs,
          jobsRes.cursor,
          wsOverlayRef.current,
        ),
      );
      let nextQueueCursor = lastSnapshotCursorsRef.current.queue;
      if (queueOutcome.ok) {
        const queueRes = queueOutcome.data;
        const isStaleQueue =
          queueRes.cursor !== null &&
          nextQueueCursor !== null &&
          queueRes.cursor.bootId === nextQueueCursor.bootId &&
          queueRes.cursor.seq < nextQueueCursor.seq;
        if (!isStaleQueue) {
          setQueueSnapshot(queueRes.snapshot);
          setQueueLoaded(true);
          setQueueReceivedAtMs(Date.now());
          setQueueCursor(queueRes.cursor);
          nextQueueCursor = queueRes.cursor;
          setQueueError(null);
        }
      } else {
        const err = queueOutcome.error;
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          setQueueError(
            err instanceof HubApiError
              ? err.userMessage
              : STRINGS.errors.NETWORK_ERROR,
          );
        }
      }
      if (queueDirtyDuringRefreshRef.current) {
        refreshQueueAfterFinally = true;
      }
      setBedClockMs(Date.now());
      lastSnapshotCursorsRef.current = {
        printers: printersRes.cursor,
        jobs: jobsRes.cursor,
        queue: nextQueueCursor,
      };
      const pendingHello = pendingHelloCursorRef.current;
      pendingHelloCursorRef.current = null;
      if (
        pendingHello &&
        needsHelloReconcile(pendingHello, [
          printersRes.cursor,
          jobsRes.cursor,
          nextQueueCursor,
        ])
      ) {
        const helloKey = `${pendingHello.bootId}:${pendingHello.seq}`;
        if (reconciledHelloKeyRef.current !== helloKey) {
          reconciledHelloKeyRef.current = helloKey;
          reconcileAfterFinally = true;
        }
      }
      if (healthRes) setHealth(healthRes);
      setDataError(null);
      setInitialDataLoaded(true);
      if (queueOutcome.ok) {
        completeReconcileRefresh(reconcileRef.current, reconcileToken);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (epoch !== authEpochRef.current) {
        return;
      }
      setDataError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
      throw err;
    } finally {
      endReconcileRefresh(reconcileRef.current, reconcileToken);
      if (refreshAbortRef.current === controller) {
        refreshAbortRef.current = null;
        clearWsOverlay();
        if (epoch === authEpochRef.current && queueReadRef.current === null) {
          setQueueLoading(false);
        }
        if (
          reconcileAfterFinally &&
          epoch === authEpochRef.current &&
          !loggingOutRef.current
        ) {
          void refreshAll().catch(() => undefined);
        } else if (refreshQueueAfterFinally && epoch === authEpochRef.current) {
          scheduleQueueRefresh();
        }
      }
    }
  }, [clearAuthenticatedState, clearWsOverlay, hideToast, scheduleQueueRefresh, switchAuthenticatedUser]);

  const revalidateSession = useCallback(
    async (source: "broadcast" | "focus") => {
      if (loggingOutRef.current) return;
      // Another tab may already have replaced the cookie. A failed /me does
      // not authorize the still-mounted view to confirm a bed or start a job.
      if (source === "broadcast") identityPendingRef.current = true;
      if (source === "focus") {
        if (currentUserIdRef.current === null) return;
        const now = Date.now();
        if (now - lastFocusRevalidateAtRef.current < 1500) {
          return;
        }
        lastFocusRevalidateAtRef.current = now;
      } else {
        if (revalidateDebounceTimerRef.current !== null) {
          window.clearTimeout(revalidateDebounceTimerRef.current);
          revalidateDebounceTimerRef.current = null;
        }
        lastFocusRevalidateAtRef.current = Date.now();
      }

      const epoch = authEpochRef.current;
      const session = getSessionEpoch();
      revalidateAbortRef.current?.abort();
      const controller = new AbortController();
      revalidateAbortRef.current = controller;
      try {
        const me = await hubApi.getMe(controller.signal, {
          preserveCookieOn401: source === "focus",
        });
        if (
          controller.signal.aborted ||
          epoch !== authEpochRef.current ||
          session !== getSessionEpoch() ||
          loggingOutRef.current
        ) {
          return;
        }
        if (me === null) {
          if (currentUserIdRef.current !== null) {
            clearAuthenticatedState(true);
          }
          return;
        }
        identityPendingRef.current = false;
        if (currentUserIdRef.current !== me.id) {
          hideToast();
          setBootstrapError(null);
          setSessionExpiredNotice(false);
          switchAuthenticatedUser(me);
          return;
        }
        currentUserIdRef.current = me.id;
        setUser((prev) => (prev && prev.id === me.id ? me : prev));
        if (shouldTriggerReconcile(reconcileRef.current, epoch)) {
          void refreshAll().catch(() => undefined);
        }
      } catch {
        // Transient network / 5xx error during background revalidation must not log out
      } finally {
        if (revalidateAbortRef.current === controller) {
          revalidateAbortRef.current = null;
        }
      }
    },
    [clearAuthenticatedState, hideToast, refreshAll, switchAuthenticatedUser],
  );

  const upsertJob = useCallback((job: PrintJob) => {
    setJobs((prev) => upsertJobInList(prev, job));
  }, []);

  const applyEvent = useCallback(
    (event: HubEvent) => {
      if (event.type === "hub.hello") {
        const helloCursor = extractEventCursor(event);
        if (!helloCursor) {
          return;
        }
        if (wsOverlayActiveRef.current) {
          pendingHelloCursorRef.current = helloCursor;
          return;
        }
        const last = lastSnapshotCursorsRef.current;
        if (
          needsHelloReconcile(helloCursor, [
            last.printers,
            last.jobs,
            last.queue,
          ])
        ) {
          const helloKey = `${helloCursor.bootId}:${helloCursor.seq}`;
          if (reconciledHelloKeyRef.current !== helloKey) {
            reconciledHelloKeyRef.current = helloKey;
            void refreshAll().catch(() => undefined);
          }
        }
        return;
      }
      if (wsOverlayActiveRef.current) {
        recordEventInOverlay(wsOverlayRef.current, event);
      }
      if (event.type === "printer.status") {
        const printerId = event.status.printerId;
        const eventBootId = extractEventCursor(event)?.bootId ?? null;
        const knownBootId =
          statusBootIdByPrinterRef.current.get(printerId) ?? null;
        if (eventBootId !== null) {
          statusBootIdByPrinterRef.current.set(printerId, eventBootId);
        }
        const priorState = lastPrinterStateRef.current.get(printerId);
        const stateChanged =
          priorState !== undefined && priorState !== event.status.state;
        lastPrinterStateRef.current.set(printerId, event.status.state);
        setPrinters((prev) => applyLivePrinterStatus(prev, event, knownBootId));
        if (stateChanged) {
          if (wsOverlayActiveRef.current) {
            queueDirtyDuringRefreshRef.current = true;
          }
          scheduleQueueRefresh();
        }
        return;
      }
      if (event.type === "printer.bed_state") {
        if (wsOverlayActiveRef.current) {
          queueDirtyDuringRefreshRef.current = true;
        }
        setPrinters((prev) =>
          prev.map((item) =>
            item.profile.id === event.printerId
              ? {
                  ...item,
                  profile: {
                    ...item.profile,
                    bedState: event.bedState,
                    bedConfirmedBy: event.bedConfirmedBy,
                    bedConfirmedAt: event.bedConfirmedAt,
                    ...(event.bedConfirmExpiresAt !== undefined
                      ? { bedConfirmExpiresAt: event.bedConfirmExpiresAt }
                      : event.bedState !== "clear_confirmed"
                        ? { bedConfirmExpiresAt: null }
                        : {}),
                  },
                }
              : item,
          ),
        );
        setBedClockMs(Date.now());
        scheduleQueueRefresh();
        return;
      }
      if (event.type === "job.updated") {
        if (wsOverlayActiveRef.current) {
          queueDirtyDuringRefreshRef.current = true;
        }
        upsertJob(event.job);
        scheduleQueueRefresh();
        return;
      }
      if (event.type === "queue.updated") {
        if (wsOverlayActiveRef.current) {
          queueDirtyDuringRefreshRef.current = true;
        }
        scheduleQueueRefresh();
        return;
      }
      if (event.type === "printer.changed") {
        void refreshAll().catch(() => undefined);
      }
    },
    [upsertJob, refreshAll, scheduleQueueRefresh],
  );

  // Register global 401 handler
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (loggingOutRef.current) return;
      clearAuthenticatedState(true);
    });
    return () => setUnauthorizedHandler(null);
  }, [clearAuthenticatedState]);

  // Synchronize login / logout / account switch across tabs and revalidate on focus/visibility
  useEffect(() => {
    const bus = createAuthSyncBus({
      onMessage: (msg) => {
        if (loggingOutRef.current) return;
        if (msg.type === "logout") {
          if (currentUserIdRef.current !== null) {
            clearAuthenticatedState(false);
          } else {
            advanceSessionEpoch();
            authEpochRef.current += 1;
            revalidateAbortRef.current?.abort();
            revalidateAbortRef.current = null;
            if (revalidateDebounceTimerRef.current !== null) {
              window.clearTimeout(revalidateDebounceTimerRef.current);
              revalidateDebounceTimerRef.current = null;
            }
            setSessionExpiredNotice(false);
          }
          return;
        }
        if (msg.type === "password_changed") {
          advanceSessionEpoch();
          if (currentUserIdRef.current !== null) {
            void revalidateSession("broadcast");
          }
          return;
        }
        if (msg.type === "login") {
          advanceSessionEpoch();
          void revalidateSession("broadcast");
        }
      },
    });
    authSyncBusRef.current = bus;

    const scheduleFocusRevalidate = () => {
      if (
        document.visibilityState === "hidden" ||
        currentUserIdRef.current === null ||
        loggingOutRef.current
      ) {
        return;
      }
      if (revalidateDebounceTimerRef.current !== null) {
        window.clearTimeout(revalidateDebounceTimerRef.current);
      }
      revalidateDebounceTimerRef.current = window.setTimeout(() => {
        revalidateDebounceTimerRef.current = null;
        void revalidateSession("focus");
      }, 250);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        scheduleFocusRevalidate();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", scheduleFocusRevalidate);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", scheduleFocusRevalidate);
      if (revalidateDebounceTimerRef.current !== null) {
        window.clearTimeout(revalidateDebounceTimerRef.current);
        revalidateDebounceTimerRef.current = null;
      }
      bus.dispose();
      if (authSyncBusRef.current === bus) {
        authSyncBusRef.current = null;
      }
    };
  }, [clearAuthenticatedState, revalidateSession]);

  const retryBootstrap = useCallback(() => {
    setBootstrapError(null);
    setAuthChecked(false);
    setBootstrapAttempt((n) => n + 1);
  }, []);

  // Bootstrap session + health on mount (distinguishes 401 from network/5xx outage)
  useEffect(() => {
    const controller = new AbortController();
    const bootEpoch = authEpochRef.current;
    let active = true;

    Promise.all([
      hubApi.getHealth(controller.signal).catch(() => null),
      hubApi.getMe(controller.signal),
    ])
      .then(([h, me]) => {
        if (!active) return;
        if (h) setHealth(h);
        if (bootEpoch === authEpochRef.current) {
          currentUserIdRef.current = me?.id ?? null;
          setUser(me);
        }
        setBootstrapError(null);
        setAuthChecked(true);
      })
      .catch((err) => {
        if (!active || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        if (bootEpoch !== authEpochRef.current) {
          setAuthChecked(true);
          return;
        }
        setBootstrapError(
          err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
        );
        setAuthChecked(true);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [bootstrapAttempt]);

  // Load printers/jobs and open WebSocket whenever authenticated
  const userId = user?.id ?? null;
  useEffect(() => {
    if (!userId) {
      liveConnectionRef.current = false;
      setWsState("disconnected");
      return;
    }

    setInitialDataLoaded(false);
    setDataError(null);
    clearWsRefreshOverlay(wsOverlayRef.current);
    wsOverlayActiveRef.current = true;
    void refreshAll().catch((err) => {
      if (err instanceof HubApiError && err.statusCode !== 401) {
        showToast(err.userMessage, "err");
      }
    });

    const socket = new HubSocketClient({
      onEvent: applyEvent,
      onStateChange: (state) => {
        liveConnectionRef.current = state === "connected";
        setWsState(state);
      },
      onReconnect: () => {
        void refreshAll().catch(() => undefined);
      },
      onAuthProbe: async (probeContext) => {
        const probeEpoch = authEpochRef.current;
        const session = getSessionEpoch();
        if (loggingOutRef.current) {
          return false;
        }
        try {
          const me = await hubApi.getMe(undefined, {
            preserveCookieOn401: Boolean(probeContext?.allowRetry),
          });
          if (loggingOutRef.current || probeEpoch !== authEpochRef.current) {
            return false;
          }
          if (session !== getSessionEpoch()) return true;
          if (!me) {
            if (probeContext?.allowRetry) {
              return "retry";
            }
            clearAuthenticatedState(true);
            return false;
          }
          identityPendingRef.current = false;
          if (me.id !== userId) {
            // Another tab logged in as a different user: reset scoped state and let useEffect([userId]) reconnect
            switchAuthenticatedUser(me);
            return false;
          }
          currentUserIdRef.current = me.id;
          setUser(me);
          if (shouldTriggerReconcile(reconcileRef.current, probeEpoch)) {
            void refreshAll().catch(() => undefined);
          }
          return true;
        } catch {
          // Network unreachable (e.g., Pi restarting) — keep retrying only for the same session epoch
          return !loggingOutRef.current && probeEpoch === authEpochRef.current;
        }
      },
    });
    socket.connect();

    return () => {
      liveConnectionRef.current = false;
      socket.dispose();
    };
  }, [
    userId,
    refreshAll,
    applyEvent,
    showToast,
    clearAuthenticatedState,
    switchAuthenticatedUser,
  ]);

  const login = useCallback(
    async (input: LoginInput) => {
      const loggedInUser = await hubApi.login(input);
      identityPendingRef.current = false;
      hideToast();
      setBootstrapError(null);
      setSessionExpiredNotice(false);
      switchAuthenticatedUser(loggedInUser);
      authSyncBusRef.current?.publish("login", loggedInUser.id);
    },
    [hideToast, switchAuthenticatedUser],
  );

  const logout = useCallback(async () => {
    if (loggingOutRef.current) return;
    const epoch = authEpochRef.current;
    loggingOutRef.current = true;
    setLoggingOut(true);
    try {
      await hubApi.logout();
      clearAuthenticatedState(false);
      authSyncBusRef.current?.publish("logout", null);
      return;
    } catch (err) {
      if (err instanceof HubApiError && err.statusCode === 401) {
        clearAuthenticatedState(false);
        authSyncBusRef.current?.publish("logout", null);
        return;
      }
      // Do NOT fake logout if server could not confirm cookie/session revocation
      if (epoch === authEpochRef.current) {
        identityPendingRef.current = true;
        markReconcileNeeded(reconcileRef.current, epoch);
        queueReadRef.current?.controller.abort();
        showToast(STRINGS.hubPopover.logoutFailed, "err", 7500);
      }
    } finally {
      loggingOutRef.current = false;
      setLoggingOut(false);
    }
    // A command may have completed while logout suppressed its result. Read
    // the current account and machine state, never replay the command.
    if (epoch === authEpochRef.current) {
      await refreshAll().catch(() => undefined);
    }
  }, [clearAuthenticatedState, refreshAll, showToast]);

  const invalidateSession = useCallback(
    (expired = false) => {
      clearAuthenticatedState(expired);
      if (!expired) {
        authSyncBusRef.current?.publish("logout", null);
      }
    },
    [clearAuthenticatedState],
  );

  const updateCurrentUser = useCallback((patch: CurrentUserPatch) => {
    setUser((prev) => mergeCurrentUser(prev, patch));
  }, []);

  const notifyPasswordChanged = useCallback((changedUserId: string) => {
    authSyncBusRef.current?.publish("password_changed", changedUserId);
  }, []);

  const openQueueDrawer = useCallback(
    (modelKey?: string | null) => {
      setQueueDrawerModel(modelKey ?? null);
      setQueueDrawerOpen(true);
      void refreshQueue();
    },
    [refreshQueue],
  );

  const closeQueueDrawer = useCallback(() => {
    setQueueDrawerOpen(false);
    setQueueDrawerModel(null);
  }, []);

  const actionSession = useCallback((confirmedIn?: number) => queueActionSession(
    loggingOutRef.current || currentUserIdRef.current === null ? null : getSessionEpoch(),
    identityPendingRef.current,
    confirmedIn,
  ), []);

  const noteSuppressedMutation = useCallback(
    (epoch: number) => {
      if (epoch !== authEpochRef.current) return;
      markReconcileNeeded(reconcileRef.current, epoch);
      if (
        !loggingOutRef.current &&
        !identityPendingRef.current &&
        shouldTriggerReconcile(reconcileRef.current, epoch)
      ) {
        void refreshAll().catch(() => undefined);
      }
    },
    [refreshAll],
  );

  const confirmBedClear = useCallback(
    async (
      printerId: string,
      input: ConfirmBedInput,
      options?: { silentToast?: boolean },
    ) => {
      const epoch = authEpochRef.current;
      const session = actionSession();
      if (session === null) return null;
      let updatedProfile;
      try {
        updatedProfile = await hubApi.confirmBedClear(printerId, input);
      } catch (err) {
        if (session !== getSessionEpoch() || loggingOutRef.current || identityPendingRef.current) {
          if (!(err instanceof HubApiError && err.statusCode >= 400 && err.statusCode < 500)) {
            noteSuppressedMutation(epoch);
          }
          return null;
        }
        throw err;
      }
      if (session !== getSessionEpoch() || loggingOutRef.current || identityPendingRef.current) {
        noteSuppressedMutation(epoch);
        return null;
      }
      setPrinters((prev) =>
        prev.map((item) =>
          item.profile.id === printerId
            ? { ...item, profile: updatedProfile }
            : item,
        ),
      );
      setBedClockMs(Date.now());
      markMutationDuringRefresh(reconcileRef.current, epoch);
      void refreshQueue();
      if (!options?.silentToast) {
        showToast(STRINGS.bedModal.successToast(updatedProfile.name));
      }
      return session;
    },
    [actionSession, noteSuppressedMutation, showToast, refreshQueue],
  );

  const startQueuedItem = useCallback(
    async (
      itemId: string,
      printerId: string,
      confirmWarnings = false,
      confirmedIn?: number,
    ): Promise<{ job: PrintJob; item: QueueItem } | null> => {
      const epoch = authEpochRef.current;
      const session = actionSession(confirmedIn);
      if (session === null) return null;
      const isCurrent = () =>
        session === getSessionEpoch() && !loggingOutRef.current && !identityPendingRef.current;
      let sent = false;
      try {
        const result = await startInSession(
          printerId, itemId, isCurrent,
          liveConnectionRef.current ? null : () => readQueue(true),
          () => {
            sent = true;
            return hubApi.startQueuedItem(itemId, { printerId, confirmWarnings });
          },
          () => noteSuppressedMutation(epoch),
        );
        if (!result || !isCurrent()) return null;
        upsertJob(result.job);
        return result;
      } finally {
        if (sent && isCurrent()) {
          markMutationDuringRefresh(reconcileRef.current, epoch);
          void refreshQueue();
        }
      }
    },
    [actionSession, noteSuppressedMutation, upsertJob, refreshQueue, readQueue],
  );

  const setPrinterQueuePaused = useCallback(
    async (printerId: string, paused: boolean) => {
      const epoch = authEpochRef.current;
      const updated = await hubApi.setPrinterQueuePaused(printerId, paused);
      if (epoch !== authEpochRef.current) return;
      setPrinters((prev) =>
        prev.map((item) =>
          item.profile.id === printerId ? { ...item, profile: updated } : item,
        ),
      );
      void refreshQueue();
      showToast(STRINGS.queue.pausedToast(updated.name, paused));
    },
    [showToast, refreshQueue],
  );

  const enqueueFromJob = useCallback(
    async (jobId: string, note?: string | null): Promise<QueueItem[]> => {
      const epoch = authEpochRef.current;
      const items = await hubApi.enqueueFromJob(jobId, note ? { note } : {});
      if (epoch === authEpochRef.current) {
        void refreshQueue();
      }
      return items;
    },
    [refreshQueue],
  );

  const pausePrinter = useCallback(
    async (printerId: string) => {
      const epoch = authEpochRef.current;
      const cancelGen = cancelGenByPrinterRef.current.get(printerId) ?? 0;
      const target = printers.find((p) => p.profile.id === printerId);
      try {
        await hubApi.pausePrinter(printerId);
        if (
          epoch !== authEpochRef.current ||
          cancelGen !== (cancelGenByPrinterRef.current.get(printerId) ?? 0)
        ) {
          return;
        }
        if (target) showToast(STRINGS.toasts.paused(target.profile.name));
      } catch (err) {
        if (
          epoch !== authEpochRef.current ||
          cancelGen !== (cancelGenByPrinterRef.current.get(printerId) ?? 0)
        ) {
          return;
        }
        throw err;
      }
    },
    [printers, showToast],
  );

  const resumePrinter = useCallback(
    async (printerId: string) => {
      const epoch = authEpochRef.current;
      const cancelGen = cancelGenByPrinterRef.current.get(printerId) ?? 0;
      const target = printers.find((p) => p.profile.id === printerId);
      try {
        await hubApi.resumePrinter(printerId);
        if (
          epoch !== authEpochRef.current ||
          cancelGen !== (cancelGenByPrinterRef.current.get(printerId) ?? 0)
        ) {
          return;
        }
        if (target) showToast(STRINGS.toasts.resumed(target.profile.name));
      } catch (err) {
        if (
          epoch !== authEpochRef.current ||
          cancelGen !== (cancelGenByPrinterRef.current.get(printerId) ?? 0)
        ) {
          return;
        }
        throw err;
      }
    },
    [printers, showToast],
  );

  const cancelPrinter = useCallback(
    async (printerId: string) => {
      const epoch = authEpochRef.current;
      cancelGenByPrinterRef.current.set(
        printerId,
        (cancelGenByPrinterRef.current.get(printerId) ?? 0) + 1,
      );
      const target = printers.find((p) => p.profile.id === printerId);
      try {
        await hubApi.cancelPrinter(printerId);
        if (epoch !== authEpochRef.current) return;
        if (target) showToast(STRINGS.toasts.canceled(target.profile.name));
      } catch (err) {
        if (epoch !== authEpochRef.current) return;
        throw err;
      }
    },
    [printers, showToast],
  );

  const resetPrinterError = useCallback(
    async (printerId: string) => {
      const epoch = authEpochRef.current;
      cancelGenByPrinterRef.current.set(
        printerId,
        (cancelGenByPrinterRef.current.get(printerId) ?? 0) + 1,
      );
      try {
        const updated = await hubApi.resetPrinterError(printerId);
        if (epoch !== authEpochRef.current) return;
        setPrinters((prev) =>
          prev.map((item) =>
            item.profile.id === printerId ? updated : item,
          ),
        );
        showToast(STRINGS.toasts.errorReset(updated.profile.name));
      } catch (err) {
        if (epoch !== authEpochRef.current) return;
        throw err;
      }
    },
    [showToast],
  );

  const value = useMemo<HubContextValue>(
    () => ({
      authChecked,
      bootstrapError,
      retryBootstrap,
      user,
      sessionExpiredNotice,
      health,
      printers,
      jobs,
      queueSnapshot,
      queueLoaded,
      queueLoading,
      queueError,
      queueReceivedAtMs,
      queueCursor,
      queueDrawerOpen,
      queueDrawerModel,
      bedClockMs,
      openQueueDrawer,
      closeQueueDrawer,
      refreshQueue,
      startQueuedItem,
      setPrinterQueuePaused,
      enqueueFromJob,
      initialDataLoaded,
      dataError,
      loggingOut,
      wsState,
      toast,
      showToast,
      login,
      logout,
      invalidateSession,
      updateCurrentUser,
      notifyPasswordChanged,
      refreshAll,
      confirmBedClear,
      pausePrinter,
      resumePrinter,
      cancelPrinter,
      resetPrinterError,
      upsertJob,
    }),
    [
      authChecked,
      bootstrapError,
      retryBootstrap,
      user,
      sessionExpiredNotice,
      health,
      printers,
      jobs,
      queueSnapshot,
      queueLoaded,
      queueLoading,
      queueError,
      queueReceivedAtMs,
      queueCursor,
      queueDrawerOpen,
      queueDrawerModel,
      bedClockMs,
      openQueueDrawer,
      closeQueueDrawer,
      refreshQueue,
      startQueuedItem,
      setPrinterQueuePaused,
      enqueueFromJob,
      initialDataLoaded,
      dataError,
      loggingOut,
      wsState,
      toast,
      showToast,
      login,
      logout,
      invalidateSession,
      updateCurrentUser,
      notifyPasswordChanged,
      refreshAll,
      confirmBedClear,
      pausePrinter,
      resumePrinter,
      cancelPrinter,
      resetPrinterError,
      upsertJob,
    ],
  );

  return <HubContext.Provider value={value}>{children}</HubContext.Provider>;
}

export function useHub(): HubContextValue {
  const ctx = useContext(HubContext);
  if (!ctx) {
    throw new Error("useHub must be used inside HubProvider");
  }
  return ctx;
}
