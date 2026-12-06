import type { UserRole } from "@lapin/shared";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface RoleBadgeProps {
  role: UserRole;
}

export function RoleBadge({ role }: RoleBadgeProps) {
  const toneClass =
    role === "master_admin" ? "b-master" : role === "admin" ? "b-run" : "b-idle";
  return (
    <span className={`badge ${toneClass}`}>
      {role === "master_admin" && <Icon name="shield" size="sm" />}
      {STRINGS.labels.role[role]}
    </span>
  );
}
