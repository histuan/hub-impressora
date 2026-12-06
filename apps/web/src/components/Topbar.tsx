import { useCallback, useEffect, useRef } from "react";
import { HubApiError } from "../api/types.js";
import lapinLogo from "../assets/lapin-logo.png";
import { useHub } from "../context/HubContext.js";
import { getInitials } from "../core/formatters.js";
import { Link, useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export function Topbar() {
  const {
    user,
    printers,
    health,
    wsState,
    loggingOut,
    refreshAll,
    logout,
    showToast,
  } = useHub();
  const { route } = useRouter();
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const placeFallbackPopover = useCallback(() => {
    const btn = btnRef.current;
    const pop = popRef.current;
    if (!btn || !pop) return;
    const supportsAnchor =
      typeof CSS !== "undefined" &&
      CSS.supports("position-anchor", "--hub-btn") &&
      CSS.supports("top", "anchor(bottom)");
    if (supportsAnchor) return;
    const r = btn.getBoundingClientRect();
    pop.style.top = `${r.bottom + 8}px`;
    pop.style.right = `${Math.max(12, window.innerWidth - r.right)}px`;
    pop.style.left = "auto";
  }, []);

  useEffect(() => {
    const pop = popRef.current;
    if (!pop) return;

    const hasNativePopover = Object.hasOwn(HTMLElement.prototype, "popover");
    if (hasNativePopover) {
      const onBeforeToggle = (ev: Event) => {
        const toggleEv = ev as Event & { newState?: string };
        if (toggleEv.newState === "open") {
          placeFallbackPopover();
        }
      };
      pop.addEventListener("beforetoggle", onBeforeToggle);
      return () => pop.removeEventListener("beforetoggle", onBeforeToggle);
    }

    const onOutsideClick = (ev: MouseEvent) => {
      if (
        pop.classList.contains(":popover-open") &&
        !pop.contains(ev.target as Node) &&
        !btnRef.current?.contains(ev.target as Node)
      ) {
        pop.classList.remove(":popover-open");
      }
    };
    document.addEventListener("click", onOutsideClick);
    return () => document.removeEventListener("click", onOutsideClick);
  }, [placeFallbackPopover]);

  const handleManualPopoverToggle = () => {
    if (Object.hasOwn(HTMLElement.prototype, "popover")) return;
    placeFallbackPopover();
    popRef.current?.classList.toggle(":popover-open");
  };

  const closePopover = () => {
    const pop = popRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (!pop) return;
    if (typeof pop.hidePopover === "function") {
      try {
        pop.hidePopover();
      } catch {
        // Already closed
      }
    } else {
      pop.classList.remove(":popover-open");
    }
  };

  const dotClass =
    wsState === "connected"
      ? "dot-online"
      : wsState === "reconnecting" || wsState === "connecting"
        ? "dot-online warn"
        : "dot-online err";

  const hubBtnLabel =
    wsState === "connected"
      ? STRINGS.hubPopover.online
      : wsState === "reconnecting" || wsState === "connecting"
        ? STRINGS.hubPopover.reconnecting
        : STRINGS.hubPopover.offline;

  const badgeClass =
    wsState === "connected"
      ? "badge b-ok"
      : wsState === "reconnecting" || wsState === "connecting"
        ? "badge b-warn"
        : "badge b-err";

  const badgeLabel =
    wsState === "connected"
      ? STRINGS.hubPopover.badgeOnline
      : wsState === "reconnecting" || wsState === "connecting"
        ? STRINGS.hubPopover.badgeReconnecting
        : STRINGS.hubPopover.badgeOffline;

  const isPrintersActive =
    route.name === "dashboard" || route.name === "printer-detail";

  return (
    <>
      <header className="top">
        <div className="top-in">
          <Link
            className="brand"
            to={{ name: "dashboard" }}
            aria-label={`${STRINGS.brand.fullTitle} — início`}
          >
            <img
              className="brand-logo"
              src={lapinLogo}
              width="34"
              height="34"
              alt={STRINGS.brand.logoAlt}
            />
            <span className="brand-txt">
              <b>{STRINGS.brand.lab}</b>
              <small>{STRINGS.brand.app}</small>
            </span>
          </Link>

          <nav className="nav-links" aria-label={STRINGS.nav.ariaLabel}>
            <Link
              className="nav-link"
              to={{ name: "dashboard" }}
              aria-current={isPrintersActive ? "page" : undefined}
            >
              <Icon name="printer" size="sm" />
              {STRINGS.nav.printers}
              <span className="tab-count">{printers.length}</span>
            </Link>

            <Link
              className="nav-link"
              to={{ name: "upload" }}
              aria-current={route.name === "upload" ? "page" : undefined}
            >
              <Icon name="upload" size="sm" />
              {STRINGS.nav.upload}
            </Link>

            <Link
              className="nav-link"
              to={{ name: "history" }}
              aria-current={route.name === "history" ? "page" : undefined}
            >
              <Icon name="history" size="sm" />
              {STRINGS.nav.history}
            </Link>

            {user?.role === "admin" && (
              <Link
                className="nav-link"
                to={{ name: "admin" }}
                aria-current={route.name === "admin" ? "page" : undefined}
              >
                <Icon name="shield" size="sm" />
                {STRINGS.nav.admin}
              </Link>
            )}
          </nav>

          <div className="top-r">
            <button
              ref={btnRef}
              type="button"
              className="hub-btn"
              popoverTarget="hub-status-pop"
              onClick={handleManualPopoverToggle}
              aria-label={STRINGS.hubPopover.buttonAria}
            >
              <span className={dotClass} aria-hidden="true" />
              <span className="hub-lbl">{hubBtnLabel}</span>
            </button>

            {user && (
              <div
                className="user-chip"
                title={`${user.displayName} · ${STRINGS.labels.role[user.role]}`}
              >
                <div className="avatar" aria-hidden="true">
                  {getInitials(user.displayName)}
                </div>
                <span>{user.displayName}</span>
              </div>
            )}

            <button
              type="button"
              className="logout-btn"
              disabled={loggingOut}
              onClick={() => void logout()}
              title={
                loggingOut
                  ? STRINGS.hubPopover.loggingOut
                  : STRINGS.hubPopover.logoutBtn
              }
              aria-label={STRINGS.hubPopover.logoutBtn}
            >
              <Icon name="logout" size="sm" />
            </button>
          </div>
        </div>
      </header>

      <div ref={popRef} id="hub-status-pop" className="hub-popover" popover="auto">
        <h2>
          {STRINGS.hubPopover.title}
          <span className={badgeClass}>{badgeLabel}</span>
        </h2>
        <ul className="pop-list">
          <li>
            <span>{STRINGS.hubPopover.streamLabel}</span>
            <b>
              {wsState === "connected"
                ? STRINGS.hubPopover.streamConnected
                : wsState === "reconnecting" || wsState === "connecting"
                  ? STRINGS.hubPopover.streamReconnecting
                  : STRINGS.hubPopover.streamDisconnected}
            </b>
          </li>
          <li>
            <span>{STRINGS.hubPopover.versionLabel}</span>
            <b className="mono">{health ? `v${health.version}` : "—"}</b>
          </li>
          <li>
            <span>{STRINGS.hubPopover.printersLabel}</span>
            <b>{printers.length}</b>
          </li>
          {user && (
            <li>
              <span>{STRINGS.hubPopover.roleLabel}</span>
              <b>{STRINGS.labels.role[user.role]}</b>
            </li>
          )}
        </ul>
        <p className="pop-note">{STRINGS.hubPopover.note}</p>
        <div className="pop-actions">
          <button
            type="button"
            className="btn sec xs"
            onClick={() => {
              closePopover();
              void refreshAll()
                .then(() => showToast(STRINGS.toasts.refreshed))
                .catch((err) => {
                  if (err instanceof HubApiError && err.statusCode === 401) {
                    return;
                  }
                  showToast(
                    err instanceof HubApiError
                      ? err.userMessage
                      : STRINGS.errors.NETWORK_ERROR,
                    "err",
                  );
                });
            }}
          >
            <Icon name="refresh" size="sm" />
            {STRINGS.hubPopover.refreshBtn}
          </button>
          <button
            type="button"
            className="btn dan xs"
            disabled={loggingOut}
            onClick={() => {
              closePopover();
              void logout();
            }}
          >
            <Icon name="logout" size="sm" />
            {loggingOut
              ? STRINGS.hubPopover.loggingOut
              : STRINGS.hubPopover.logoutBtn}
          </button>
        </div>
      </div>
    </>
  );
}
