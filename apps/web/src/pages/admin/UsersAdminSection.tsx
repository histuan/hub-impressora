import type { SessionUser } from "@lapin/shared";
import { Icon } from "../../components/Icon.js";
import { RoleBadge } from "../../components/RoleBadge.js";
import {
  TableErrorRow,
  TableStatusRow,
} from "../../components/StateFeedback.js";
import { UserAvatar } from "../../components/UserAvatar.js";
import { formatRelativeDateTime } from "../../core/formatters.js";
import { STRINGS } from "../../strings/pt-br.js";

export interface UsersAdminSectionProps {
  currentUserId: string;
  isMasterAdmin: boolean;
  users: SessionUser[];
  loadingUsers: boolean;
  usersError: string | null;
  onRetry: () => void;
  onCreate: () => void;
  onEdit: (user: SessionUser) => void;
  onDelete: (user: SessionUser) => void;
}

export function UsersAdminSection({
  currentUserId,
  isMasterAdmin,
  users,
  loadingUsers,
  usersError,
  onRetry,
  onCreate,
  onEdit,
  onDelete,
}: UsersAdminSectionProps) {
  return (
    <section className="card" aria-labelledby="admin-users-title">
      <div className="admin-card-head">
        <div>
          <h2 id="admin-users-title">{STRINGS.admin.usersTitle}</h2>
          <p>{STRINGS.admin.usersDesc}</p>
        </div>
        <button type="button" className="btn pri sm" onClick={onCreate}>
          <Icon name="plus" size="sm" />
          {STRINGS.admin.newUserBtn}
        </button>
      </div>

      <div className="table-wrap resp-table">
        <table>
          <thead>
            <tr>
              <th scope="col">{STRINGS.admin.table.user}</th>
              <th scope="col">{STRINGS.admin.table.role}</th>
              <th scope="col">{STRINGS.admin.table.accountStatus}</th>
              <th scope="col">{STRINGS.admin.table.createdAt}</th>
              <th scope="col" className="col-act">
                {STRINGS.admin.table.actions}
              </th>
            </tr>
          </thead>
          <tbody>
            {loadingUsers && users.length === 0 ? (
              <TableStatusRow
                colSpan={5}
                message={STRINGS.admin.loadingUsers}
                isLoading
              />
            ) : usersError && users.length === 0 ? (
              <TableErrorRow
                colSpan={5}
                title={STRINGS.admin.usersLoadErrorTitle}
                description={STRINGS.admin.usersLoadErrorDesc}
                errorDetail={usersError}
                onRetry={onRetry}
              />
            ) : (
              users.map((u) => {
                const canEditUser = isMasterAdmin || u.role === "member";
                const canDeleteUser = isMasterAdmin && u.id !== currentUserId;
                return (
                  <tr key={u.id}>
                    <th scope="row" className="hc-file">
                      <div className="hist-file">
                        <UserAvatar user={u} size="sm" />
                        <div className="grow">
                          <div>
                            {u.displayName}{" "}
                            {u.id === currentUserId && (
                              <span className="tab-count">
                                {STRINGS.admin.youBadge}
                              </span>
                            )}
                          </div>
                          <span className="note-sub mono">@{u.username}</span>
                        </div>
                      </div>
                    </th>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.admin.table.role}
                    >
                      <RoleBadge role={u.role} />
                    </td>
                    <td className="hc-status">
                      <span
                        className={`badge ${u.active ? "b-ok" : "b-err"}`}
                      >
                        {u.active
                          ? STRINGS.admin.activeBadge
                          : STRINGS.admin.inactiveBadge}
                      </span>
                    </td>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.admin.table.createdAt}
                    >
                      {formatRelativeDateTime(u.createdAt)}
                    </td>
                    <td className="hc-act">
                      {canEditUser || canDeleteUser ? (
                        <div className="row-actions">
                          {canEditUser && (
                            <button
                              type="button"
                              className="btn sec xs"
                              aria-label={STRINGS.admin.actions.editUserAria(
                                u.displayName,
                              )}
                              onClick={() => onEdit(u)}
                            >
                              <Icon name="edit" size="sm" />
                              {STRINGS.admin.actions.edit}
                            </button>
                          )}
                          {canDeleteUser && (
                            <button
                              type="button"
                              className="btn dan xs"
                              aria-label={STRINGS.admin.actions.deleteUserAria(
                                u.displayName,
                              )}
                              onClick={() => onDelete(u)}
                            >
                              <Icon name="trash" size="sm" />
                              {STRINGS.admin.actions.delete}
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
