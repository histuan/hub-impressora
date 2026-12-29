import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import type { PrinterWithStatus } from "../api/types.js";
import { getSessionEpoch, hubApi } from "../api/client.js";
import { formatClock } from "../core/formatters.js";
import {
  cameraSchedule,
  FRAME_STALE_MS,
  type CameraTurn,
} from "../lib/camera-schedule.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export type CameraLoadState = "loading" | "loaded" | "stale" | "error" | "unavailable";

export interface CameraViewProps {
  printer: PrinterWithStatus;
  compact?: boolean;
  autoRefreshMs?: number | undefined;
  onExpand?: (() => void) | undefined;
  showRefreshButton?: boolean | undefined;
  onRefreshed?: (() => void) | undefined;
  externalTick?: number | undefined;
  onLoadStateChange?: ((state: CameraLoadState) => void) | undefined;
}

export function printerHasCamera(printer: PrinterWithStatus): boolean {
  if (typeof printer.hasCamera === "boolean") {
    return printer.hasCamera;
  }
  return Boolean(printer.profile.cameraUrl);
}

export function CameraView(props: CameraViewProps) {
  const { printer, onLoadStateChange } = props;
  const hasCamera = printerHasCamera(printer);

  useEffect(() => {
    if (!hasCamera) onLoadStateChange?.("unavailable");
  }, [printer.profile.id, hasCamera, onLoadStateChange]);

  // A camera that comes back, or another printer's, starts with no photo, time or failure.
  if (hasCamera) return <CameraFrame key={printer.profile.id} {...props} />;

  return (
    <div className="cam cam-empty">
      <div className="cam-empty-inner">
        <div className="cam-empty-ic" aria-hidden="true">
          <Icon name="camera-off" />
        </div>
        <div className="cam-empty-copy">
          <strong>{STRINGS.camera.noCameraTitle}</strong>
          <span>{STRINGS.camera.noCameraDesc}</span>
        </div>
      </div>
    </div>
  );
}

function CameraFrame({
  printer,
  compact = false,
  autoRefreshMs = 0,
  onExpand,
  showRefreshButton = false,
  onRefreshed,
  externalTick = 0,
  onLoadStateChange,
}: CameraViewProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const refreshBtnRef = useRef<HTMLButtonElement | null>(null);
  const expandBtnRef = useRef<HTMLButtonElement | null>(null);
  const turnRef = useRef<CameraTurn | null>(null);
  const [requestedAt, setRequestedAt] = useState<number | null>(null);
  const [receivedAt, setReceivedAt] = useState<number | null>(null);
  const [stale, setStale] = useState(false);
  const [failed, setFailed] = useState(false);
  const failedRef = useRef(failed);
  failedRef.current = failed;
  const restoreFocusRef = useRef(false);
  const [spinning, setSpinning] = useState(false);
  const spinTimerRef = useRef<number | null>(null);
  const prevExternalTickRef = useRef(externalTick);
  const manualRefreshPendingRef = useRef(false);

  // Remember when focus lived inside this camera right before its control unmounts.
  const setFailedPreservingFocus = useCallback((nextFailed: boolean) => {
    if (failedRef.current !== nextFailed) {
      const active = document.activeElement;
      const frame = frameRef.current;
      if (active && frame && typeof frame.contains === "function" && frame.contains(active as Node)) {
        restoreFocusRef.current = true;
      }
    }
    setFailed(nextFailed);
  }, []);

  useLayoutEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const frame = frameRef.current;
    if (!frame || typeof frame.contains !== "function") return;
    // Restore only if focus dropped because our button unmounted; never steal from another field, camera, or modal.
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) {
      return;
    }
    const target = failed
      ? retryBtnRef.current
      : (refreshBtnRef.current ??
        expandBtnRef.current ??
        frame.closest<HTMLElement>("dialog[open]"));
    target?.focus?.({ preventScroll: true });
  }, [failed]);

  useEffect(() => {
    if (compact) onLoadStateChange?.("loading");
  }, [compact, onLoadStateChange]);

  const isActive =
    printer.status.state === "printing" || printer.status.state === "heating";
  const isPaused = printer.status.state === "paused";
  const isOffline = printer.status.state === "offline";

  useEffect(() => {
    if (!frameRef.current) return;
    const turn = cameraSchedule.add(
      frameRef.current,
      () => setRequestedAt((last) => Math.max(Date.now(), (last ?? 0) + 1)),
      getSessionEpoch(),
    );
    turnRef.current = turn;
    return () => {
      turnRef.current = null;
      cameraSchedule.remove(turn);
    };
  }, []);

  useEffect(() => {
    if (!turnRef.current) return;
    turnRef.current.repeatMs = isOffline ? 0 : autoRefreshMs;
    turnRef.current.refreshOnReturn = !isOffline;
  }, [autoRefreshMs, isOffline]);

  const refreshNow = useCallback(() => {
    if (!turnRef.current) return;
    manualRefreshPendingRef.current = true;
    setFailedPreservingFocus(false);
    cameraSchedule.start(turnRef.current);
  }, [setFailedPreservingFocus]);

  useEffect(() => {
    return () => {
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (prevExternalTickRef.current !== externalTick) {
      prevExternalTickRef.current = externalTick;
      refreshNow();
    }
  }, [externalTick, refreshNow]);

  useEffect(() => {
    // A failure stays on screen until a photo arrives or someone tries again.
    if (!compact && !failed) onLoadStateChange?.("loading");
  }, [requestedAt, compact, onLoadStateChange]);

  useEffect(() => {
    if (receivedAt === null) return;
    // Age of the last successfully received frame, not a camera capture time.
    const id = window.setTimeout(() => {
      setStale(true);
      onLoadStateChange?.("stale");
    }, Math.max(0, receivedAt + FRAME_STALE_MS - Date.now()));
    return () => window.clearTimeout(id);
  }, [receivedAt, onLoadStateChange]);

  const handleManualRefresh = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      refreshNow();
      setSpinning(true);
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
      spinTimerRef.current = window.setTimeout(() => {
        spinTimerRef.current = null;
        setSpinning(false);
      }, 350);
    },
    [refreshNow],
  );

  const handleExpandClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      onExpand?.();
    },
    [onExpand],
  );

  const updatedClock = receivedAt === null ? null : formatClock(new Date(receivedAt));
  const isVerified = printer.status.state === "idle" &&
    printer.profile.bedState === "clear_confirmed";
  const clickable = Boolean(onExpand && !failed);

  return (
    <div
      ref={frameRef}
      className={[
        "cam",
        clickable && "cam-clickable",
        failed && !compact && "cam-failed",
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={clickable && !compact ? onExpand : undefined}
    >
      {failed && (
        <div
          className="cam-fallback"
          role="status"
          aria-label={STRINGS.camera.unavailable}
        >
          <div className="cam-empty-ic" aria-hidden="true">
            <Icon name="camera-off" />
          </div>
          <div className="cam-empty-copy">
            <strong>{STRINGS.camera.unavailable}</strong>
            <span>{STRINGS.camera.unavailableHint}</span>
          </div>
          <button
            ref={retryBtnRef}
            type="button"
            className="cam-btn"
            onClick={handleManualRefresh}
            aria-label={STRINGS.camera.retryFrame}
          >
            <Icon
              name="refresh"
              size="sm"
              className={spinning ? "spin-once" : ""}
            />
            {!compact && STRINGS.camera.retryFrame}
          </button>
        </div>
      )}
      {requestedAt !== null && (
        <img
          className="cam-img"
          hidden={failed}
          src={hubApi.cameraSnapshotUrl(printer.profile.id, requestedAt)}
          alt={STRINGS.camera.imageAlt(printer.profile.name)}
          onLoad={() => {
            if (turnRef.current) turnRef.current.loading = false;
            setReceivedAt(Date.now());
            setStale(false);
            setFailedPreservingFocus(false);
            onLoadStateChange?.("loaded");
            if (manualRefreshPendingRef.current) {
              manualRefreshPendingRef.current = false;
              onRefreshed?.();
            }
          }}
          onError={() => {
            if (turnRef.current) turnRef.current.loading = false;
            manualRefreshPendingRef.current = false;
            setReceivedAt(null);
            setStale(false);
            setFailedPreservingFocus(true);
            onLoadStateChange?.("error");
          }}
        />
      )}

      <span className={failed ? "cam-tag cam-tag-off" : "cam-tag"}>
        {failed ? (
          <>
            {!compact && <Icon name="camera-off" size="sm" />}
            {STRINGS.camera.noSignal}
          </>
        ) : stale ? STRINGS.camera.stale : compact || !updatedClock ? (
          <>
            {updatedClock && <Icon name="camera" size="sm" />}
            {updatedClock ?? STRINGS.camera.loading}
          </>
        ) : isActive ? (
          <>
            <span className="rec" aria-hidden="true" />
            {STRINGS.camera.live}
          </>
        ) : isPaused ? (
          <>
            <span className="rec paused" aria-hidden="true" />
            {STRINGS.camera.paused}
          </>
        ) : (
          <>
            <Icon name="camera" size="sm" />
            {isVerified ? STRINGS.camera.verified : STRINGS.camera.snapshot} ·{" "}
            {updatedClock}
          </>
        )}
      </span>

      {compact && clickable && (
        <button
          ref={expandBtnRef}
          className="cam-expand"
          type="button"
          onClick={handleExpandClick}
          aria-label={STRINGS.camera.expandAria(printer.profile.name)}
        />
      )}
      {!compact && !failed && (showRefreshButton || clickable) && (
        <div className="cam-tools">
          {showRefreshButton && (
            <button
              ref={refreshBtnRef}
              type="button"
              className="cam-btn icon-only"
              onClick={handleManualRefresh}
              title={STRINGS.camera.refresh}
              aria-label={STRINGS.camera.refreshAria(printer.profile.name)}
            >
              <Icon
                name="refresh"
                size="sm"
                className={spinning ? "spin-once" : ""}
              />
            </button>
          )}
          {clickable && (
            <button
              ref={expandBtnRef}
              type="button"
              className="cam-btn"
              onClick={handleExpandClick}
              aria-label={STRINGS.camera.expandAria(printer.profile.name)}
            >
              <Icon name="expand" size="sm" />
              <span className="cam-btn-lbl">{STRINGS.camera.expand}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
