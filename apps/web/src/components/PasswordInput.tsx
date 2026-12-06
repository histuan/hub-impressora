import { useEffect, useState, type InputHTMLAttributes } from "react";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface PasswordInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  id: string;
  resetKey?: string | number | boolean;
}

/**
 * Accessible password field with show/hide toggle following modern-web-guidance (forms §8):
 * uses `<button type="button" aria-pressed>` without blocking paste or password managers.
 */
export function PasswordInput({
  id,
  resetKey,
  className = "",
  disabled,
  ...rest
}: PasswordInputProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(false);
  }, [resetKey]);

  const toggleLabel = visible
    ? STRINGS.common.hidePassword
    : STRINGS.common.showPassword;

  return (
    <div className="password-wrap">
      <input
        spellCheck={false}
        autoCapitalize="none"
        autoCorrect="off"
        {...rest}
        id={id}
        type={visible ? "text" : "password"}
        disabled={disabled}
        className={className ? `pw-input ${className}` : "pw-input"}
      />
      <button
        type="button"
        className="pw-toggle"
        disabled={disabled}
        aria-pressed={visible}
        aria-controls={id}
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => setVisible((prev) => !prev)}
      >
        <Icon name={visible ? "eye-off" : "eye"} size="sm" />
      </button>
    </div>
  );
}
