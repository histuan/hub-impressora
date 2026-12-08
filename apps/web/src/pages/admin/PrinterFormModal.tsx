import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  AdapterType,
  PrinterProfile,
  UpdatePrinterInput,
} from "@lapin/shared";
import { hubApi } from "../../api/client.js";
import { HubApiError } from "../../api/types.js";
import { Icon } from "../../components/Icon.js";
import { ModalDialog } from "../../components/ModalDialog.js";
import { PasswordInput } from "../../components/PasswordInput.js";
import { STRINGS } from "../../strings/pt-br.js";
import {
  buildCreatePrinterPayload,
  buildPrinterDiffPatch,
  DEFAULT_PRINTER_FORM,
  profileToForm,
  type PrinterFormState,
} from "./printer-form-model.js";

export interface PrinterFormModalProps {
  mode: "closed" | "create" | "edit";
  initialProfile: PrinterProfile | null;
  onClose: () => void;
  onSaved: (printerName: string) => Promise<void>;
}

export function PrinterFormModal({
  mode,
  initialProfile,
  onClose,
  onSaved,
}: PrinterFormModalProps) {
  const [form, setForm] = useState<PrinterFormState>(DEFAULT_PRINTER_FORM);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const snapshotRef = useRef<PrinterProfile | null>(null);

  useEffect(() => {
    if (mode === "closed" || mode === "create") {
      snapshotRef.current = null;
      setForm(DEFAULT_PRINTER_FORM);
      setError(null);
    } else if (mode === "edit" && initialProfile) {
      snapshotRef.current = initialProfile;
      setForm(profileToForm(initialProfile));
      setError(null);
    }
  }, [mode, initialProfile]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);

    const payload = buildCreatePrinterPayload(form);
    try {
      if (mode === "create") {
        await hubApi.createPrinter(payload);
      } else if (snapshotRef.current) {
        const patch: UpdatePrinterInput = buildPrinterDiffPatch(
          snapshotRef.current,
          payload,
        );
        await hubApi.updatePrinter(snapshotRef.current.id, patch);
      }
      savingRef.current = false;
      setSaving(false);
      onClose();
      void onSaved(payload.name);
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
      labelledBy="printer-form-title"
      closedBy={saving ? "none" : "closerequest"}
    >
      <div className="dlg-h">
        <div>
          <h2 id="printer-form-title">
            {mode === "create"
              ? STRINGS.admin.createPrinterTitle
              : STRINGS.admin.editPrinterTitle}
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
              <label htmlFor="pf-name">{STRINGS.admin.fields.name}</label>
              <input
                id="pf-name"
                type="text"
                required
                maxLength={80}
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              />
            </div>
            <div className="field">
              <label htmlFor="pf-model">{STRINGS.admin.fields.model}</label>
              <input
                id="pf-model"
                type="text"
                required
                maxLength={80}
                value={form.model}
                onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
              />
            </div>

            <div className="field span-2">
              <label htmlFor="pf-adapter">
                {STRINGS.admin.fields.adapterType}
              </label>
              <select
                id="pf-adapter"
                value={form.adapterType}
                onChange={(e) =>
                  setForm((f) => ({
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
                <option value="mock">{STRINGS.labels.adapterType.mock}</option>
              </select>
            </div>

            {form.adapterType === "moonraker" && (
              <>
                <div className="field span-2">
                  <label htmlFor="pf-mr-url">
                    {STRINGS.admin.fields.moonrakerUrl}
                  </label>
                  <input
                    id="pf-mr-url"
                    type="url"
                    required
                    placeholder="http://192.168.50.10:7125"
                    value={form.moonrakerUrl}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, moonrakerUrl: e.target.value }))
                    }
                  />
                </div>
                <div className="field">
                  <label htmlFor="pf-mr-key">
                    {STRINGS.admin.fields.moonrakerApiKey}
                  </label>
                  <PasswordInput
                    id="pf-mr-key"
                    resetKey={`${mode}-${initialProfile?.id ?? "new"}`}
                    autoComplete="new-password"
                    aria-describedby="pf-mr-key-hint"
                    value={form.moonrakerApiKey}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, moonrakerApiKey: e.target.value }))
                    }
                  />
                  <span id="pf-mr-key-hint" className="field-hint">
                    {mode === "create"
                      ? STRINGS.admin.fields.moonrakerApiKeyCreateHint
                      : STRINGS.admin.fields.moonrakerApiKeyHint}
                  </span>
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
                    value={form.moonrakerMinStorage}
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        moonrakerMinStorage: e.target.value,
                      }))
                    }
                  />
                </div>
              </>
            )}

            {form.adapterType === "marlin-serial" && (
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
                    placeholder="/dev/serial/by-path/platform-..."
                    aria-describedby="pf-usb-hint"
                    value={form.marlinDevicePath}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, marlinDevicePath: e.target.value }))
                    }
                  />
                  <span id="pf-usb-hint" className="field-hint">
                    {STRINGS.admin.fields.marlinDevicePathHint}
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="pf-baud">
                    {STRINGS.admin.fields.marlinBaudRate}
                  </label>
                  <input
                    id="pf-baud"
                    type="number"
                    min={9600}
                    max={1000000}
                    required
                    value={form.marlinBaudRate}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, marlinBaudRate: e.target.value }))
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
                    placeholder="http://127.0.0.1:3001"
                    aria-describedby="pf-daemon-hint"
                    value={form.marlinDaemonUrl}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, marlinDaemonUrl: e.target.value }))
                    }
                  />
                  <span id="pf-daemon-hint" className="field-hint">
                    {STRINGS.admin.fields.marlinDaemonUrlHint}
                  </span>
                </div>
              </>
            )}

            {form.adapterType === "mock" && (
              <>
                <div className="field">
                  <label htmlFor="pf-preset">
                    {STRINGS.admin.fields.mockPreset}
                  </label>
                  <select
                    id="pf-preset"
                    value={form.mockPreset}
                    onChange={(e) =>
                      setForm((f) => ({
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
                    value={form.mockSpeed}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, mockSpeed: e.target.value }))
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
                value={form.bedX}
                onChange={(e) => setForm((f) => ({ ...f, bedX: e.target.value }))}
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
                value={form.bedY}
                onChange={(e) => setForm((f) => ({ ...f, bedY: e.target.value }))}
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
                value={form.bedZ}
                onChange={(e) => setForm((f) => ({ ...f, bedZ: e.target.value }))}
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
                value={form.maxNozzleTemp}
                onChange={(e) =>
                  setForm((f) => ({ ...f, maxNozzleTemp: e.target.value }))
                }
              />
            </div>
            <div className="field">
              <label htmlFor="pf-mb">{STRINGS.admin.fields.maxBedTemp}</label>
              <input
                id="pf-mb"
                type="number"
                min={0}
                max={200}
                required
                value={form.maxBedTemp}
                onChange={(e) =>
                  setForm((f) => ({ ...f, maxBedTemp: e.target.value }))
                }
              />
            </div>
            <div className="field span-2">
              <label htmlFor="pf-cam">{STRINGS.admin.fields.cameraUrl}</label>
              <input
                id="pf-cam"
                type="url"
                aria-describedby="pf-cam-hint"
                placeholder="http://127.0.0.1:8081/snapshot"
                value={form.cameraUrl}
                onChange={(e) =>
                  setForm((f) => ({ ...f, cameraUrl: e.target.value }))
                }
              />
              <span id="pf-cam-hint" className="field-hint">
                {STRINGS.admin.fields.cameraUrlHint}
              </span>
            </div>
          </div>

          <label className="chk">
            <input
              type="checkbox"
              checked={form.maintenanceMode}
              onChange={(e) =>
                setForm((f) => ({ ...f, maintenanceMode: e.target.checked }))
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
