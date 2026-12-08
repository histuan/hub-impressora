import {
  ApiErrorBodySchema,
  type ChangeMyPasswordInput,
  type ConfirmBedInput,
  type CreatePrinterInput,
  type CreateUserInput,
  type ErrorCode,
  type LoginInput,
  type PrintJob,
  type PrinterProfile,
  type SessionUser,
  type UpdateMyProfileInput,
  type UpdatePrinterInput,
  type UpdateUserInput,
} from "@lapin/shared";
import {
  HubApiError,
  type AuditEntry,
  type HealthResponse,
  type PrinterWithStatus,
  type StartPrintResponse,
  type ValidateUploadResponse,
} from "./types.js";

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  formData?: FormData;
  signal?: AbortSignal | undefined;
  notifyUnauthorized?: boolean;
  default413Code?: ErrorCode;
}

async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;

  if (method !== "GET") {
    headers["x-requested-with"] = "fetch";
  }

  if (options.formData) {
    body = options.formData;
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw err;
    }
    throw new HubApiError("NETWORK_ERROR", 0);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let parsedJson: unknown = null;
  if (text.length > 0) {
    try {
      parsedJson = JSON.parse(text);
    } catch {
      parsedJson = null;
    }
  }

  if (!response.ok) {
    if (response.status === 401 && options.notifyUnauthorized !== false) {
      unauthorizedHandler?.();
    }
    const parsedErr = ApiErrorBodySchema.safeParse(parsedJson);
    if (parsedErr.success) {
      throw new HubApiError(
        parsedErr.data.error.code,
        response.status,
        parsedErr.data.error.details,
      );
    }
    throw new HubApiError(
      response.status === 401
        ? "UNAUTHORIZED"
        : response.status === 403
          ? "FORBIDDEN"
          : response.status === 413
            ? (options.default413Code ?? "GCODE_UPLOAD_TOO_LARGE")
            : response.status === 429
              ? "RATE_LIMITED"
              : "INTERNAL_ERROR",
      response.status,
    );
  }

  return parsedJson as T;
}

export const hubApi = {
  getHealth: (signal?: AbortSignal): Promise<HealthResponse> =>
    requestJson<HealthResponse>("/api/health", {
      notifyUnauthorized: false,
      signal,
    }),

  getMe: async (signal?: AbortSignal): Promise<SessionUser | null> => {
    try {
      const data = await requestJson<{ user: SessionUser }>("/api/auth/me", {
        notifyUnauthorized: false,
        signal,
      });
      return data.user;
    } catch (err) {
      if (err instanceof HubApiError && err.statusCode === 401) {
        return null;
      }
      throw err;
    }
  },

  login: async (input: LoginInput): Promise<SessionUser> => {
    const data = await requestJson<{ user: SessionUser }>("/api/auth/login", {
      method: "POST",
      body: input,
      notifyUnauthorized: false,
    });
    return data.user;
  },

  logout: async (): Promise<void> => {
    await requestJson<{ ok: boolean }>("/api/auth/logout", {
      method: "POST",
      notifyUnauthorized: false,
    });
  },

  updateMyProfile: async (
    input: UpdateMyProfileInput,
    signal?: AbortSignal,
  ): Promise<SessionUser> => {
    const data = await requestJson<{ user: SessionUser }>("/api/auth/me", {
      method: "PATCH",
      body: input,
      signal,
    });
    return data.user;
  },

  changeMyPassword: async (
    input: ChangeMyPasswordInput,
    signal?: AbortSignal,
  ): Promise<SessionUser> => {
    const data = await requestJson<{ user: SessionUser }>(
      "/api/auth/me/password",
      {
        method: "POST",
        body: input,
        signal,
      },
    );
    return data.user;
  },

  uploadMyAvatar: async (
    blob: Blob,
    filename = "avatar.webp",
    signal?: AbortSignal,
  ): Promise<SessionUser> => {
    const formData = new FormData();
    formData.append("file", blob, filename);
    const data = await requestJson<{ user: SessionUser }>(
      "/api/auth/me/avatar",
      {
        method: "PUT",
        formData,
        signal,
        default413Code: "AVATAR_TOO_LARGE",
      },
    );
    return data.user;
  },

  deleteMyAvatar: async (signal?: AbortSignal): Promise<SessionUser> => {
    const data = await requestJson<{ user: SessionUser }>(
      "/api/auth/me/avatar",
      {
        method: "DELETE",
        signal,
      },
    );
    return data.user;
  },

  listPrinters: async (signal?: AbortSignal): Promise<PrinterWithStatus[]> => {
    const data = await requestJson<{ printers: PrinterWithStatus[] }>(
      "/api/printers",
      { signal },
    );
    return data.printers;
  },

  getPrinter: async (
    id: string,
    signal?: AbortSignal,
  ): Promise<PrinterWithStatus> => {
    const data = await requestJson<{ printer: PrinterWithStatus }>(
      `/api/printers/${encodeURIComponent(id)}`,
      { signal },
    );
    return data.printer;
  },

  createPrinter: async (input: CreatePrinterInput): Promise<PrinterProfile> => {
    const data = await requestJson<{ printer: PrinterProfile }>("/api/printers", {
      method: "POST",
      body: input,
    });
    return data.printer;
  },

  updatePrinter: async (
    id: string,
    patch: UpdatePrinterInput,
  ): Promise<PrinterProfile> => {
    const data = await requestJson<{ printer: PrinterProfile }>(
      `/api/printers/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: patch,
      },
    );
    return data.printer;
  },

  deletePrinter: async (id: string): Promise<void> => {
    await requestJson<void>(`/api/printers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  confirmBedClear: async (
    id: string,
    input: ConfirmBedInput,
  ): Promise<PrinterProfile> => {
    const data = await requestJson<{ printer: PrinterProfile }>(
      `/api/printers/${encodeURIComponent(id)}/bed/confirm`,
      {
        method: "POST",
        body: input,
      },
    );
    return data.printer;
  },

  pausePrinter: async (id: string): Promise<void> => {
    await requestJson<{ ok: boolean }>(
      `/api/printers/${encodeURIComponent(id)}/pause`,
      { method: "POST" },
    );
  },

  resumePrinter: async (id: string): Promise<void> => {
    await requestJson<{ ok: boolean }>(
      `/api/printers/${encodeURIComponent(id)}/resume`,
      { method: "POST" },
    );
  },

  cancelPrinter: async (id: string): Promise<void> => {
    await requestJson<{ ok: boolean }>(
      `/api/printers/${encodeURIComponent(id)}/cancel`,
      { method: "POST" },
    );
  },

  resetPrinterError: async (id: string): Promise<PrinterWithStatus> => {
    const data = await requestJson<{ printer: PrinterWithStatus }>(
      `/api/printers/${encodeURIComponent(id)}/reset`,
      { method: "POST" },
    );
    return data.printer;
  },

  getPrinterAudit: async (
    id: string,
    limit = 40,
    signal?: AbortSignal,
  ): Promise<AuditEntry[]> => {
    const data = await requestJson<{ entries: AuditEntry[] }>(
      `/api/printers/${encodeURIComponent(id)}/audit?limit=${limit}`,
      { signal },
    );
    return data.entries;
  },

  listJobs: async (
    params?: {
      printerId?: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<PrintJob[]> => {
    const qs = new URLSearchParams();
    if (params?.printerId) qs.set("printerId", params.printerId);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    const data = await requestJson<{ jobs: PrintJob[] }>(`/api/jobs${suffix}`, {
      signal,
    });
    return data.jobs;
  },

  validateGcode: async (
    printerId: string,
    file: File,
    signal?: AbortSignal,
  ): Promise<ValidateUploadResponse> => {
    const formData = new FormData();
    formData.append("file", file, file.name);
    return requestJson<ValidateUploadResponse>(
      `/api/printers/${encodeURIComponent(printerId)}/validate`,
      {
        method: "POST",
        formData,
        signal,
      },
    );
  },

  startPrint: async (
    printerId: string,
    file: File,
    options: {
      confirmWarnings?: boolean;
      allowDuplicate?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<StartPrintResponse> => {
    const formData = new FormData();
    if (options.confirmWarnings) formData.append("confirmWarnings", "true");
    if (options.allowDuplicate) formData.append("allowDuplicate", "true");
    formData.append("file", file, file.name);
    const qs = new URLSearchParams();
    if (options.confirmWarnings) qs.set("confirmWarnings", "true");
    if (options.allowDuplicate) qs.set("allowDuplicate", "true");
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    return requestJson<StartPrintResponse>(
      `/api/printers/${encodeURIComponent(printerId)}/print${suffix}`,
      {
        method: "POST",
        formData,
        signal: options.signal,
      },
    );
  },

  listUsers: async (signal?: AbortSignal): Promise<SessionUser[]> => {
    const data = await requestJson<{ users: SessionUser[] }>("/api/users", {
      signal,
    });
    return data.users;
  },

  createUser: async (input: CreateUserInput): Promise<SessionUser> => {
    const data = await requestJson<{ user: SessionUser }>("/api/users", {
      method: "POST",
      body: input,
    });
    return data.user;
  },

  updateUser: async (
    id: string,
    input: UpdateUserInput,
  ): Promise<SessionUser> => {
    const data = await requestJson<{ user: SessionUser }>(
      `/api/users/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: input,
      },
    );
    return data.user;
  },

  deleteUser: async (id: string): Promise<void> => {
    await requestJson<void>(`/api/users/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  cameraSnapshotUrl: (printerId: string, cacheBust: number): string =>
    `/api/printers/${encodeURIComponent(printerId)}/camera/snapshot?t=${cacheBust}`,

  jobThumbnailUrl: (jobId: string): string =>
    `/api/jobs/${encodeURIComponent(jobId)}/thumbnail`,

  userAvatarUrl: (userId: string, updatedAt: string): string =>
    `/api/users/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(updatedAt)}`,
};
