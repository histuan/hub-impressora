import { useRef, useState, type FormEvent } from "react";
import lapinLogo from "../assets/lapin-logo.png";
import { HubApiError } from "../api/types.js";
import { useHub } from "../context/HubContext.js";
import { Icon } from "../components/Icon.js";
import { PasswordInput } from "../components/PasswordInput.js";
import { STRINGS } from "../strings/pt-br.js";

export function LoginPage() {
  const { login, sessionExpiredNotice } = useHub();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const submittingRef = useRef(false);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await login({ username: username.trim(), password });
    } catch (err) {
      setErrorMsg(
        err instanceof HubApiError
          ? err.userMessage
          : STRINGS.errors.NETWORK_ERROR,
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="login-shell">
      <main className="login-card">
        <div className="login-brand">
          <img
            className="brand-logo"
            src={lapinLogo}
            width="42"
            height="42"
            alt={STRINGS.brand.logoAlt}
          />
          <div>
            <h1>{STRINGS.login.heading}</h1>
            <p>{STRINGS.brand.subtitle}</p>
          </div>
        </div>

        {sessionExpiredNotice && !errorMsg && (
          <div className="alert-box warn" role="status">
            <Icon name="info" size="sm" />
            <span>{STRINGS.login.sessionExpired}</span>
          </div>
        )}

        {errorMsg && (
          <div className="alert-box err" role="alert">
            <Icon name="alert" size="sm" />
            <span>{errorMsg}</span>
          </div>
        )}

        <form className="login-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="field">
            <label htmlFor="login-username">{STRINGS.login.usernameLabel}</label>
            <input
              id="login-username"
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              minLength={3}
              maxLength={32}
              placeholder={STRINGS.login.usernamePlaceholder}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="login-password">{STRINGS.login.passwordLabel}</label>
            <PasswordInput
              id="login-password"
              name="password"
              autoComplete="current-password"
              required
              maxLength={128}
              placeholder={STRINGS.login.passwordPlaceholder}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <button
            type="submit"
            className="btn pri"
            disabled={submitting || !username.trim() || !password}
          >
            {submitting ? STRINGS.login.submitting : STRINGS.login.submit}
          </button>
        </form>

        <div className="login-foot">{STRINGS.login.footerNote}</div>
      </main>
    </div>
  );
}
