import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import type { PrinterWithStatus } from "../api/types.js";
import { hubApi } from "../api/client.js";
import { formatClock } from "../core/formatters.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export type CameraLoadState = "loading" | "loaded" | "error" | "unavailable";

export interface CameraViewProps {
  printer: PrinterWithStatus;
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

export function CameraView({
  printer,
  autoRefreshMs = 0,
  onExpand,
  showRefreshButton = false,
  onRefreshed,
  externalTick = 0,
  onLoadStateChange,
}: CameraViewProps) {
  const hasCamera = printerHasCamera(printer);
  const [tick, setTick] = useState(() => Date.now());
  const [failed, setFailed] = useState(false);
  const [spinning, setSpinning] = useState(false);
  const spinTimerRef = useRef<number | null>(null);
  const prevExternalTickRef = useRef(externalTick);
  const manualRefreshPendingRef = useRef(false);

  const effectiveTick = tick + externalTick;
  const isActive =
    printer.status.state === "printing" || printer.status.state === "heating";
  const isPaused = printer.status.state === "paused";
  const isVerified =
    printer.status.state === "idle" &&
    printer.profile.bedState === "clear_confirmed";

  useEffect(() => {
    return () => {
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!hasCamera) return;
    if (prevExternalTickRef.current !== externalTick) {
      prevExternalTickRef.current = externalTick;
      manualRefreshPendingRef.current = true;
      setTick(Date.now());
    }
  }, [externalTick, hasCamera]);

  useEffect(() => {
    if (!hasCamera) {
      setFailed(false);
      onLoadStateChange?.("unavailable");
      return;
    }
    setFailed(false);
    onLoadStateChange?.("loading");
  }, [printer.profile.id, effectiveTick, hasCamera, onLoadStateChange]);

  useEffect(() => {
    if (!hasCamera || autoRefreshMs <= 0 || printer.status.state === "offline") {
      return;
    }
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        setTick(Date.now());
      }
    }, autoRefreshMs);
    return () => window.clearInterval(id);
  }, [autoRefreshMs, printer.status.state, hasCamera]);

  const handleManualRefresh = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      manualRefreshPendingRef.current = true;
      setTick(Date.now());
      setSpinning(true);
      if (spinTimerRef.current !== null) {
        window.clearTimeout(spinTimerRef.current);
      }
      spinTimerRef.current = window.setTimeout(() => {
        spinTimerRef.current = null;
        setSpinning(false);
      }, 350);
    },
    [],
  );

  const handleExpandClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      onExpand?.();
    },
    [onExpand],
  );

  if (!hasCamera) {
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

  const snapshotUrl = hubApi.cameraSnapshotUrl(printer.profile.id, effectiveTick);
  const updatedClock = formatClock(new Date(tick));
  const clickable = Boolean(onExpand && !failed);

  return (
    <div
      className={clickable ? "cam cam-clickable" : "cam"}
      onClick={clickable ? onExpand : undefined}
    >
      {failed ? (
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
            type="button"
            className="cam-btn"
            onClick={handleManualRefresh}
          >
            <Icon
              name="refresh"
              size="sm"
              className={spinning ? "spin-once" : ""}
            />
            {STRINGS.camera.retryFrame}
          </button>
        </div>
      ) : (
        <img
          className="cam-img"
          src={snapshotUrl}
          alt={STRINGS.camera.imageAlt(printer.profile.name)}
          onLoad={() => {
            onLoadStateChange?.("loaded");
            if (manualRefreshPendingRef.current) {
              manualRefreshPendingRef.current = false;
              onRefreshed?.();
            }
          }}
          onError={() => {
            manualRefreshPendingRef.current = false;
            setFailed(true);
            onLoadStateChange?.("error");
          }}
        />
      )}

      <span className={failed ? "cam-tag cam-tag-off" : "cam-tag"}>
        {failed ? (
          <>
            <Icon name="camera-off" size="sm" />
            {STRINGS.camera.noSignal}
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

      {(showRefreshButton || clickable) && (
        <div className="cam-tools">
          {showRefreshButton && (
            <button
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
