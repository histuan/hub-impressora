import { useCallback, useEffect, useRef, useState } from "react";
import { isAdminRole } from "@lapin/shared";
import { HubApiError } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { Link, useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { BrandMark } from "./BrandMark.js";
import { FontScaleControl } from "./FontScaleControl.js";
import { Icon } from "./Icon.js";
import { RoleBadge } from "./RoleBadge.js";
import { UserAvatar } from "./UserAvatar.js";

function placePopoverFallback(
  btn: HTMLButtonElement | null,
  pop: HTMLDivElement | null,
  anchorName: string,
  defaultWidth: number,
): void {
  if (!btn || !pop) return;
  if (window.innerWidth <= 720) {
    const r = btn.getBoundingClientRect();
    pop.style.top = `${r.bottom + 8}px`;
    pop.style.right = "12px";
    pop.style.left = "auto";
    return;
  }
  const supportsAnchor =
    typeof CSS !== "undefined" &&
    CSS.supports("position-anchor", anchorName) &&
    CSS.supports("top", "anchor(bottom)");
  if (supportsAnchor) {
    // Clear any inline coordinates set while previously in mobile viewport
    pop.style.top = "";
    pop.style.right = "";
    pop.style.left = "";
    return;
  }
  const r = btn.getBoundingClientRect();
  const popWidth = pop.offsetWidth || defaultWidth;
  const rightOffset =
    r.right - popWidth < 12 ? 12 : Math.max(12, window.innerWidth - r.right);
  pop.style.top = `${r.bottom + 8}px`;
  pop.style.right = `${rightOffset}px`;
  pop.style.left = "auto";
}

function isPopoverOpen(pop: HTMLDivElement | null): boolean {
  if (!pop) return false;
  if (Object.hasOwn(HTMLElement.prototype, "popover")) {
    try {
      return pop.matches(":popover-open");
    } catch {
      return pop.classList.contains(":popover-open");
    }
  }
  return pop.classList.contains(":popover-open");
}

function hidePopoverEl(pop: HTMLDivElement | null): void {
  if (!pop) return;
  const el = pop as HTMLDivElement & { hidePopover?: () => void };
  if (typeof el.hidePopover === "function") {
    try {
      el.hidePopover();
    } catch {
      // Already closed
    }
  } else {
    pop.classList.remove(":popover-open");
  }
}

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
  const hubBtnRef = useRef<HTMLButtonElement | null>(null);
  const hubPopRef = useRef<HTMLDivElement | null>(null);
  const userBtnRef = useRef<HTMLButtonElement | null>(null);
  const userPopRef = useRef<HTMLDivElement | null>(null);
  const [hubOpen, setHubOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);

  const placeHubFallback = useCallback(() => {
    placePopoverFallback(hubBtnRef.current, hubPopRef.current, "--hub-btn", 324);
  }, []);

  const placeUserFallback = useCallback(() => {
    placePopoverFallback(
      userBtnRef.current,
      userPopRef.current,
      "--user-btn",
      296,
    );
  }, []);

  useEffect(() => {
    const hubPop = hubPopRef.current;
    const userPop = userPopRef.current;
    const hasNativePopover = Object.hasOwn(HTMLElement.prototype, "popover");

    const onResize = () => {
      if (isPopoverOpen(hubPop)) placeHubFallback();
      if (isPopoverOpen(userPop)) placeUserFallback();
    };
    window.addEventListener("resize", onResize);

    if (hasNativePopover) {
      const onHubToggle = (ev: Event) => {
        const toggleEv = ev as Event & { newState?: string };
        const open = toggleEv.newState === "open";
        setHubOpen(open);
        if (open) {
          placeHubFallback();
          window.requestAnimationFrame(placeHubFallback);
        }
      };
      const onUserToggle = (ev: Event) => {
        const toggleEv = ev as Event & { newState?: string };
        const open = toggleEv.newState === "open";
        setUserOpen(open);
        if (open) {
          placeUserFallback();
          window.requestAnimationFrame(placeUserFallback);
        }
      };
      hubPop?.addEventListener("toggle", onHubToggle);
      userPop?.addEventListener("toggle", onUserToggle);
      return () => {
        window.removeEventListener("resize", onResize);
        hubPop?.removeEventListener("toggle", onHubToggle);
        userPop?.removeEventListener("toggle", onUserToggle);
      };
    }

    const onOutsideClick = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (
        hubPop?.classList.contains(":popover-open") &&
        !hubPop.contains(target) &&
        !hubBtnRef.current?.contains(target)
      ) {
        hubPop.classList.remove(":popover-open");
        setHubOpen(false);
      }
      if (
        userPop?.classList.contains(":popover-open") &&
        !userPop.contains(target) &&
        !userBtnRef.current?.contains(target)
      ) {
        userPop.classList.remove(":popover-open");
        setUserOpen(false);
      }
    };
    const onEscape = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (userPop?.classList.contains(":popover-open")) {
        userPop.classList.remove(":popover-open");
        setUserOpen(false);
        userBtnRef.current?.focus();
      } else if (hubPop?.classList.contains(":popover-open")) {
        hubPop.classList.remove(":popover-open");
        setHubOpen(false);
        hubBtnRef.current?.focus();
      }
    };
    document.addEventListener("click", onOutsideClick);
    document.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("resize", onResize);
      document.removeEventListener("click", onOutsideClick);
      document.removeEventListener("keydown", onEscape);
    };
  }, [placeHubFallback, placeUserFallback]);

  const handleManualHubToggle = () => {
    if (Object.hasOwn(HTMLElement.prototype, "popover")) return;
    hidePopoverEl(userPopRef.current);
    setUserOpen(false);
    const nextOpen = Boolean(hubPopRef.current?.classList.toggle(":popover-open"));
    setHubOpen(nextOpen);
    if (nextOpen) {
      placeHubFallback();
    }
  };

  const handleManualUserToggle = () => {
    if (Object.hasOwn(HTMLElement.prototype, "popover")) return;
    hidePopoverEl(hubPopRef.current);
    setHubOpen(false);
    const nextOpen = Boolean(userPopRef.current?.classList.toggle(":popover-open"));
    setUserOpen(nextOpen);
    if (nextOpen) {
      placeUserFallback();
    }
  };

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
            aria-label={STRINGS.brand.homeAria}
          >
            <BrandMark variant="topbar" />
          </Link>

          <nav className="nav-links" aria-label={STRINGS.nav.ariaLabel}>
            <Link
              className="nav-link"
              to={{ name: "dashboard" }}
              aria-current={isPrintersActive ? "page" : undefined}
            >
              <Icon name="printer" size="sm" />
              {STRINGS.nav.printers}
            </Link>

            <Link
              className="nav-link"
              to={{ name: "upload" }}
              aria-current={route.name === "upload" ? "page" : undefined}
            >
              <Icon name="upload" size="sm" />
              {STRINGS.nav.uploadShort}
            </Link>

            <Link
              className="nav-link"
              to={{ name: "history" }}
              aria-current={route.name === "history" ? "page" : undefined}
            >
              <Icon name="history" size="sm" />
              {STRINGS.nav.history}
            </Link>

            {isAdminRole(user?.role) && (
              <Link
                className="nav-link"
                to={{ name: "admin" }}
                aria-current={route.name === "admin" ? "page" : undefined}
              >
                <Icon name="shield" size="sm" />
                {STRINGS.nav.admin}
              </Link>
            )}

            <Link
              className="nav-link"
              to={{ name: "profile" }}
              aria-current={route.name === "profile" ? "page" : undefined}
            >
              <Icon name="user" size="sm" />
              {STRINGS.nav.profile}
            </Link>
          </nav>

          <div className="top-r">
            <button
              ref={hubBtnRef}
              type="button"
              className="hub-btn"
              popoverTarget="hub-status-pop"
              aria-expanded={hubOpen}
              aria-controls="hub-status-pop"
              onClick={handleManualHubToggle}
              aria-label={STRINGS.hubPopover.buttonAriaStatus(hubBtnLabel)}
              title={STRINGS.hubPopover.buttonAriaStatus(hubBtnLabel)}
            >
              <svg className="hub-signal" data-state={wsState} viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                {wsState === "connected" ? (
                  <>
                    <path className="hub-wifi" d="M2 8Q12 -1 22 8M6 12Q12 6 18 12M9 16Q12 13 15 16M12 20h.01" />
                    <path className="hub-more" strokeWidth="4" d="M4 12h.01M12 12h.01M20 12h.01" />
                  </>
                ) : wsState === "connecting" || wsState === "reconnecting" ? (
                  <path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6" />
                ) : (
                  <path d="M3 3l18 18M2 8l2-1M9 4q7-2 13 4M6 12l2-1M15 10l3 2M9 16q3-3 6 0M12 20h.01" />
                )}
              </svg>
              <span className="hub-lbl">{hubBtnLabel}</span>
            </button>

            {user && (
              <button
                ref={userBtnRef}
                type="button"
                className="user-btn"
                popoverTarget="user-menu-pop"
                aria-expanded={userOpen}
                aria-controls="user-menu-pop"
                onClick={handleManualUserToggle}
                aria-label={STRINGS.accountPopover.buttonAria(
                  user.displayName,
                  STRINGS.labels.role[user.role],
                )}
                title={`${user.displayName} · ${STRINGS.labels.role[user.role]}`}
              >
                <UserAvatar user={user} size="md" />
                <span className="user-name">{user.displayName}</span>
                <Icon name="chevron-down" size="sm" className="user-caret" />
              </button>
            )}
          </div>
        </div>
      </header>

      <div ref={hubPopRef} id="hub-status-pop" className="hub-popover" popover="auto">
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
        </ul>
        <p className="pop-note">{STRINGS.hubPopover.note}</p>
        <div className="pop-actions pop-actions-end">
          <button
            type="button"
            className="btn sec xs"
            onClick={() => {
              hidePopoverEl(hubPopRef.current);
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
        </div>
      </div>

      {user && (
        <div
          ref={userPopRef}
          id="user-menu-pop"
          className="hub-popover user-popover"
          popover="auto"
        >
          <div className="user-pop-head">
            <UserAvatar user={user} size="lg" />
            <div className="grow">
              <strong className="user-pop-name">{user.displayName}</strong>
              <span className="user-pop-handle mono">@{user.username}</span>
              <div className="user-pop-role">
                <RoleBadge role={user.role} />
              </div>
            </div>
          </div>
          <FontScaleControl />
          <div className="pop-actions pop-actions-stack">
            <Link
              className="btn sec xs grow"
              to={{ name: "profile" }}
              onClick={() => {
                hidePopoverEl(userPopRef.current);
                setUserOpen(false);
              }}
            >
              <Icon name="user" size="sm" />
              {STRINGS.accountPopover.profileLink}
            </Link>
            <button
              type="button"
              className="btn dan xs grow"
              disabled={loggingOut}
              onClick={() => {
                hidePopoverEl(userPopRef.current);
                setUserOpen(false);
                void logout();
              }}
            >
              <Icon name="logout" size="sm" />
              {loggingOut
                ? STRINGS.accountPopover.loggingOut
                : STRINGS.accountPopover.logoutBtn}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
