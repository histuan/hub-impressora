import {
  ApiErrorBodySchema,
  type ChangeMyPasswordInput,
  type ConfirmBedInput,
  type CreatePrinterInput,
  type CreateUserInput,
  type ErrorCode,
  type EventCursor,
  type LoginInput,
  type PrintJob,
  type PrinterProfile,
  type SessionUser,
  type UpdateMyProfileInput,
  type UpdatePrinterInput,
  type UpdateUserInput,
} from "@lapin/shared";
import { parseEventCursorHeaders } from "../core/ws-sync.js";
import {
  HubApiError,
  type AuditEntry,
  type HealthResponse,
  type PrinterWithStatus,
  type StartPrintResponse,
  type ValidateUploadResponse,
} from "./types.js";

let unauthorizedHandler: (() => void) | null = null;
let sessionEpoch = 0;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function getSessionEpoch(): number {
  return sessionEpoch;
}

export function advanceSessionEpoch(): number {
  sessionEpoch += 1;
  return sessionEpoch;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  formData?: FormData;
  signal?: AbortSignal | undefined;
  notifyUnauthorized?: boolean;
  default413Code?: ErrorCode;
}

async function requestJsonWithCursor<T>(
  url: string,
  options: RequestOptions = {},
): Promise<{ data: T; cursor: EventCursor | null }> {
  const requestEpoch = sessionEpoch;
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {};
  let body: FormData | string | undefined;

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

  const cursor = parseEventCursorHeaders(
    response.headers.get("x-lapin-boot-id"),
    response.headers.get("x-lapin-event-seq"),
  );

  if (response.status === 204) {
    return { data: undefined as T, cursor };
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
    if (
      response.status === 401 &&
      options.notifyUnauthorized !== false &&
      requestEpoch === sessionEpoch
    ) {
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

  return { data: parsedJson as T, cursor };
}

async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const { data } = await requestJsonWithCursor<T>(url, options);
  return data;
}

export const hubApi = {
  getHealth: (signal?: AbortSignal): Promise<HealthResponse> =>
    requestJson<HealthResponse>("/api/health", {
      notifyUnauthorized: false,
      signal,
    }),

  getMe: async (
    signal?: AbortSignal,
    options?: { preserveCookieOn401?: boolean },
  ): Promise<SessionUser | null> => {
    try {
      const url = options?.preserveCookieOn401
        ? "/api/auth/me?probe=1"
        : "/api/auth/me";
      const data = await requestJson<{ user: SessionUser }>(url, {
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
    advanceSessionEpoch();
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
    advanceSessionEpoch();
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

  listPrintersWithCursor: async (
    signal?: AbortSignal,
  ): Promise<{ printers: PrinterWithStatus[]; cursor: EventCursor | null }> => {
    const { data, cursor } = await requestJsonWithCursor<{
      printers: PrinterWithStatus[];
    }>("/api/printers", { signal });
    return { printers: data.printers, cursor };
  },

  listPrinters: async (signal?: AbortSignal): Promise<PrinterWithStatus[]> => {
    const { printers } = await hubApi.listPrintersWithCursor(signal);
    return printers;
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

  listJobsWithCursor: async (
    params?: {
      printerId?: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ jobs: PrintJob[]; cursor: EventCursor | null }> => {
    const qs = new URLSearchParams();
    if (params?.printerId) qs.set("printerId", params.printerId);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    const { data, cursor } = await requestJsonWithCursor<{ jobs: PrintJob[] }>(
      `/api/jobs${suffix}`,
      { signal },
    );
    return { jobs: data.jobs, cursor };
  },

  listJobs: async (
    params?: {
      printerId?: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ): Promise<PrintJob[]> => {
    const { jobs } = await hubApi.listJobsWithCursor(params, signal);
    return jobs;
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
