import type {
  BrandId,
  ErrorCode,
  GcodeValidationResult,
  PrintJob,
  PrinterProfile,
  PrinterStatus,
} from "@lapin/shared";
import { formatErrorCodeMessage } from "../strings/pt-br.js";

export interface PrinterWithStatus {
  profile: PrinterProfile;
  status: PrinterStatus;
  hasCamera?: boolean;
}

export interface AuditEntry {
  id: string;
  userId: string | null;
  printerId: string | null;
  action: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface HealthResponse {
  status: "ok";
  brand?: BrandId;
  version: string;
  timestamp: string;
}

export interface ValidateUploadResponse {
  filename: string;
  sha256: string;
  validation: GcodeValidationResult;
}

export interface StartPrintResponse {
  job: PrintJob;
  validation: GcodeValidationResult;
}

export type WsConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";

export class HubApiError extends Error {
  public readonly code: ErrorCode | "NETWORK_ERROR";
  public readonly statusCode: number;
  public readonly details: Record<string, unknown> | undefined;
  public readonly userMessage: string;

  constructor(
    code: ErrorCode | "NETWORK_ERROR",
    statusCode: number,
    details?: Record<string, unknown>,
  ) {
    const params = extractStringNumberParams(details);
    const userMessage = formatErrorCodeMessage(code, params);
    super(userMessage);
    this.name = "HubApiError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
    this.userMessage = userMessage;
  }
}

function extractStringNumberParams(
  details: Record<string, unknown> | undefined,
): Record<string, string | number> | undefined {
  if (!details) return undefined;
  const out: Record<string, string | number> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(details)) {
    if (typeof v === "string" || typeof v === "number") {
      out[k] = v;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}
