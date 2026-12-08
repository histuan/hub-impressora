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
  HubEvent,
  LoginInput,
  PrintJob,
  SessionUser,
} from "@lapin/shared";
import { hubApi, setUnauthorizedHandler } from "../api/client.js";
import {
  HubApiError,
  type HealthResponse,
  type PrinterWithStatus,
  type WsConnectionState,
} from "../api/types.js";
import { HubSocketClient } from "../api/ws.js";
import { useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";

export interface ToastState {
  message: string;
  tone: "ok" | "err";
  id: number;
}

interface HubContextValue {
  authChecked: boolean;
  bootstrapError: string | null;
  retryBootstrap: () => void;
  user: SessionUser | null;
  sessionExpiredNotice: boolean;
  health: HealthResponse | null;
  printers: PrinterWithStatus[];
  jobs: PrintJob[];
  initialDataLoaded: boolean;
  dataError: string | null;
  loggingOut: boolean;
  wsState: WsConnectionState;
  toast: ToastState | null;
  showToast: (message: string, tone?: "ok" | "err", durationMs?: number) => void;
  login: (input: LoginInput) => Promise<void>;
  logout: () => Promise<void>;
  invalidateSession: (expired?: boolean) => void;
  updateCurrentUser: (user: SessionUser) => void;
  refreshAll: () => Promise<void>;
  confirmBedClear: (printerId: string, input: ConfirmBedInput) => Promise<void>;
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
  const [initialDataLoaded, setInitialDataLoaded] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);
  const [wsState, setWsState] = useState<WsConnectionState>("disconnected");
  const [toast, setToast] = useState<ToastState | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);
  const authEpochRef = useRef(0);
  const cancelGenByPrinterRef = useRef(new Map<string, number>());
  const refreshAbortRef = useRef<AbortController | null>(null);
  const loggingOutRef = useRef(false);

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
    };
  }, []);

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
      authEpochRef.current += 1;
      cancelGenByPrinterRef.current.clear();
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      hideToast();
      setUser(null);
      setPrinters([]);
      setJobs([]);
      setDataError(null);
      setInitialDataLoaded(false);
      setSessionExpiredNotice(expired);
      navigate({ name: "dashboard" }, { replace: true });
    },
    [hideToast, navigate],
  );

  const refreshAll = useCallback(async () => {
    const epoch = authEpochRef.current;
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;

    try {
      const [printerList, jobList, healthRes, meRes] = await Promise.all([
        hubApi.listPrinters(controller.signal),
        hubApi.listJobs({ limit: 100 }, controller.signal),
        hubApi.getHealth(controller.signal).catch(() => null),
        hubApi.getMe(controller.signal).catch(() => undefined),
      ]);
      if (epoch !== authEpochRef.current || controller.signal.aborted) {
        return;
      }
      if (meRes === null) {
        clearAuthenticatedState(true);
        return;
      }
      if (meRes !== undefined) {
        setUser((prev) => {
          if (prev && prev.id !== meRes.id) {
            return meRes;
          }
          return meRes;
        });
      }
      setPrinters(printerList);
      setJobs(jobList);
      if (healthRes) setHealth(healthRes);
      setDataError(null);
      setInitialDataLoaded(true);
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
    }
  }, []);

  const upsertJob = useCallback((job: PrintJob) => {
    setJobs((prev) => {
      const idx = prev.findIndex((j) => j.id === job.id);
      if (idx === -1) {
        return [job, ...prev].slice(0, 100);
      }
      const next = prev.slice();
      next[idx] = job;
      return next;
    });
  }, []);

  const applyEvent = useCallback(
    (event: HubEvent) => {
      if (event.type === "printer.status") {
        setPrinters((prev) =>
          prev.map((item) =>
            item.profile.id === event.status.printerId
              ? { ...item, status: event.status }
              : item,
          ),
        );
        return;
      }
      if (event.type === "printer.bed_state") {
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
                  },
                }
              : item,
          ),
        );
        return;
      }
      if (event.type === "job.updated") {
        upsertJob(event.job);
        return;
      }
      if (event.type === "printer.changed") {
        void refreshAll().catch(() => undefined);
      }
    },
    [upsertJob, refreshAll],
  );

  // Register global 401 handler
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (loggingOutRef.current) return;
      clearAuthenticatedState(true);
    });
    return () => setUnauthorizedHandler(null);
  }, [clearAuthenticatedState]);

  const retryBootstrap = useCallback(() => {
    setBootstrapError(null);
    setAuthChecked(false);
    setBootstrapAttempt((n) => n + 1);
  }, []);

  // Bootstrap session + health on mount (distinguishes 401 from network/5xx outage)
  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    Promise.all([
      hubApi.getHealth(controller.signal).catch(() => null),
      hubApi.getMe(controller.signal),
    ])
      .then(([h, me]) => {
        if (!active) return;
        if (h) setHealth(h);
        setUser(me);
        setBootstrapError(null);
        setAuthChecked(true);
      })
      .catch((err) => {
        if (!active || (err instanceof DOMException && err.name === "AbortError")) {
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
      setWsState("disconnected");
      return;
    }

    setInitialDataLoaded(false);
    setDataError(null);
    void refreshAll().catch((err) => {
      if (err instanceof HubApiError && err.statusCode !== 401) {
        showToast(err.userMessage, "err");
      }
    });

    const socket = new HubSocketClient({
      onEvent: applyEvent,
      onStateChange: setWsState,
      onReconnect: () => {
        void refreshAll().catch(() => undefined);
      },
      onAuthProbe: async () => {
        const probeEpoch = authEpochRef.current;
        if (loggingOutRef.current) {
          return false;
        }
        try {
          const me = await hubApi.getMe();
          if (loggingOutRef.current || probeEpoch !== authEpochRef.current) {
            return false;
          }
          if (!me) {
            clearAuthenticatedState(true);
            return false;
          }
          if (me.id !== userId) {
            // Another tab logged in as a different user: reset scoped state and let useEffect([userId]) reconnect
            authEpochRef.current += 1;
            refreshAbortRef.current?.abort();
            refreshAbortRef.current = null;
            setPrinters([]);
            setJobs([]);
            setDataError(null);
            setInitialDataLoaded(false);
            setUser(me);
            return false;
          }
          setUser(me);
          return true;
        } catch {
          // Network unreachable (e.g., Pi restarting) — keep retrying only for the same session epoch
          return !loggingOutRef.current && probeEpoch === authEpochRef.current;
        }
      },
    });
    socket.connect();

    return () => {
      socket.dispose();
    };
  }, [userId, refreshAll, applyEvent, showToast, clearAuthenticatedState]);

  const login = useCallback(async (input: LoginInput) => {
    const loggedInUser = await hubApi.login(input);
    authEpochRef.current += 1;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    hideToast();
    setPrinters([]);
    setJobs([]);
    setBootstrapError(null);
    setDataError(null);
    setSessionExpiredNotice(false);
    setInitialDataLoaded(false);
    setUser(loggedInUser);
  }, [hideToast]);

  const logout = useCallback(async () => {
    if (loggingOutRef.current) return;
    loggingOutRef.current = true;
    setLoggingOut(true);
    try {
      await hubApi.logout();
      clearAuthenticatedState(false);
    } catch (err) {
      if (err instanceof HubApiError && err.statusCode === 401) {
        clearAuthenticatedState(false);
        return;
      }
      // Do NOT fake logout if server could not confirm cookie/session revocation
      showToast(STRINGS.hubPopover.logoutFailed, "err", 7500);
    } finally {
      loggingOutRef.current = false;
      setLoggingOut(false);
    }
  }, [clearAuthenticatedState, showToast]);

  const invalidateSession = useCallback(
    (expired = false) => {
      clearAuthenticatedState(expired);
    },
    [clearAuthenticatedState],
  );

  const updateCurrentUser = useCallback((updated: SessionUser) => {
    setUser((prev) => (prev && prev.id === updated.id ? updated : prev));
  }, []);

  const confirmBedClear = useCallback(
    async (printerId: string, input: ConfirmBedInput) => {
      const epoch = authEpochRef.current;
      try {
        const updatedProfile = await hubApi.confirmBedClear(printerId, input);
        if (epoch !== authEpochRef.current) return;
        setPrinters((prev) =>
          prev.map((item) =>
            item.profile.id === printerId
              ? { ...item, profile: updatedProfile }
              : item,
          ),
        );
        showToast(STRINGS.bedModal.successToast(updatedProfile.name));
      } catch (err) {
        if (epoch !== authEpochRef.current) return;
        throw err;
      }
    },
    [showToast],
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
