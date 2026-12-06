import { useEffect } from "react";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { Icon, IconSprite } from "./components/Icon.js";
import { MobileNav } from "./components/MobileNav.js";
import { Toast } from "./components/Toast.js";
import { Topbar } from "./components/Topbar.js";
import { HubProvider, useHub } from "./context/HubContext.js";
import { RouterProvider, useRouter } from "./lib/router.js";
import { AdminPage } from "./pages/AdminPage.js";
import { DashboardPage } from "./pages/DashboardPage.js";
import { HistoryPage } from "./pages/HistoryPage.js";
import { LoginPage } from "./pages/LoginPage.js";
import { PrinterDetailPage } from "./pages/PrinterDetailPage.js";
import { UploadPage } from "./pages/UploadPage.js";
import { STRINGS } from "./strings/pt-br.js";

function AppShell() {
  const { authChecked, bootstrapError, retryBootstrap, user } = useHub();
  const { route, navigate } = useRouter();

  // Discrete keyboard navigation shortcuts (1-4), disabled while typing or in modal
  useEffect(() => {
    if (!user) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        document.querySelector("dialog[open]")
      ) {
        return;
      }
      const el = document.activeElement;
      const typing =
        el instanceof HTMLElement &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
      if (typing) return;

      if (e.key === "1") navigate({ name: "dashboard" });
      else if (e.key === "2") navigate({ name: "upload" });
      else if (e.key === "3") navigate({ name: "history" });
      else if (e.key === "4" && user.role === "admin") {
        navigate({ name: "admin" });
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [user, navigate]);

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
              <p style={{ margin: "4px 0 0" }}>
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
    <>
      <IconSprite />
      <a className="skip-link" href="#conteudo">
        {STRINGS.skipToContent}
      </a>
      <Topbar />
      <main id="conteudo">
        {route.name === "dashboard" && <DashboardPage />}
        {route.name === "printer-detail" && (
          <PrinterDetailPage printerId={route.printerId} />
        )}
        {route.name === "upload" && (
          <UploadPage preselectPrinterId={route.preselectPrinterId} />
        )}
        {route.name === "history" && <HistoryPage />}
        {route.name === "admin" && <AdminPage />}
      </main>
      <MobileNav />
      <Toast />
    </>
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
