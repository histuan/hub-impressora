import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "@lapin/shared";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const DEFAULT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

/**
 * Blocks cross-origin AND same-site-different-port CSRF / CSWSH requests using
 * W3C Fetch Metadata (`Sec-Fetch-Site`, `Sec-Fetch-Mode`) and strict `Origin` vs `Host` matching.
 *
 * Non-browser API clients (curl, server-to-server, Node tests) that omit browser Fetch headers
 * continue working while every browser request from another origin (including sibling ports on
 * the Raspberry Pi or sibling `*.tailXXXX.ts.net` nodes) is rejected with 403.
 */
export function assertSameOriginRequest(
  request: FastifyRequest,
  options?: { isWebSocket?: boolean },
): void {
  const secFetchSite = readSingleHeader(request.headers["sec-fetch-site"]);
  if (
    secFetchSite !== undefined &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  ) {
    throw new AppError("FORBIDDEN", 403, {
      reason: "Cross-origin or same-site request rejected",
    });
  }

  if (!options?.isWebSocket) {
    const secFetchMode = readSingleHeader(request.headers["sec-fetch-mode"]);
    if (secFetchMode === "navigate") {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Form navigation request to API rejected",
      });
    }
  }

  const originHeader = readSingleHeader(request.headers["origin"]);
  if (originHeader !== undefined) {
    let originUrl: URL;
    try {
      originUrl = new URL(originHeader);
    } catch {
      throw new AppError("FORBIDDEN", 403, { reason: "Invalid Origin header" });
    }

    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
      throw new AppError("FORBIDDEN", 403, { reason: "Unsupported Origin scheme" });
    }

    const expectedProto: "http:" | "https:" | null =
      request.protocol === "http" || request.protocol === "https"
        ? `${request.protocol}:`
        : null;
    if (expectedProto && originUrl.protocol !== expectedProto) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Origin protocol does not match target protocol",
      });
    }

    const targetProto: "http:" | "https:" =
      expectedProto ?? (originUrl.protocol as "http:" | "https:");
    const rawHost =
      request.host ||
      (typeof request.headers.host === "string" ? request.headers.host : "");
    const expectedHost = normalizeExpectedHost(rawHost, targetProto);
    if (!expectedHost) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Invalid target host",
      });
    }
    if (originUrl.host.toLowerCase() !== expectedHost) {
      throw new AppError("FORBIDDEN", 403, {
        reason: "Origin does not match target host",
      });
    }
  }
}

export function shouldCheckCsrf(request: FastifyRequest): boolean {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) {
    return false;
  }
  const pathname = request.url.split("?")[0] ?? "/";
  return pathname === "/api" || pathname.startsWith("/api/");
}

export function applySecurityHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  if (!reply.hasHeader("x-content-type-options")) {
    reply.header("x-content-type-options", "nosniff");
  }
  if (!reply.hasHeader("x-frame-options")) {
    reply.header("x-frame-options", "DENY");
  }
  if (!reply.hasHeader("referrer-policy")) {
    reply.header("referrer-policy", "no-referrer");
  }
  if (!reply.hasHeader("cross-origin-resource-policy")) {
    reply.header("cross-origin-resource-policy", "same-origin");
  }
  if (!reply.hasHeader("permissions-policy")) {
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
  }
  if (!reply.hasHeader("content-security-policy")) {
    reply.header("content-security-policy", DEFAULT_CSP);
  }

  const pathname = request.url.split("?")[0] ?? "/";
  const isPrivateApi =
    (pathname === "/api" || pathname.startsWith("/api/")) &&
    pathname !== "/api/health";
  if (isPrivateApi && !reply.hasHeader("cache-control")) {
    reply.header("cache-control", "no-store");
  }
}

function normalizeExpectedHost(
  rawHost: string,
  protocol: "http:" | "https:",
): string | null {
  const trimmed = rawHost.trim();
  if (
    !trimmed ||
    trimmed.endsWith(":") ||
    /[\u0000-\u0020\u007f/@?#\\,]/.test(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(`${protocol}//${trimmed}`);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== protocol ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !parsed.host
  ) {
    return null;
  }

  return parsed.host.toLowerCase();
}

function readSingleHeader(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) {
    return value[0]?.trim().toLowerCase();
  }
  return typeof value === "string" ? value.trim().toLowerCase() : undefined;
}
