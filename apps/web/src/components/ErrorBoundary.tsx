import { Component, type ErrorInfo, type ReactNode } from "react";
import { STRINGS } from "../strings/pt-br.js";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is contained in fallback UI to prevent blank white screen crashes.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="login-shell">
          <main className="login-card" role="alert">
            <div className="empty-state" style={{ padding: "8px 0" }}>
              <h1>{STRINGS.errorBoundary.title}</h1>
              <p>{STRINGS.errorBoundary.desc}</p>
              <button
                type="button"
                className="btn pri"
                onClick={() => window.location.reload()}
              >
                {STRINGS.errorBoundary.reloadBtn}
              </button>
            </div>
          </main>
        </div>
      );
    }
    return this.props.children;
  }
}
