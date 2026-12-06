import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SessionUser, UserRole } from "@lapin/shared";
import { hubApi } from "../../api/client.js";
import { HubApiError } from "../../api/types.js";
import { Icon } from "../../components/Icon.js";
import { ModalDialog } from "../../components/ModalDialog.js";
import { PasswordInput } from "../../components/PasswordInput.js";
import { STRINGS } from "../../strings/pt-br.js";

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

export interface UserFormModalProps {
  mode: "closed" | "create" | "edit";
  editingUser: SessionUser | null;
  currentUserId: string;
  isMasterAdmin: boolean;
  onClose: () => void;
  onOwnPasswordChanged: () => void;
  onOwnProfileUpdated: (user: SessionUser) => void;
  onSaved: (username: string) => Promise<void>;
}

export function UserFormModal({
  mode,
  editingUser,
  currentUserId,
  isMasterAdmin,
  onClose,
  onOwnPasswordChanged,
  onOwnProfileUpdated,
  onSaved,
}: UserFormModalProps) {
  const [form, setForm] = useState<UserFormState>(DEFAULT_USER_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);

  useEffect(() => {
    if (mode === "closed" || mode === "create") {
      setForm(DEFAULT_USER_FORM);
      setError(null);
    } else if (mode === "edit" && editingUser) {
      setForm({
        username: editingUser.username,
        displayName: editingUser.displayName,
        password: "",
        role: editingUser.role,
        active: editingUser.active,
      });
      setError(null);
    }
  }, [mode, editingUser]);

  const isEditingSelf = editingUser?.id === currentUserId;

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);

    try {
      const changedOwnPassword =
        mode === "edit" &&
        editingUser?.id === currentUserId &&
        form.password.length > 0;

      if (mode === "create") {
        const username = form.username.trim();
        await hubApi.createUser({
          username,
          displayName: form.displayName.trim(),
          password: form.password,
          role: isMasterAdmin ? form.role : "member",
        });
        savingRef.current = false;
        setSaving(false);
        onClose();
        void onSaved(username);
      } else if (editingUser) {
        const payload = isMasterAdmin
          ? {
              displayName: form.displayName.trim(),
              role: form.role,
              active: form.active,
              ...(form.password ? { password: form.password } : {}),
            }
          : {
              displayName: form.displayName.trim(),
              ...(form.password ? { password: form.password } : {}),
            };
        const updatedUser = await hubApi.updateUser(editingUser.id, payload);
        savingRef.current = false;
        setSaving(false);
        onClose();
        if (changedOwnPassword) {
          // Server revoked all sessions for this user; tear down authenticated UI cleanly.
          onOwnPasswordChanged();
          return;
        }
        if (updatedUser.id === currentUserId) {
          onOwnProfileUpdated(updatedUser);
        }
        void onSaved(editingUser.username);
      } else {
        savingRef.current = false;
        setSaving(false);
      }
    } catch (err) {
      savingRef.current = false;
      setSaving(false);
      setError(
        err instanceof HubApiError
          ? err.userMessage
          : STRINGS.errors.VALIDATION_ERROR,
      );
    }
  };

  return (
    <ModalDialog
      open={mode !== "closed"}
      onClose={() => {
        if (!savingRef.current) onClose();
      }}
      labelledBy="user-form-title"
      closedBy={saving ? "none" : "closerequest"}
    >
      <div className="dlg-h">
        <div>
          <h2 id="user-form-title">
            {mode === "create"
              ? STRINGS.admin.createUserTitle
              : STRINGS.admin.editUserTitle}
          </h2>
        </div>
        <button
          type="button"
          className="x"
          disabled={saving}
          onClick={onClose}
          aria-label={STRINGS.admin.actions.cancel}
        >
          <Icon name="x" />
        </button>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)}>
        <div className="dlg-b">
          {error && (
            <div className="alert-box err" role="alert">
              <Icon name="alert" size="sm" />
              <span>{error}</span>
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
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={mode === "edit"}
                value={form.username}
                onChange={(e) =>
                  setForm((f) => ({ ...f, username: e.target.value }))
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
                value={form.displayName}
                onChange={(e) =>
                  setForm((f) => ({ ...f, displayName: e.target.value }))
                }
              />
            </div>

            <div className="field">
              <label htmlFor="uf-password">
                {mode === "create"
                  ? STRINGS.admin.fields.password
                  : STRINGS.admin.fields.passwordEdit}
              </label>
              <PasswordInput
                id="uf-password"
                resetKey={`${mode}-${editingUser?.id ?? "new"}`}
                autoComplete="new-password"
                aria-describedby="uf-password-hint"
                required={mode === "create"}
                minLength={
                  mode === "create" || form.password ? 8 : undefined
                }
                maxLength={128}
                value={form.password}
                onChange={(e) =>
                  setForm((f) => ({ ...f, password: e.target.value }))
                }
              />
              <span id="uf-password-hint" className="field-hint">
                {mode === "create"
                  ? STRINGS.admin.fields.passwordHint
                  : STRINGS.admin.fields.passwordEditHint}
              </span>
            </div>

            <div className="field">
              <label htmlFor="uf-role">{STRINGS.admin.fields.role}</label>
              <select
                id="uf-role"
                disabled={!isMasterAdmin || isEditingSelf}
                aria-describedby={
                  !isMasterAdmin || isEditingSelf ? "uf-role-hint" : undefined
                }
                value={isMasterAdmin ? form.role : "member"}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    role: e.target.value as UserRole,
                  }))
                }
              >
                <option value="member">{STRINGS.labels.role.member}</option>
                {isMasterAdmin && (
                  <>
                    <option value="admin">{STRINGS.labels.role.admin}</option>
                    <option value="master_admin">
                      {STRINGS.labels.role.master_admin}
                    </option>
                  </>
                )}
              </select>
              {(!isMasterAdmin || isEditingSelf) && (
                <span id="uf-role-hint" className="field-hint">
                  {isEditingSelf
                    ? STRINGS.admin.fields.roleSelfHint
                    : STRINGS.admin.fields.roleRegularAdminHint}
                </span>
              )}
            </div>
          </div>

          {mode === "edit" && isMasterAdmin && (
            <label className="chk">
              <input
                type="checkbox"
                disabled={isEditingSelf}
                checked={form.active}
                onChange={(e) =>
                  setForm((f) => ({ ...f, active: e.target.checked }))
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
            disabled={saving}
            onClick={onClose}
          >
            {STRINGS.admin.actions.cancel}
          </button>
          <button type="submit" className="btn pri" disabled={saving}>
            {saving
              ? STRINGS.admin.actions.saving
              : mode === "create"
                ? STRINGS.admin.actions.create
                : STRINGS.admin.actions.save}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
