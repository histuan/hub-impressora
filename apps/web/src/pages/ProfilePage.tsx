import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";
import { hubApi } from "../api/client.js";
import { HubApiError } from "../api/types.js";
import { FontScaleControl } from "../components/FontScaleControl.js";
import { Icon } from "../components/Icon.js";
import { PasswordInput } from "../components/PasswordInput.js";
import { RoleBadge } from "../components/RoleBadge.js";
import { UserAvatar } from "../components/UserAvatar.js";
import { useHub } from "../context/HubContext.js";
import { formatRelativeDateTime } from "../core/formatters.js";
import { prepareAvatarUpload } from "../lib/avatar-upload.js";
import { STRINGS } from "../strings/pt-br.js";

export function ProfilePage() {
  const {
    user,
    loggingOut,
    logout,
    updateCurrentUser,
    notifyPasswordChanged,
    showToast,
  } = useHub();

  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const lastSyncedNameRef = useRef(user?.displayName ?? "");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const profileLockRef = useRef(false);

  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [removingAvatar, setRemovingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const avatarLockRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chooseAvatarBtnRef = useRef<HTMLButtonElement | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const passwordLockRef = useRef(false);

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    return () => {
      mountedRef.current = false;
      controller.abort();
      abortRef.current = null;
    };
  }, []);

  // Only sync external displayName changes when the input is not dirty
  useEffect(() => {
    const incoming = user?.displayName ?? "";
    setDisplayName((prev) =>
      prev === lastSyncedNameRef.current ? incoming : prev,
    );
    lastSyncedNameRef.current = incoming;
  }, [user?.displayName]);

  if (!user) return null;

  const trimmedName = displayName.trim();
  const nameUnchanged = trimmedName === user.displayName;
  const avatarBusy = uploadingAvatar || removingAvatar;

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (profileLockRef.current) return;
    setProfileError(null);

    if (!trimmedName) {
      setProfileError(STRINGS.profile.displayNameRequired);
      return;
    }

    profileLockRef.current = true;
    setSavingProfile(true);
    try {
      const updated = await hubApi.updateMyProfile(
        { displayName: trimmedName },
        abortRef.current?.signal,
      );
      if (!mountedRef.current) return;
      lastSyncedNameRef.current = updated.displayName;
      setDisplayName(updated.displayName);
      updateCurrentUser({
        id: updated.id,
        displayName: updated.displayName,
      });
      showToast(STRINGS.profile.profileSavedToast);
    } catch (err) {
      if (
        !mountedRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError && err.statusCode === 401) {
        return;
      }
      setProfileError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
    } finally {
      profileLockRef.current = false;
      if (mountedRef.current) {
        setSavingProfile(false);
      }
    }
  };

  const handleAvatarSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || avatarLockRef.current) return;

    setAvatarError(null);
    avatarLockRef.current = true;
    setUploadingAvatar(true);

    try {
      const prepared = await prepareAvatarUpload(file);
      if (!mountedRef.current || abortRef.current?.signal.aborted) return;
      const updated = await hubApi.uploadMyAvatar(
        prepared.blob,
        prepared.filename,
        abortRef.current?.signal,
      );
      if (!mountedRef.current) return;
      updateCurrentUser({
        id: updated.id,
        avatarUpdatedAt: updated.avatarUpdatedAt,
      });
      showToast(STRINGS.profile.avatarUpdatedToast);
    } catch (err) {
      if (
        !mountedRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError) {
        if (err.statusCode === 401) return;
        setAvatarError(err.userMessage);
      } else if (err instanceof Error && err.message === "AVATAR_TOO_LARGE") {
        setAvatarError(STRINGS.errors.AVATAR_TOO_LARGE);
      } else if (
        err instanceof Error &&
        err.message === "AVATAR_DIMENSIONS_TOO_LARGE"
      ) {
        setAvatarError(STRINGS.errors.AVATAR_DIMENSIONS_TOO_LARGE);
      } else if (
        err instanceof Error &&
        err.message === "AVATAR_INVALID_FORMAT"
      ) {
        setAvatarError(STRINGS.errors.AVATAR_INVALID_FORMAT);
      } else {
        setAvatarError(STRINGS.errors.NETWORK_ERROR);
      }
    } finally {
      avatarLockRef.current = false;
      if (mountedRef.current) {
        setUploadingAvatar(false);
      }
    }
  };

  const handleRemoveAvatar = async () => {
    if (avatarLockRef.current || !user.avatarUpdatedAt) return;
    setAvatarError(null);
    avatarLockRef.current = true;
    setRemovingAvatar(true);

    try {
      const updated = await hubApi.deleteMyAvatar(abortRef.current?.signal);
      if (!mountedRef.current) return;
      updateCurrentUser({
        id: updated.id,
        avatarUpdatedAt: updated.avatarUpdatedAt,
      });
      showToast(STRINGS.profile.avatarRemovedToast);
      // Keep keyboard focus from dropping to document.body when Remove button unmounts
      window.requestAnimationFrame(() => chooseAvatarBtnRef.current?.focus());
    } catch (err) {
      if (
        !mountedRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError && err.statusCode === 401) {
        return;
      }
      setAvatarError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
    } finally {
      avatarLockRef.current = false;
      if (mountedRef.current) {
        setRemovingAvatar(false);
      }
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (passwordLockRef.current) return;
    setPasswordError(null);

    if (!currentPassword) {
      setPasswordError(STRINGS.profile.currentPasswordRequired);
      return;
    }
    if (newPassword.length < 8) {
      setPasswordError(STRINGS.profile.passwordTooShort);
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError(STRINGS.profile.passwordMismatch);
      return;
    }

    passwordLockRef.current = true;
    setSavingPassword(true);
    try {
      const updated = await hubApi.changeMyPassword(
        {
          currentPassword,
          newPassword,
        },
        abortRef.current?.signal,
      );
      if (!mountedRef.current) return;
      notifyPasswordChanged(updated.id);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      showToast(STRINGS.profile.passwordChangedToast);
    } catch (err) {
      if (
        !mountedRef.current ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError && err.statusCode === 401) {
        return;
      }
      setPasswordError(
        err instanceof HubApiError ? err.userMessage : STRINGS.errors.NETWORK_ERROR,
      );
    } finally {
      passwordLockRef.current = false;
      if (mountedRef.current) {
        setSavingPassword(false);
      }
    }
  };

  return (
    <div className="panel-inner">
      <div className="ph">
        <h1>{STRINGS.profile.title}</h1>
        <p>{STRINGS.profile.subtitle}</p>
      </div>

      <div className="profile-grid">
        <div className="profile-col-main">
          <section className="card profile-card" aria-labelledby="profile-id-title">
            <div className="profile-card-head">
              <h2 id="profile-id-title">{STRINGS.profile.identityTitle}</h2>
              <p>{STRINGS.profile.identityDesc}</p>
            </div>

            <div className="profile-avatar-row">
              <UserAvatar user={user} size="xl" />
              <div className="profile-avatar-meta">
                <div className="profile-avatar-identity">
                  <strong>{user.displayName}</strong>
                  <span className="mono muted">@{user.username}</span>
                </div>
                <div className="profile-avatar-actions">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    aria-label={STRINGS.profile.avatarInputAria}
                    aria-hidden="true"
                    tabIndex={-1}
                    className="sr-only"
                    disabled={avatarBusy}
                    onChange={(e) => void handleAvatarSelected(e)}
                  />
                  <button
                    ref={chooseAvatarBtnRef}
                    type="button"
                    className="btn sec sm"
                    disabled={avatarBusy}
                    aria-describedby="profile-avatar-hint"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Icon name="camera" size="sm" />
                    {uploadingAvatar
                      ? STRINGS.profile.avatarUploading
                      : user.avatarUpdatedAt
                        ? STRINGS.profile.avatarChange
                        : STRINGS.profile.avatarChoose}
                  </button>
                  {user.avatarUpdatedAt && (
                    <button
                      type="button"
                      className="btn dan sm"
                      disabled={avatarBusy}
                      onClick={() => void handleRemoveAvatar()}
                    >
                      <Icon name="trash" size="sm" />
                      {removingAvatar
                        ? STRINGS.profile.avatarRemoving
                        : STRINGS.profile.avatarRemove}
                    </button>
                  )}
                </div>
                <span id="profile-avatar-hint" className="field-hint">
                  {STRINGS.profile.avatarHint}
                </span>
              </div>
            </div>

            {avatarError && (
              <div className="alert-box err" role="alert">
                <Icon name="alert" size="sm" />
                <span>{avatarError}</span>
              </div>
            )}

            <form
              className="profile-form"
              onSubmit={(e) => void handleSaveProfile(e)}
            >
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="profile-display-name">
                    {STRINGS.profile.displayNameLabel}
                  </label>
                  <input
                    id="profile-display-name"
                    type="text"
                    maxLength={80}
                    required
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder={STRINGS.profile.displayNamePlaceholder}
                    aria-invalid={profileError ? true : undefined}
                    aria-describedby={profileError ? "profile-name-err" : undefined}
                    disabled={savingProfile}
                  />
                </div>
                <div className="field">
                  <label htmlFor="profile-username">
                    {STRINGS.profile.usernameLabel}
                  </label>
                  <input
                    id="profile-username"
                    type="text"
                    className="mono"
                    value={`@${user.username}`}
                    aria-describedby="profile-username-hint"
                    disabled
                    readOnly
                  />
                  <span id="profile-username-hint" className="field-hint">
                    {STRINGS.profile.usernameHint}
                  </span>
                </div>
              </div>

              {profileError && (
                <div id="profile-name-err" className="alert-box err" role="alert">
                  <Icon name="alert" size="sm" />
                  <span>{profileError}</span>
                </div>
              )}

              <div className="profile-form-foot">
                <button
                  type="submit"
                  className="btn pri sm"
                  disabled={savingProfile || !trimmedName || nameUnchanged}
                >
                  <Icon name="check" size="sm" />
                  {savingProfile
                    ? STRINGS.profile.savingProfileBtn
                    : STRINGS.profile.saveProfileBtn}
                </button>
              </div>
            </form>
          </section>

          <section className="card profile-card" aria-labelledby="profile-sec-title">
            <div className="profile-card-head">
              <h2 id="profile-sec-title">{STRINGS.profile.securityTitle}</h2>
              <p>{STRINGS.profile.securityDesc}</p>
            </div>

            <form
              className="profile-form"
              onSubmit={(e) => void handleChangePassword(e)}
            >
              <div className="field">
                <label htmlFor="profile-cur-pw">
                  {STRINGS.profile.currentPasswordLabel}
                </label>
                <PasswordInput
                  id="profile-cur-pw"
                  autoComplete="current-password"
                  maxLength={128}
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder={STRINGS.profile.currentPasswordPlaceholder}
                  aria-invalid={passwordError ? true : undefined}
                  aria-describedby={passwordError ? "profile-pw-err" : undefined}
                  disabled={savingPassword}
                />
              </div>

              <div className="form-grid">
                <div className="field">
                  <label htmlFor="profile-new-pw">
                    {STRINGS.profile.newPasswordLabel}
                  </label>
                  <PasswordInput
                    id="profile-new-pw"
                    autoComplete="new-password"
                    minLength={8}
                    maxLength={128}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder={STRINGS.profile.newPasswordPlaceholder}
                    aria-invalid={passwordError ? true : undefined}
                    aria-describedby={passwordError ? "profile-pw-err" : undefined}
                    disabled={savingPassword}
                  />
                </div>
                <div className="field">
                  <label htmlFor="profile-confirm-pw">
                    {STRINGS.profile.confirmPasswordLabel}
                  </label>
                  <PasswordInput
                    id="profile-confirm-pw"
                    autoComplete="new-password"
                    minLength={8}
                    maxLength={128}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder={STRINGS.profile.confirmPasswordPlaceholder}
                    aria-invalid={passwordError ? true : undefined}
                    aria-describedby={passwordError ? "profile-pw-err" : undefined}
                    disabled={savingPassword}
                  />
                </div>
              </div>

              {passwordError && (
                <div id="profile-pw-err" className="alert-box err" role="alert">
                  <Icon name="alert" size="sm" />
                  <span>{passwordError}</span>
                </div>
              )}

              <div className="profile-form-foot">
                <button
                  type="submit"
                  className="btn pri sm"
                  disabled={
                    savingPassword ||
                    !currentPassword ||
                    !newPassword ||
                    !confirmPassword
                  }
                >
                  <Icon name="lock" size="sm" />
                  {savingPassword
                    ? STRINGS.profile.changingPasswordBtn
                    : STRINGS.profile.changePasswordBtn}
                </button>
              </div>
            </form>
          </section>
        </div>

        <div className="profile-col-side">
          <section className="card profile-card" aria-labelledby="profile-prefs-title">
            <div className="profile-card-head">
              <h2 id="profile-prefs-title">{STRINGS.profile.prefsTitle}</h2>
              <p>{STRINGS.profile.prefsDesc}</p>
            </div>
            <FontScaleControl />
          </section>

          <section className="card profile-card" aria-labelledby="profile-summary-title">
            <div className="profile-card-head">
              <h2 id="profile-summary-title">
                {STRINGS.profile.accountSummaryTitle}
              </h2>
            </div>
            <ul className="pop-list">
              <li>
                <span>{STRINGS.profile.usernameLabel}</span>
                <b className="mono">@{user.username}</b>
              </li>
              <li>
                <span>{STRINGS.accountPopover.roleLabel}</span>
                <RoleBadge role={user.role} />
              </li>
              <li>
                <span>{STRINGS.profile.memberSinceLabel}</span>
                <b>{formatRelativeDateTime(user.createdAt)}</b>
              </li>
            </ul>
            <div className="pop-actions">
              <button
                type="button"
                className="btn dan sm grow"
                disabled={loggingOut}
                onClick={() => void logout()}
              >
                <Icon name="logout" size="sm" />
                {loggingOut
                  ? STRINGS.accountPopover.loggingOut
                  : STRINGS.accountPopover.logoutBtn}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
