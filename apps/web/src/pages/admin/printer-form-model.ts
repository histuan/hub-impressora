import type {
  AdapterType,
  CreatePrinterInput,
  PrinterConnectionConfig,
  PrinterProfile,
  UpdatePrinterInput,
} from "@lapin/shared";

export interface PrinterFormState {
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

export const DEFAULT_PRINTER_FORM: PrinterFormState = {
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
  moonrakerUrl: "",
  moonrakerApiKey: "",
  moonrakerMinStorage: "500",
  marlinDevicePath: "",
  marlinBaudRate: "115200",
  marlinDaemonUrl: "",
};

export function profileToForm(profile: PrinterProfile): PrinterFormState {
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

export function buildConnectionConfig(
  form: PrinterFormState,
): PrinterConnectionConfig {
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

export function buildCreatePrinterPayload(
  form: PrinterFormState,
): CreatePrinterInput {
  const cameraUrl = form.cameraUrl.trim();
  return {
    name: form.name.trim(),
    model: form.model.trim(),
    bedX: Number(form.bedX),
    bedY: Number(form.bedY),
    bedZ: Number(form.bedZ),
    maxNozzleTemp: Number(form.maxNozzleTemp),
    maxBedTemp: Number(form.maxBedTemp),
    connectionConfig: buildConnectionConfig(form),
    cameraUrl: cameraUrl ? cameraUrl : null,
    maintenanceMode: form.maintenanceMode,
  };
}

/**
 * Computes a minimal update patch so untouched fields (including server-held
 * Moonraker API keys and active bed-state) are never accidentally overwritten.
 */
export function buildPrinterDiffPatch(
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
