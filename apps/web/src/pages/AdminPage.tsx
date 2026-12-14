import { useCallback, useEffect, useRef, useState } from "react";
import {
  isAdminRole,
  isMasterAdminRole,
  type PrinterProfile,
  type SessionUser,
} from "@lapin/shared";
import { hubApi } from "../api/client.js";
import { HubApiError } from "../api/types.js";
import { ConfirmDangerModal } from "../components/ConfirmDangerModal.js";
import { Icon } from "../components/Icon.js";
import { useHub } from "../context/HubContext.js";
import { Link } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { PrinterFormModal } from "./admin/PrinterFormModal.js";
import { PrintersAdminSection } from "./admin/PrintersAdminSection.js";
import { UserFormModal } from "./admin/UserFormModal.js";
import { UsersAdminSection } from "./admin/UsersAdminSection.js";

export function AdminPage() {
  const {
    user: currentUser,
    printers,
    bedClockMs,
    initialDataLoaded,
    dataError,
    refreshAll,
    invalidateSession,
    updateCurrentUser,
    showToast,
  } = useHub();

  const [users, setUsers] = useState<SessionUser[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const usersAbortRef = useRef<AbortController | null>(null);

  const [printerModal, setPrinterModal] = useState<{
    mode: "closed" | "create" | "edit";
    profile: PrinterProfile | null;
  }>({ mode: "closed", profile: null });

  const [deletingPrinter, setDeletingPrinter] = useState<PrinterProfile | null>(
    null,
  );
  const [deletePrinterPending, setDeletePrinterPending] = useState(false);
  const [deletePrinterError, setDeletePrinterError] = useState<string | null>(
    null,
  );
  const deletePrinterPendingRef = useRef(false);

  const [userModal, setUserModal] = useState<{
    mode: "closed" | "create" | "edit";
    user: SessionUser | null;
  }>({ mode: "closed", user: null });

  const [deletingUser, setDeletingUser] = useState<SessionUser | null>(null);
  const [deleteUserPending, setDeleteUserPending] = useState(false);
  const [deleteUserError, setDeleteUserError] = useState<string | null>(null);
  const deleteUserPendingRef = useRef(false);

  const isAdmin = isAdminRole(currentUser?.role);
  const isMasterAdmin = isMasterAdminRole(currentUser?.role);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    usersAbortRef.current?.abort();
    const controller = new AbortController();
    usersAbortRef.current = controller;
    setLoadingUsers(true);
    setUsersError(null);
    try {
      const list = await hubApi.listUsers(controller.signal);
      if (!controller.signal.aborted) {
        setUsers(list);
        setUsersError(null);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError && err.statusCode === 401) {
        return;
      }
      const msg =
        err instanceof HubApiError
          ? err.userMessage
          : STRINGS.errors.NETWORK_ERROR;
      setUsersError(msg);
      showToast(msg, "err");
    } finally {
      if (!controller.signal.aborted) {
        setLoadingUsers(false);
      }
    }
  }, [isAdmin, showToast]);

  useEffect(() => {
    void loadUsers();
    return () => {
      usersAbortRef.current?.abort();
    };
  }, [loadUsers]);

  if (!currentUser || !isAdmin) {
    return (
      <div className="panel-inner">
        <div className="empty-state">
          <h2>{STRINGS.admin.forbiddenTitle}</h2>
          <p>{STRINGS.admin.forbiddenDesc}</p>
          <Link className="btn pri sm" to={{ name: "dashboard" }}>
            {STRINGS.printerDetail.backToDashboard}
          </Link>
        </div>
      </div>
    );
  }

  const refreshHubSilently = async () => {
    try {
      await refreshAll();
    } catch (refreshErr) {
      if (refreshErr instanceof HubApiError && refreshErr.statusCode !== 401) {
        showToast(refreshErr.userMessage, "err");
      }
    }
  };

  const handleConfirmDeletePrinter = async () => {
    if (!deletingPrinter || deletePrinterPendingRef.current) return;
    deletePrinterPendingRef.current = true;
    setDeletePrinterPending(true);
    setDeletePrinterError(null);
    try {
      const deletedName = deletingPrinter.name;
      await hubApi.deletePrinter(deletingPrinter.id);
      setDeletingPrinter(null);
      showToast(STRINGS.admin.printerDeletedToast(deletedName));
      await refreshHubSilently();
    } catch (err) {
      setDeletePrinterError(
        err instanceof HubApiError
          ? err.userMessage
          : STRINGS.errors.INTERNAL_ERROR,
      );
    } finally {
      deletePrinterPendingRef.current = false;
      setDeletePrinterPending(false);
    }
  };

  const handleConfirmDeleteUser = async () => {
    if (!deletingUser || deleteUserPendingRef.current) return;
    deleteUserPendingRef.current = true;
    setDeleteUserPending(true);
    setDeleteUserError(null);
    try {
      const removedId = deletingUser.id;
      const removedUsername = deletingUser.username;
      await hubApi.deleteUser(removedId);
      setUsers((prev) => prev.filter((u) => u.id !== removedId));
      setDeletingUser(null);
      showToast(STRINGS.admin.userDeletedToast(removedUsername));
      await loadUsers();
    } catch (err) {
      setDeleteUserError(
        err instanceof HubApiError
          ? err.userMessage
          : STRINGS.errors.INTERNAL_ERROR,
      );
    } finally {
      deleteUserPendingRef.current = false;
      setDeleteUserPending(false);
    }
  };

  return (
    <div className="panel-inner">
      <div className="ph">
        <h1>{STRINGS.admin.title}</h1>
        <p>{STRINGS.admin.subtitle}</p>
      </div>

      <div
        className={`role-banner ${isMasterAdmin ? "is-master" : ""}`}
        role="note"
      >
        <Icon name="shield" size="sm" />
        <span>
          {isMasterAdmin
            ? STRINGS.admin.masterScopeBanner
            : STRINGS.admin.masterOnlyBanner}
        </span>
      </div>

      <div className="admin-stack">
        <PrintersAdminSection
          printers={printers}
          nowMs={bedClockMs}
          initialDataLoaded={initialDataLoaded}
          dataError={dataError}
          isMasterAdmin={isMasterAdmin}
          onRetry={() => void refreshAll().catch(() => undefined)}
          onCreate={() => setPrinterModal({ mode: "create", profile: null })}
          onEdit={(profile) => setPrinterModal({ mode: "edit", profile })}
          onDelete={(profile) => {
            setDeletePrinterError(null);
            setDeletingPrinter(profile);
          }}
        />

        <UsersAdminSection
          currentUserId={currentUser.id}
          isMasterAdmin={isMasterAdmin}
          users={users}
          loadingUsers={loadingUsers}
          usersError={usersError}
          onRetry={() => void loadUsers()}
          onCreate={() => setUserModal({ mode: "create", user: null })}
          onEdit={(user) => setUserModal({ mode: "edit", user })}
          onDelete={(user) => {
            setDeleteUserError(null);
            setDeletingUser(user);
          }}
        />
      </div>

      <PrinterFormModal
        mode={printerModal.mode}
        initialProfile={printerModal.profile}
        onClose={() => setPrinterModal({ mode: "closed", profile: null })}
        onSaved={async (printerName) => {
          showToast(STRINGS.admin.printerSavedToast(printerName));
          await refreshHubSilently();
        }}
      />

      <ConfirmDangerModal
        open={deletingPrinter !== null}
        titleId="delete-printer-title"
        title={STRINGS.admin.deletePrinterTitle}
        message={
          deletingPrinter
            ? STRINGS.admin.deletePrinterConfirm(deletingPrinter.name)
            : ""
        }
        errorMsg={deletePrinterError}
        pending={deletePrinterPending}
        onClose={() => setDeletingPrinter(null)}
        onConfirm={() => void handleConfirmDeletePrinter()}
      />

      <UserFormModal
        mode={userModal.mode}
        editingUser={userModal.user}
        currentUserId={currentUser.id}
        isMasterAdmin={isMasterAdmin}
        onClose={() => setUserModal({ mode: "closed", user: null })}
        onOwnPasswordChanged={() => invalidateSession(false)}
        onOwnProfileUpdated={updateCurrentUser}
        onSaved={async (username) => {
          showToast(STRINGS.admin.userSavedToast(username));
          await loadUsers();
        }}
      />

      <ConfirmDangerModal
        open={deletingUser !== null}
        titleId="delete-user-title"
        title={STRINGS.admin.deleteUserTitle}
        message={
          deletingUser
            ? STRINGS.admin.deleteUserConfirm(
                deletingUser.displayName,
                deletingUser.username,
              )
            : ""
        }
        errorMsg={deleteUserError}
        pending={deleteUserPending}
        onClose={() => setDeletingUser(null)}
        onConfirm={() => void handleConfirmDeleteUser()}
      />
    </div>
  );
}
