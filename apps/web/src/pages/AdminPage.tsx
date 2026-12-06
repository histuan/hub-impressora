import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type {
  AdapterType,
  CreatePrinterInput,
  PrinterConnectionConfig,
  PrinterProfile,
  SessionUser,
  UpdatePrinterInput,
  UserRole,
} from "@lapam/shared";
import { hubApi } from "../api/client.js";
import { HubApiError } from "../api/types.js";
import { Icon } from "../components/Icon.js";
import { ModalDialog } from "../components/ModalDialog.js";
import { useHub } from "../context/HubContext.js";
import { formatRelativeDateTime } from "../core/formatters.js";
import { formatPrinterEndpoint } from "../core/printer-view-model.js";
import { Link } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";

interface PrinterFormState {
  name: string;
  model: string;
  adapterType: AdapterType;
  bedX: string;
  bedY: string;
  bedZ: string;
  maxNozzleTemp: string;
  maxBedTemp: string;
  cameraUrl: string;
  maintenanceMode: boolean;
  mockPreset: "k1-max" | "ender-3-v2" | "custom";
  mockSpeed: string;
  moonrakerUrl: string;
  moonrakerApiKey: string;
  moonrakerMinStorage: string;
  marlinDevicePath: string;
  marlinBaudRate: string;
  marlinDaemonUrl: string;
}

const DEFAULT_PRINTER_FORM: PrinterFormState = {
  name: "",
  model: "",
  adapterType: "moonraker",
  bedX: "220",
  bedY: "220",
  bedZ: "250",
  maxNozzleTemp: "260",
  maxBedTemp: "100",
  cameraUrl: "",
  maintenanceMode: false,
  mockPreset: "custom",
  mockSpeed: "60",
  moonrakerUrl: "http://192.168.50.10:7125",
  moonrakerApiKey: "",
  moonrakerMinStorage: "500",
  marlinDevicePath: "/dev/serial/by-path/",
  marlinBaudRate: "115200",
  marlinDaemonUrl: "",
};

function profileToForm(profile: PrinterProfile): PrinterFormState {
  const base: PrinterFormState = {
    ...DEFAULT_PRINTER_FORM,
    name: profile.name,
    model: profile.model,
    adapterType: profile.adapterType,
    bedX: String(profile.bedX),
    bedY: String(profile.bedY),
    bedZ: String(profile.bedZ),
    maxNozzleTemp: String(profile.maxNozzleTemp),
    maxBedTemp: String(profile.maxBedTemp),
    cameraUrl: profile.cameraUrl ?? "",
    maintenanceMode: profile.maintenanceMode,
  };
  if (profile.connectionConfig.type === "mock") {
    base.mockPreset = profile.connectionConfig.preset;
    base.mockSpeed = String(profile.connectionConfig.speedMultiplier);
  } else if (profile.connectionConfig.type === "moonraker") {
    base.moonrakerUrl = profile.connectionConfig.baseUrl;
    base.moonrakerMinStorage = String(profile.connectionConfig.minFreeStorageMb);
  } else {
    base.marlinDevicePath = profile.connectionConfig.devicePath;
    base.marlinBaudRate = String(profile.connectionConfig.baudRate);
    base.marlinDaemonUrl = profile.connectionConfig.daemonUrl ?? "";
  }
  return base;
}

function buildConnectionConfig(form: PrinterFormState): PrinterConnectionConfig {
  if (form.adapterType === "mock") {
    return {
      type: "mock",
      preset: form.mockPreset,
      speedMultiplier: Number(form.mockSpeed) || 60,
    };
  }
  if (form.adapterType === "moonraker") {
    const apiKey = form.moonrakerApiKey.trim();
    return {
      type: "moonraker",
      baseUrl: form.moonrakerUrl.trim(),
      ...(apiKey ? { apiKey } : {}),
      minFreeStorageMb: Number(form.moonrakerMinStorage) || 500,
    };
  }
  const daemonUrl = form.marlinDaemonUrl.trim();
  return {
    type: "marlin-serial",
    devicePath: form.marlinDevicePath.trim(),
    baudRate: Number(form.marlinBaudRate) || 115200,
    ...(daemonUrl ? { daemonUrl } : {}),
  };
}

interface UserFormState {
  username: string;
  displayName: string;
  password: string;
  role: UserRole;
  active: boolean;
}

const DEFAULT_USER_FORM: UserFormState = {
  username: "",
  displayName: "",
  password: "",
  role: "member",
  active: true,
};

export function AdminPage() {
  const {
    user: currentUser,
    printers,
    initialDataLoaded,
    dataError,
    refreshAll,
    invalidateSession,
    updateCurrentUser,
    showToast,
  } = useHub();
  const [users, setUsers] = useState<SessionUser[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const usersAbortRef = useRef<AbortController | null>(null);

  // Printer dialog state
  const [printerModalMode, setPrinterModalMode] = useState<"closed" | "create" | "edit">("closed");
  const [editingPrinterId, setEditingPrinterId] = useState<string | null>(null);
  const [editingPrinterSnapshot, setEditingPrinterSnapshot] = useState<PrinterProfile | null>(null);
  const [printerForm, setPrinterForm] = useState<PrinterFormState>(DEFAULT_PRINTER_FORM);
  const [printerSaving, setPrinterSaving] = useState(false);
  const [printerError, setPrinterError] = useState<string | null>(null);
  const printerSavingRef = useRef(false);

  // Delete printer confirmation state
  const [deletingPrinter, setDeletingPrinter] = useState<PrinterProfile | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletePendingRef = useRef(false);

  // User dialog state
  const [userModalMode, setUserModalMode] = useState<"closed" | "create" | "edit">("closed");
  const [editingUser, setEditingUser] = useState<SessionUser | null>(null);
  const [userForm, setUserForm] = useState<UserFormState>(DEFAULT_USER_FORM);
  const [userSaving, setUserSaving] = useState(false);
  const [userError, setUserError] = useState<string | null>(null);
  const userSavingRef = useRef(false);

  const loadUsers = useCallback(async () => {
    if (currentUser?.role !== "admin") return;
    usersAbortRef.current?.abort();
    const controller = new AbortController();
    usersAbortRef.current = controller;
    setLoadingUsers(true);
    try {
      const list = await hubApi.listUsers(controller.signal);
      if (!controller.signal.aborted) {
        setUsers(list);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError && err.statusCode !== 401) {
        showToast(err.userMessage, "err");
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoadingUsers(false);
      }
    }
  }, [currentUser?.role, showToast]);

  useEffect(() => {
    void loadUsers();
    return () => {
      usersAbortRef.current?.abort();
    };
  }, [loadUsers]);

  if (currentUser?.role !== "admin") {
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

  const openCreatePrinter = () => {
    setEditingPrinterId(null);
    setEditingPrinterSnapshot(null);
    setPrinterForm(DEFAULT_PRINTER_FORM);
    setPrinterError(null);
    setPrinterModalMode("create");
  };

  const openEditPrinter = (profile: PrinterProfile) => {
    setEditingPrinterId(profile.id);
    setEditingPrinterSnapshot(profile);
    setPrinterForm(profileToForm(profile));
    setPrinterError(null);
    setPrinterModalMode("edit");
  };

  const handleSavePrinter = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (printerSavingRef.current) return;
    printerSavingRef.current = true;
    setPrinterSaving(true);
    setPrinterError(null);
    const cameraUrl = printerForm.cameraUrl.trim();
    const payloadBase: CreatePrinterInput = {
      name: printerForm.name.trim(),
      model: printerForm.model.trim(),
      bedX: Number(printerForm.bedX),
      bedY: Number(printerForm.bedY),
      bedZ: Number(printerForm.bedZ),
      maxNozzleTemp: Number(printerForm.maxNozzleTemp),
      maxBedTemp: Number(printerForm.maxBedTemp),
      connectionConfig: buildConnectionConfig(printerForm),
      cameraUrl: cameraUrl ? cameraUrl : null,
      maintenanceMode: printerForm.maintenanceMode,
    };

    try {
      if (printerModalMode === "create") {
        await hubApi.createPrinter(payloadBase);
      } else if (editingPrinterId) {
        const baseline =
          editingPrinterSnapshot ??
          printers.find((p) => p.profile.id === editingPrinterId)?.profile;
        const patch: UpdatePrinterInput = baseline
          ? buildPrinterDiffPatch(baseline, payloadBase)
          : payloadBase;
        await hubApi.updatePrinter(editingPrinterId, patch);
      }
      showToast(STRINGS.admin.printerSavedToast(payloadBase.name));
      setPrinterModalMode("closed");
      setEditingPrinterSnapshot(null);
      try {
        await refreshAll();
      } catch (refreshErr) {
        if (refreshErr instanceof HubApiError && refreshErr.statusCode !== 401) {
          showToast(refreshErr.userMessage, "err");
        }
      }
    } catch (err) {
      setPrinterError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.VALIDATION_ERROR,
      );
    } finally {
      printerSavingRef.current = false;
      setPrinterSaving(false);
    }
  };

  const handleConfirmDeletePrinter = async () => {
    if (!deletingPrinter || deletePendingRef.current) return;
    deletePendingRef.current = true;
    setDeletePending(true);
    setDeleteError(null);
    try {
      await hubApi.deletePrinter(deletingPrinter.id);
      const deletedName = deletingPrinter.name;
      setDeletingPrinter(null);
      showToast(STRINGS.admin.printerDeletedToast(deletedName));
      try {
        await refreshAll();
      } catch (refreshErr) {
        if (refreshErr instanceof HubApiError && refreshErr.statusCode !== 401) {
          showToast(refreshErr.userMessage, "err");
        }
      }
    } catch (err) {
      setDeleteError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.INTERNAL_ERROR,
      );
    } finally {
      deletePendingRef.current = false;
      setDeletePending(false);
    }
  };

  const openCreateUser = () => {
    setEditingUser(null);
    setUserForm(DEFAULT_USER_FORM);
    setUserError(null);
    setUserModalMode("create");
  };

  const openEditUser = (target: SessionUser) => {
    setEditingUser(target);
    setUserForm({
      username: target.username,
      displayName: target.displayName,
      password: "",
      role: target.role,
      active: target.active,
    });
    setUserError(null);
    setUserModalMode("edit");
  };

  const handleSaveUser = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (userSavingRef.current) return;
    userSavingRef.current = true;
    setUserSaving(true);
    setUserError(null);
    try {
      const changedOwnPassword =
        userModalMode === "edit" &&
        editingUser?.id === currentUser.id &&
        userForm.password.length > 0;

      if (userModalMode === "create") {
        await hubApi.createUser({
          username: userForm.username.trim(),
          displayName: userForm.displayName.trim(),
          password: userForm.password,
          role: userForm.role,
        });
        showToast(STRINGS.admin.userSavedToast(userForm.username.trim()));
      } else if (editingUser) {
        const updatedUser = await hubApi.updateUser(editingUser.id, {
          displayName: userForm.displayName.trim(),
          role: userForm.role,
          active: userForm.active,
          ...(userForm.password ? { password: userForm.password } : {}),
        });
        setUserModalMode("closed");
        if (changedOwnPassword) {
          // Server revoked all sessions for this user; tear down authenticated UI cleanly.
          invalidateSession(false);
          return;
        }
        if (updatedUser.id === currentUser.id) {
          updateCurrentUser(updatedUser);
        }
        showToast(STRINGS.admin.userSavedToast(editingUser.username));
      }
      setUserModalMode("closed");
      await loadUsers();
    } catch (err) {
      setUserError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.VALIDATION_ERROR,
      );
    } finally {
      userSavingRef.current = false;
      setUserSaving(false);
    }
  };

  const isEditingSelf = editingUser?.id === currentUser.id;

  return (
    <div className="panel-inner">
      <div className="ph">
        <h1>{STRINGS.admin.title}</h1>
        <p>{STRINGS.admin.subtitle}</p>
      </div>

      <div className="admin-stack">
        {/* Printers section */}
        <section className="card" aria-labelledby="admin-printers-title">
          <div className="admin-card-head">
            <div>
              <h2 id="admin-printers-title">{STRINGS.admin.printersTitle}</h2>
              <p>{STRINGS.admin.printersDesc}</p>
            </div>
            <button
              type="button"
              className="btn pri sm"
              onClick={openCreatePrinter}
            >
              <Icon name="plus" size="sm" />
              {STRINGS.admin.newPrinterBtn}
            </button>
          </div>

          <div className="table-wrap resp-table">
            <table>
              <thead>
                <tr>
                  <th scope="col">{STRINGS.admin.table.printer}</th>
                  <th scope="col">{STRINGS.admin.table.connection}</th>
                  <th scope="col">{STRINGS.admin.table.limits}</th>
                  <th scope="col">{STRINGS.admin.table.status}</th>
                  <th scope="col" className="col-act">
                    {STRINGS.admin.table.actions}
                  </th>
                </tr>
              </thead>
              <tbody>
                {!initialDataLoaded && dataError ? (
                  <tr className="empty-row">
                    <td colSpan={5} className="empty-cell" role="alert">
                      <div className="empty-cell-title">
                        {STRINGS.dashboard.loadErrorTitle}
                      </div>
                      <div className="muted empty-cell-sub">
                        {STRINGS.dashboard.loadErrorDesc} ({dataError})
                      </div>
                      <button
                        type="button"
                        className="btn pri sm"
                        onClick={() => void refreshAll().catch(() => undefined)}
                      >
                        <Icon name="refresh" size="sm" />
                        {STRINGS.dashboard.retryBtn}
                      </button>
                    </td>
                  </tr>
                ) : printers.length === 0 ? (
                  <tr className="empty-row">
                    <td colSpan={5} className="empty-cell muted">
                      {STRINGS.admin.printersEmpty}
                    </td>
                  </tr>
                ) : (
                  printers.map(({ profile, status }) => {
                  const ep = formatPrinterEndpoint(profile);
                  return (
                    <tr key={profile.id}>
                      <th scope="row" className="hc-file">
                        <div>
                          <div>{profile.name}</div>
                          <span className="note-sub">{profile.model}</span>
                        </div>
                      </th>
                      <td
                        className="hc-meta"
                        data-lbl={STRINGS.admin.table.connection}
                      >
                        <span>
                          {STRINGS.labels.adapterType[profile.adapterType]}
                        </span>
                        <span className="note-sub mono">{ep.displayValue}</span>
                      </td>
                      <td
                        className="hc-meta"
                        data-lbl={STRINGS.admin.table.limits}
                      >
                        <span>
                          {profile.bedX} × {profile.bedY} × {profile.bedZ} mm
                        </span>
                        <span className="note-sub">
                          {STRINGS.printerCard.thermalLimitsValue(
                            profile.maxNozzleTemp,
                            profile.maxBedTemp,
                          )}
                        </span>
                      </td>
                      <td className="hc-status">
                        {profile.maintenanceMode ? (
                          <span className="badge b-warn">
                            <Icon name="wrench" size="sm" />
                            {STRINGS.printerCard.maintenanceBadge}
                          </span>
                        ) : (
                          <span
                            className={`badge ${status.state === "offline" || status.state === "error" ? "b-err" : status.state === "printing" ? "b-run" : "b-ok"}`}
                          >
                            {STRINGS.labels.operationalState[status.state]}
                          </span>
                        )}
                      </td>
                      <td className="hc-act">
                        <div className="row-actions">
                          <button
                            type="button"
                            className="btn sec xs"
                            onClick={() => openEditPrinter(profile)}
                          >
                            <Icon name="edit" size="sm" />
                            {STRINGS.admin.actions.edit}
                          </button>
                          <button
                            type="button"
                            className="btn dan xs"
                            onClick={() => {
                              setDeleteError(null);
                              setDeletingPrinter(profile);
                            }}
                          >
                            <Icon name="trash" size="sm" />
                            {STRINGS.admin.actions.delete}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Users section */}
        <section className="card" aria-labelledby="admin-users-title">
          <div className="admin-card-head">
            <div>
              <h2 id="admin-users-title">{STRINGS.admin.usersTitle}</h2>
              <p>{STRINGS.admin.usersDesc}</p>
            </div>
            <button
              type="button"
              className="btn pri sm"
              onClick={openCreateUser}
            >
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
                  <tr className="empty-row">
                    <td colSpan={5} className="empty-cell muted">
                      {STRINGS.admin.loadingUsers}
                    </td>
                  </tr>
                ) : (
                  users.map((u) => (
                    <tr key={u.id}>
                      <th scope="row" className="hc-file">
                        <div>
                          <div>
                            {u.displayName}{" "}
                            {u.id === currentUser.id && (
                              <span className="tab-count">
                                {STRINGS.admin.youBadge}
                              </span>
                            )}
                          </div>
                          <span className="note-sub mono">@{u.username}</span>
                        </div>
                      </th>
                      <td
                        className="hc-meta"
                        data-lbl={STRINGS.admin.table.role}
                      >
                        <span
                          className={`badge ${u.role === "admin" ? "b-run" : "b-idle"}`}
                        >
                          {STRINGS.labels.role[u.role]}
                        </span>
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
                        <button
                          type="button"
                          className="btn sec xs"
                          onClick={() => openEditUser(u)}
                        >
                          <Icon name="edit" size="sm" />
                          {STRINGS.admin.actions.edit}
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* Add / Edit Printer Dialog */}
      <ModalDialog
        open={printerModalMode !== "closed"}
        onClose={() => {
          if (!printerSavingRef.current) setPrinterModalMode("closed");
        }}
        labelledBy="printer-form-title"
        closedBy={printerSaving ? "none" : "closerequest"}
      >
        <div className="dlg-h">
          <div>
            <div className="field-label">{STRINGS.admin.title}</div>
            <h2 id="printer-form-title">
              {printerModalMode === "create"
                ? STRINGS.admin.createPrinterTitle
                : STRINGS.admin.editPrinterTitle}
            </h2>
          </div>
          <button
            type="button"
            className="x"
            disabled={printerSaving}
            onClick={() => setPrinterModalMode("closed")}
            aria-label={STRINGS.admin.actions.cancel}
          >
            <Icon name="x" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSavePrinter(e)}>
          <div className="dlg-b">
            {printerError && (
              <div className="alert-box err" role="alert">
                <Icon name="alert" size="sm" />
                <span>{printerError}</span>
              </div>
            )}

            <div className="form-grid">
              <div className="field">
                <label htmlFor="pf-name">{STRINGS.admin.fields.name}</label>
                <input
                  id="pf-name"
                  type="text"
                  required
                  maxLength={80}
                  value={printerForm.name}
                  onChange={(e) =>
                    setPrinterForm((f) => ({ ...f, name: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="pf-model">{STRINGS.admin.fields.model}</label>
                <input
                  id="pf-model"
                  type="text"
                  required
                  maxLength={80}
                  value={printerForm.model}
                  onChange={(e) =>
                    setPrinterForm((f) => ({ ...f, model: e.target.value }))
                  }
                />
              </div>

              <div className="field span-2">
                <label htmlFor="pf-adapter">
                  {STRINGS.admin.fields.adapterType}
                </label>
                <select
                  id="pf-adapter"
                  value={printerForm.adapterType}
                  onChange={(e) =>
                    setPrinterForm((f) => ({
                      ...f,
                      adapterType: e.target.value as AdapterType,
                    }))
                  }
                >
                  <option value="moonraker">
                    {STRINGS.labels.adapterType.moonraker}
                  </option>
                  <option value="marlin-serial">
                    {STRINGS.labels.adapterType["marlin-serial"]}
                  </option>
                  <option value="mock">
                    {STRINGS.labels.adapterType.mock}
                  </option>
                </select>
              </div>

              {printerForm.adapterType === "moonraker" && (
                <>
                  <div className="field span-2">
                    <label htmlFor="pf-mr-url">
                      {STRINGS.admin.fields.moonrakerUrl}
                    </label>
                    <input
                      id="pf-mr-url"
                      type="url"
                      required
                      value={printerForm.moonrakerUrl}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          moonrakerUrl: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="pf-mr-key">
                      {STRINGS.admin.fields.moonrakerApiKey}
                    </label>
                    <input
                      id="pf-mr-key"
                      type="password"
                      value={printerForm.moonrakerApiKey}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          moonrakerApiKey: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="pf-mr-mb">
                      {STRINGS.admin.fields.moonrakerMinStorage}
                    </label>
                    <input
                      id="pf-mr-mb"
                      type="number"
                      min={100}
                      required
                      value={printerForm.moonrakerMinStorage}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          moonrakerMinStorage: e.target.value,
                        }))
                      }
                    />
                  </div>
                </>
              )}

              {printerForm.adapterType === "marlin-serial" && (
                <>
                  <div className="field span-2">
                    <label htmlFor="pf-usb-path">
                      {STRINGS.admin.fields.marlinDevicePath}
                    </label>
                    <input
                      id="pf-usb-path"
                      type="text"
                      className="mono"
                      required
                      value={printerForm.marlinDevicePath}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          marlinDevicePath: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="pf-baud">
                      {STRINGS.admin.fields.marlinBaudRate}
                    </label>
                    <input
                      id="pf-baud"
                      type="number"
                      min={9600}
                      required
                      value={printerForm.marlinBaudRate}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          marlinBaudRate: e.target.value,
                        }))
                      }
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="pf-daemon">
                      {STRINGS.admin.fields.marlinDaemonUrl}
                    </label>
                    <input
                      id="pf-daemon"
                      type="url"
                      placeholder="http://127.0.0.1:3100"
                      value={printerForm.marlinDaemonUrl}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          marlinDaemonUrl: e.target.value,
                        }))
                      }
                    />
                  </div>
                </>
              )}

              {printerForm.adapterType === "mock" && (
                <>
                  <div className="field">
                    <label htmlFor="pf-preset">
                      {STRINGS.admin.fields.mockPreset}
                    </label>
                    <select
                      id="pf-preset"
                      value={printerForm.mockPreset}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          mockPreset: e.target
                            .value as PrinterFormState["mockPreset"],
                        }))
                      }
                    >
                      <option value="k1-max">K1 Max</option>
                      <option value="ender-3-v2">Ender-3 V2</option>
                      <option value="custom">
                        {STRINGS.admin.mockPresetCustom}
                      </option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="pf-speed">
                      {STRINGS.admin.fields.mockSpeed}
                    </label>
                    <input
                      id="pf-speed"
                      type="number"
                      min={1}
                      max={1000}
                      required
                      value={printerForm.mockSpeed}
                      onChange={(e) =>
                        setPrinterForm((f) => ({
                          ...f,
                          mockSpeed: e.target.value,
                        }))
                      }
                    />
                  </div>
                </>
              )}
            </div>

            <div className="form-grid-3">
              <div className="field">
                <label htmlFor="pf-bx">{STRINGS.admin.fields.bedX}</label>
                <input
                  id="pf-bx"
                  type="number"
                  min={1}
                  max={2000}
                  required
                  value={printerForm.bedX}
                  onChange={(e) =>
                    setPrinterForm((f) => ({ ...f, bedX: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="pf-by">{STRINGS.admin.fields.bedY}</label>
                <input
                  id="pf-by"
                  type="number"
                  min={1}
                  max={2000}
                  required
                  value={printerForm.bedY}
                  onChange={(e) =>
                    setPrinterForm((f) => ({ ...f, bedY: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="pf-bz">{STRINGS.admin.fields.bedZ}</label>
                <input
                  id="pf-bz"
                  type="number"
                  min={1}
                  max={2000}
                  required
                  value={printerForm.bedZ}
                  onChange={(e) =>
                    setPrinterForm((f) => ({ ...f, bedZ: e.target.value }))
                  }
                />
              </div>
            </div>

            <div className="form-grid">
              <div className="field">
                <label htmlFor="pf-mn">
                  {STRINGS.admin.fields.maxNozzleTemp}
                </label>
                <input
                  id="pf-mn"
                  type="number"
                  min={150}
                  max={500}
                  required
                  value={printerForm.maxNozzleTemp}
                  onChange={(e) =>
                    setPrinterForm((f) => ({
                      ...f,
                      maxNozzleTemp: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="field">
                <label htmlFor="pf-mb">
                  {STRINGS.admin.fields.maxBedTemp}
                </label>
                <input
                  id="pf-mb"
                  type="number"
                  min={0}
                  max={200}
                  required
                  value={printerForm.maxBedTemp}
                  onChange={(e) =>
                    setPrinterForm((f) => ({
                      ...f,
                      maxBedTemp: e.target.value,
                    }))
                  }
                />
              </div>
              <div className="field span-2">
                <label htmlFor="pf-cam">
                  {STRINGS.admin.fields.cameraUrl}
                </label>
                <input
                  id="pf-cam"
                  type="url"
                  placeholder="http://127.0.0.1:8081/snapshot"
                  value={printerForm.cameraUrl}
                  onChange={(e) =>
                    setPrinterForm((f) => ({ ...f, cameraUrl: e.target.value }))
                  }
                />
              </div>
            </div>

            <label className="chk">
              <input
                type="checkbox"
                checked={printerForm.maintenanceMode}
                onChange={(e) =>
                  setPrinterForm((f) => ({
                    ...f,
                    maintenanceMode: e.target.checked,
                  }))
                }
              />
              <span>
                <b>{STRINGS.admin.fields.maintenanceMode}</b>
              </span>
            </label>
          </div>

          <div className="dlg-f">
            <button
              type="button"
              className="btn sec"
              disabled={printerSaving}
              onClick={() => setPrinterModalMode("closed")}
            >
              {STRINGS.admin.actions.cancel}
            </button>
            <button
              type="submit"
              className="btn pri"
              disabled={printerSaving}
            >
              {printerSaving
                ? STRINGS.admin.actions.saving
                : printerModalMode === "create"
                  ? STRINGS.admin.actions.create
                  : STRINGS.admin.actions.save}
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Delete Printer Confirmation Dialog */}
      <ModalDialog
        open={deletingPrinter !== null}
        onClose={() => {
          if (!deletePendingRef.current) setDeletingPrinter(null);
        }}
        labelledBy="delete-printer-title"
        closedBy={deletePending ? "none" : "closerequest"}
      >
        {deletingPrinter && (
          <>
            <div className="dlg-h">
              <div>
                <div className="field-label">{STRINGS.admin.title}</div>
                <h2 id="delete-printer-title">
                  {STRINGS.admin.deletePrinterTitle}
                </h2>
              </div>
              <button
                type="button"
                className="x"
                disabled={deletePending}
                onClick={() => setDeletingPrinter(null)}
                aria-label={STRINGS.admin.actions.cancel}
              >
                <Icon name="x" />
              </button>
            </div>
            <div className="dlg-b">
              <p style={{ margin: 0 }}>
                {STRINGS.admin.deletePrinterConfirm(deletingPrinter.name)}
              </p>
              {deleteError && (
                <div className="alert-box err" role="alert">
                  <Icon name="alert" size="sm" />
                  <span>{deleteError}</span>
                </div>
              )}
            </div>
            <div className="dlg-f">
              <button
                type="button"
                className="btn sec"
                autoFocus
                disabled={deletePending}
                onClick={() => setDeletingPrinter(null)}
              >
                {STRINGS.admin.actions.cancel}
              </button>
              <button
                type="button"
                className="btn dan arm"
                disabled={deletePending}
                onClick={() => void handleConfirmDeletePrinter()}
              >
                {STRINGS.admin.actions.delete}
              </button>
            </div>
          </>
        )}
      </ModalDialog>

      {/* Add / Edit User Dialog */}
      <ModalDialog
        open={userModalMode !== "closed"}
        onClose={() => {
          if (!userSavingRef.current) setUserModalMode("closed");
        }}
        labelledBy="user-form-title"
        closedBy={userSaving ? "none" : "closerequest"}
      >
        <div className="dlg-h">
          <div>
            <div className="field-label">{STRINGS.admin.usersTitle}</div>
            <h2 id="user-form-title">
              {userModalMode === "create"
                ? STRINGS.admin.createUserTitle
                : STRINGS.admin.editUserTitle}
            </h2>
          </div>
          <button
            type="button"
            className="x"
            disabled={userSaving}
            onClick={() => setUserModalMode("closed")}
            aria-label={STRINGS.admin.actions.cancel}
          >
            <Icon name="x" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSaveUser(e)}>
          <div className="dlg-b">
            {userError && (
              <div className="alert-box err" role="alert">
                <Icon name="alert" size="sm" />
                <span>{userError}</span>
              </div>
            )}

            <div className="form-grid">
              <div className="field">
                <label htmlFor="uf-username">
                  {STRINGS.admin.fields.username}
                </label>
                <input
                  id="uf-username"
                  type="text"
                  required
                  minLength={3}
                  maxLength={32}
                  disabled={userModalMode === "edit"}
                  value={userForm.username}
                  onChange={(e) =>
                    setUserForm((f) => ({ ...f, username: e.target.value }))
                  }
                />
              </div>

              <div className="field">
                <label htmlFor="uf-display">
                  {STRINGS.admin.fields.displayName}
                </label>
                <input
                  id="uf-display"
                  type="text"
                  required
                  maxLength={80}
                  value={userForm.displayName}
                  onChange={(e) =>
                    setUserForm((f) => ({ ...f, displayName: e.target.value }))
                  }
                />
              </div>

              <div className="field">
                <label htmlFor="uf-password">
                  {userModalMode === "create"
                    ? STRINGS.admin.fields.password
                    : STRINGS.admin.fields.passwordEdit}
                </label>
                <input
                  id="uf-password"
                  type="password"
                  required={userModalMode === "create"}
                  minLength={userModalMode === "create" || userForm.password ? 8 : undefined}
                  maxLength={128}
                  value={userForm.password}
                  onChange={(e) =>
                    setUserForm((f) => ({ ...f, password: e.target.value }))
                  }
                />
              </div>

              <div className="field">
                <label htmlFor="uf-role">{STRINGS.admin.fields.role}</label>
                <select
                  id="uf-role"
                  disabled={isEditingSelf}
                  value={userForm.role}
                  onChange={(e) =>
                    setUserForm((f) => ({
                      ...f,
                      role: e.target.value as UserRole,
                    }))
                  }
                >
                  <option value="member">{STRINGS.labels.role.member}</option>
                  <option value="admin">{STRINGS.labels.role.admin}</option>
                </select>
              </div>
            </div>

            {userModalMode === "edit" && (
              <label className="chk">
                <input
                  type="checkbox"
                  disabled={isEditingSelf}
                  checked={userForm.active}
                  onChange={(e) =>
                    setUserForm((f) => ({ ...f, active: e.target.checked }))
                  }
                />
                <span>
                  <b>{STRINGS.admin.fields.active}</b>
                </span>
              </label>
            )}
          </div>

          <div className="dlg-f">
            <button
              type="button"
              className="btn sec"
              disabled={userSaving}
              onClick={() => setUserModalMode("closed")}
            >
              {STRINGS.admin.actions.cancel}
            </button>
            <button type="submit" className="btn pri" disabled={userSaving}>
              {userSaving
                ? STRINGS.admin.actions.saving
                : userModalMode === "create"
                  ? STRINGS.admin.actions.create
                  : STRINGS.admin.actions.save}
            </button>
          </div>
        </form>
      </ModalDialog>
    </div>
  );
}

function buildPrinterDiffPatch(
  existing: PrinterProfile,
  next: CreatePrinterInput,
): UpdatePrinterInput {
  const patch: UpdatePrinterInput = {};
  if (next.name !== existing.name) patch.name = next.name;
  if (next.model !== existing.model) patch.model = next.model;
  if (next.bedX !== existing.bedX) patch.bedX = next.bedX;
  if (next.bedY !== existing.bedY) patch.bedY = next.bedY;
  if (next.bedZ !== existing.bedZ) patch.bedZ = next.bedZ;
  if (next.maxNozzleTemp !== existing.maxNozzleTemp) {
    patch.maxNozzleTemp = next.maxNozzleTemp;
  }
  if (next.maxBedTemp !== existing.maxBedTemp) {
    patch.maxBedTemp = next.maxBedTemp;
  }
  if (next.cameraUrl !== existing.cameraUrl) patch.cameraUrl = next.cameraUrl;
  if (next.maintenanceMode !== existing.maintenanceMode) {
    patch.maintenanceMode = next.maintenanceMode;
  }
  if (
    JSON.stringify(next.connectionConfig) !==
    JSON.stringify(existing.connectionConfig)
  ) {
    patch.connectionConfig = next.connectionConfig;
  }
  return patch;
}
