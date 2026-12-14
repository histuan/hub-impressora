export type IconName =
  | "printer"
  | "upload"
  | "history"
  | "shield"
  | "lock"
  | "pause"
  | "play"
  | "stop"
  | "check"
  | "x"
  | "alert"
  | "info"
  | "camera"
  | "expand"
  | "nozzle"
  | "bed"
  | "plus"
  | "refresh"
  | "search"
  | "user"
  | "copy"
  | "trash"
  | "edit"
  | "logout"
  | "arrow-left"
  | "wrench"
  | "eye"
  | "eye-off"
  | "camera-off"
  | "chevron-right"
  | "chevron-down"
  | "chevron-left"
  | "list"
  | "grip"
  | "arrow-up"
  | "arrow-down";

export function IconSprite() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
      <symbol id="i-printer" viewBox="0 0 24 24">
        <rect x="3" y="3" width="18" height="18" rx="2" />
        <path d="M3 8h18M9 8v4h6V8M11 12l1 2 1-2M7 18h10" />
      </symbol>
      <symbol id="i-upload" viewBox="0 0 24 24">
        <path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
      </symbol>
      <symbol id="i-history" viewBox="0 0 24 24">
        <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1M3.5 4v4h4M12 8v4.5l3 2" />
      </symbol>
      <symbol id="i-shield" viewBox="0 0 24 24">
        <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
        <path d="M9.5 12l1.8 1.8 3.7-3.8" />
      </symbol>
      <symbol id="i-lock" viewBox="0 0 24 24">
        <rect x="4.5" y="10.5" width="15" height="10" rx="2" />
        <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2.5" />
      </symbol>
      <symbol id="i-pause" viewBox="0 0 24 24">
        <path d="M9 5v14M15 5v14" />
      </symbol>
      <symbol id="i-play" viewBox="0 0 24 24">
        <path d="M7 5l12 7-12 7z" />
      </symbol>
      <symbol id="i-stop" viewBox="0 0 24 24">
        <rect x="6" y="6" width="12" height="12" rx="1.5" />
      </symbol>
      <symbol id="i-check" viewBox="0 0 24 24">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </symbol>
      <symbol id="i-x" viewBox="0 0 24 24">
        <path d="M6 6l12 12M18 6 6 18" />
      </symbol>
      <symbol id="i-alert" viewBox="0 0 24 24">
        <path d="M12 4 2.5 20h19z" />
        <path d="M12 10v4.5M12 17.2v.3" />
      </symbol>
      <symbol id="i-info" viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v5.5M12 7.8v.3" />
      </symbol>
      <symbol id="i-camera" viewBox="0 0 24 24">
        <path d="M4 8h3l2-2.5h6L17 8h3v11H4z" />
        <circle cx="12" cy="13" r="3.5" />
      </symbol>
      <symbol id="i-expand" viewBox="0 0 24 24">
        <path d="M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6" />
      </symbol>
      <symbol id="i-nozzle" viewBox="0 0 24 24">
        <path d="M7 4h10v6l-3 5h-4l-3-5zM10 15l2 5 2-5" />
      </symbol>
      <symbol id="i-bed" viewBox="0 0 24 24">
        <path d="M3 16h18M5 19h14M8 12c0-2 2-2 2-4M12 12c0-2 2-2 2-4M16 12c0-2 2-2 2-4" />
      </symbol>
      <symbol id="i-plus" viewBox="0 0 24 24">
        <path d="M12 5v14M5 12h14" />
      </symbol>
      <symbol id="i-refresh" viewBox="0 0 24 24">
        <path d="M20 11.5A8 8 0 0 0 6 6.5L4 8.5M4 4v4.5h4.5M4 12.5a8 8 0 0 0 14 5l2-2M20 20v-4.5h-4.5" />
      </symbol>
      <symbol id="i-search" viewBox="0 0 24 24">
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-3.8-3.8" />
      </symbol>
      <symbol id="i-user" viewBox="0 0 24 24">
        <circle cx="12" cy="8" r="4" />
        <path d="M5 20a7 7 0 0 1 14 0" />
      </symbol>
      <symbol id="i-copy" viewBox="0 0 24 24">
        <rect x="9" y="9" width="11" height="11" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </symbol>
      <symbol id="i-trash" viewBox="0 0 24 24">
        <path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />
      </symbol>
      <symbol id="i-edit" viewBox="0 0 24 24">
        <path d="M14.5 5.5l4 4L8 20H4v-4L14.5 5.5z" />
      </symbol>
      <symbol id="i-logout" viewBox="0 0 24 24">
        <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
      </symbol>
      <symbol id="i-arrow-left" viewBox="0 0 24 24">
        <path d="M19 12H5M11 6l-6 6 6 6" />
      </symbol>
      <symbol id="i-wrench" viewBox="0 0 24 24">
        <path d="M14.7 6.3a4.5 4.5 0 0 0-5.8 5.8L4 17l3 3 4.9-4.9a4.5 4.5 0 0 0 5.8-5.8l-2.6 2.6-2.2-2.2 2.6-2.6z" />
      </symbol>
      <symbol id="i-eye" viewBox="0 0 24 24">
        <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
        <circle cx="12" cy="12" r="3" />
      </symbol>
      <symbol id="i-eye-off" viewBox="0 0 24 24">
        <path d="M3 3l18 18M10.6 10.6a3 3 0 0 0 4.2 4.2M9.9 5.3A9.9 9.9 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.8 16.8 0 0 1-4.1 4.8M6.6 6.6A16.7 16.7 0 0 0 2.5 12s3.5 6.5 9.5 6.5a9.7 9.7 0 0 0 3.2-.5" />
      </symbol>
      <symbol id="i-camera-off" viewBox="0 0 24 24">
        <path d="M3 3l18 18M9.5 5.5H15l2 2.5h3v9.5M4 8h2.5M4 8v11h14.5M10.4 10.4a3.5 3.5 0 0 0 4.8 4.8" />
      </symbol>
      <symbol id="i-chevron-right" viewBox="0 0 24 24">
        <path d="M9 6l6 6-6 6" />
      </symbol>
      <symbol id="i-chevron-down" viewBox="0 0 24 24">
        <path d="M6 9l6 6 6-6" />
      </symbol>
      <symbol id="i-chevron-left" viewBox="0 0 24 24">
        <path d="M15 6l-6 6 6 6" />
      </symbol>
      <symbol id="i-list" viewBox="0 0 24 24">
        <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
      </symbol>
      <symbol id="i-grip" viewBox="0 0 24 24">
        <path d="M4 7h16M4 12h16M4 17h16" />
      </symbol>
      <symbol id="i-arrow-up" viewBox="0 0 24 24">
        <path d="M12 19V5M6 11l6-6 6 6" />
      </symbol>
      <symbol id="i-arrow-down" viewBox="0 0 24 24">
        <path d="M12 5v14M6 13l6 6 6-6" />
      </symbol>
    </svg>
  );
}

export function Icon({
  name,
  size = "md",
  className = "",
}: {
  name: IconName;
  size?: "md" | "sm" | "xs";
  className?: string;
}) {
  const sizeCls = size === "md" ? "" : ` ${size}`;
  const extra = className ? ` ${className}` : "";
  return (
    <svg className={`i${sizeCls}${extra}`} aria-hidden="true">
      <use href={`#i-${name}`} />
    </svg>
  );
}
