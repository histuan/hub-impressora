import { Fragment, useEffect, useRef } from "react";
import { isAdminRole } from "@lapin/shared";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { Icon, IconSprite } from "./components/Icon.js";
import { MobileNav } from "./components/MobileNav.js";
import { QueueDrawer } from "./components/QueueDrawer.js";
import { Toast } from "./components/Toast.js";
import { Topbar } from "./components/Topbar.js";
import { HubProvider, useHub } from "./context/HubContext.js";
import { RouterProvider, useRouter } from "./lib/router.js";
import { AdminPage } from "./pages/AdminPage.js";
import { DashboardPage, type DashboardView } from "./pages/DashboardPage.js";
import { HistoryPage } from "./pages/HistoryPage.js";
import { LoginPage } from "./pages/LoginPage.js";
import { PrinterDetailPage } from "./pages/PrinterDetailPage.js";
import { ProfilePage } from "./pages/ProfilePage.js";
import { UploadPage } from "./pages/UploadPage.js";
import { STRINGS } from "./strings/pt-br.js";

function AppShell() {
  const { authChecked, bootstrapError, retryBootstrap, user, printers } = useHub();
  const { route, navigate } = useRouter();
  const mainRef = useRef<HTMLElement | null>(null);
  const dashboard = useRef<DashboardView | null>(null);
  const firstRouteRenderRef = useRef(true);

  // Accessible modifier keyboard navigation shortcuts (Alt+1..4), disabled while typing or in modal
  useEffect(() => {
    if (!user) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        !e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        document.querySelector("dialog[open]")
      ) {
        return;
      }
      const el = document.activeElement;
      const typing =
        el instanceof HTMLElement &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
      if (typing) return;

      if (e.key === "1") {
        e.preventDefault();
        navigate({ name: "dashboard" });
      } else if (e.key === "2") {
        e.preventDefault();
        navigate({ name: "upload" });
      } else if (e.key === "3") {
        e.preventDefault();
        navigate({ name: "history" });
      } else if (e.key === "4" && isAdminRole(user.role)) {
        e.preventDefault();
        navigate({ name: "admin" });
      } else if (e.key === "5") {
        e.preventDefault();
        navigate({ name: "profile" });
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [user, navigate]);

  const activePrinterName =
    route.name === "printer-detail"
      ? printers.find((p) => p.profile.id === route.printerId)?.profile.name
      : undefined;

  useEffect(() => {
    if (!user) {
      document.title = STRINGS.titles.login;
      return;
    }
    switch (route.name) {
      case "dashboard":
        document.title = STRINGS.titles.dashboard;
        break;
      case "upload":
        document.title = STRINGS.titles.upload;
        break;
      case "history":
        document.title = STRINGS.titles.history;
        break;
      case "profile":
        document.title = STRINGS.titles.profile;
        break;
      case "admin":
        document.title = STRINGS.titles.admin;
        break;
      case "printer-detail":
        document.title = activePrinterName
          ? STRINGS.titles.printerDetail(activePrinterName)
          : STRINGS.titles.dashboard;
        break;
    }
  }, [user, route.name, activePrinterName]);

  const isAuthenticated = Boolean(user);
  const routeKey =
    route.name === "printer-detail" ? `printer-detail:${route.printerId}` : route.name;
  useEffect(() => {
    if (!user || user.id !== dashboard.current?.userId ||
        (route.name !== "dashboard" && route.name !== "printer-detail")) {
      dashboard.current = null;
    }
    if (!isAuthenticated) {
      firstRouteRenderRef.current = true;
      return;
    }
    if (firstRouteRenderRef.current) {
      firstRouteRenderRef.current = false;
      return;
    }
    mainRef.current?.focus({ preventScroll: true });
    const top = route.name === "dashboard" ? dashboard.current?.scrollY ?? 0 : 0;
    window.scrollTo({ top, behavior: "instant" as ScrollBehavior });
  }, [routeKey, isAuthenticated, user?.id]);

  if (!authChecked) {
    return (
      <div className="login-shell">
        <div className="muted" role="status">
          {STRINGS.login.loadingSession}
        </div>
      </div>
    );
  }

  if (bootstrapError && !user) {
    return (
      <div className="login-shell">
        <IconSprite />
        <main className="login-card" role="alert">
          <div className="alert-box err">
            <Icon name="alert" size="sm" />
            <div>
              <strong>{STRINGS.login.bootstrapErrorTitle}</strong>
              <p>
                {STRINGS.login.bootstrapErrorDesc} ({bootstrapError})
              </p>
            </div>
          </div>
          <button
            type="button"
            className="btn pri"
            onClick={retryBootstrap}
          >
            <Icon name="refresh" size="sm" />
            {STRINGS.login.retryConnection}
          </button>
        </main>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <IconSprite />
        <LoginPage />
      </>
    );
  }

  return (
    <Fragment key={user.id}>
      <IconSprite />
      <a className="skip-link" href="#conteudo">
        {STRINGS.skipToContent}
      </a>
      <Topbar />
      <main id="conteudo" ref={mainRef} tabIndex={-1}>
        {route.name === "dashboard" && <DashboardPage view={dashboard} userId={user.id} />}
        {route.name === "printer-detail" && (
          <PrinterDetailPage key={route.printerId} printerId={route.printerId} />
        )}
        {route.name === "upload" && (
          <UploadPage preselectPrinterId={route.preselectPrinterId} />
        )}
        {route.name === "history" && <HistoryPage />}
        {route.name === "profile" && <ProfilePage />}
        {route.name === "admin" && <AdminPage />}
      </main>
      <footer className="app-footer">
        <div className="app-footer-in">
          <span>
            <strong>{STRINGS.brand.fullTitle}</strong>
            {STRINGS.brand.subtitle ? ` · ${STRINGS.brand.subtitle}` : null}
          </span>
          {STRINGS.brand.institution && (
            <span>{STRINGS.brand.institution}</span>
          )}
          <a
            className="developer-credit"
            href={STRINGS.developerUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {STRINGS.developerCredit}
            <span className="sr-only"> · {STRINGS.developerLinkHint}</span>
          </a>
        </div>
      </footer>
      <MobileNav />
      <QueueDrawer />
      <Toast />
    </Fragment>
  );
}

export function App() {
  return (
    <ErrorBoundary>
      <RouterProvider>
        <HubProvider>
          <AppShell />
        </HubProvider>
      </RouterProvider>
    </ErrorBoundary>
  );
}
