import { useState } from "react";
import type { SessionUser } from "@lapin/shared";
import { hubApi } from "../api/client.js";
import { getInitials } from "../core/formatters.js";

export interface UserAvatarProps {
  user: Pick<SessionUser, "id" | "displayName" | "avatarUpdatedAt">;
  size?: "sm" | "md" | "lg" | "xl";
  className?: string;
}

export function UserAvatar({
  user,
  size = "md",
  className = "",
}: UserAvatarProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  const avatarSrc = user.avatarUpdatedAt
    ? hubApi.userAvatarUrl(user.id, user.avatarUpdatedAt)
    : null;
  const hasPhoto = avatarSrc !== null && failedSrc !== avatarSrc;

  const sizeClass =
    size === "sm"
      ? " avatar-sm"
      : size === "lg"
        ? " avatar-lg"
        : size === "xl"
          ? " avatar-xl"
          : "";
  const extraClass = className ? ` ${className}` : "";

  return (
    <span
      className={`avatar${sizeClass}${hasPhoto ? " has-photo" : ""}${extraClass}`}
      aria-hidden="true"
    >
      {hasPhoto && avatarSrc ? (
        <img
          src={avatarSrc}
          alt=""
          onError={() => setFailedSrc(avatarSrc)}
        />
      ) : (
        getInitials(user.displayName)
      )}
    </span>
  );
}
