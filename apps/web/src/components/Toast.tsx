import { useHub } from "../context/HubContext.js";
import { Icon } from "./Icon.js";

export function Toast() {
  const { toast } = useHub();
  return (
    <div
      className={`toast${toast ? " on" : ""}${toast?.tone === "err" ? " err" : ""}`}
      role="status"
      aria-live="polite"
    >
      <Icon name={toast?.tone === "err" ? "alert" : "check"} />
      <span>{toast?.message ?? ""}</span>
    </div>
  );
}
