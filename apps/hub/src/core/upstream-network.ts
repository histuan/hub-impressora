import { lookup } from "node:dns/promises";
import type http from "node:http";
import net from "node:net";
import { AppError } from "@lapin/shared";

const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

export interface ResolvedUpstreamAddress {
  address: string;
  family: 4 | 6;
}

export interface ValidatedUpstreamTarget {
  url: URL;
  resolvedAddress: string;
  family: 4 | 6;
  resolvedAddresses: ResolvedUpstreamAddress[];
}

/**
 * Blocks cloud metadata, link-local, unspecified, NAT64, and multicast targets —
 * including IPv4-mapped IPv6 forms in dotted (`::ffff:169.254.169.254`), URL-normalized
 * hex (`::ffff:a9fe:a9fe`), and expanded (`0:0:0:0:0:ffff:...`) notation — while allowing
 * legitimate LAN printers/cameras and (when enabled) local Pi loopback (`127.0.0.1` / `::1`).
 */
export function isBlockedUpstreamIp(
  rawIp: string,
  options?: { allowLoopback?: boolean },
): boolean {
  const allowLoopback = options?.allowLoopback ?? true;
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");

  // IPv4-mapped IPv6 in compressed (`::ffff:...`) or expanded (`0:0:0:0:0:ffff:...`) notation
  const mappedMatch = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(.+)$/i.exec(ip);
  if (mappedMatch) {
    const rest = mappedMatch[1]!;
    if (net.isIPv4(rest)) {
      return isBlockedUpstreamIp(rest, options);
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedUpstreamIp(ipv4, options);
    }
    return true;
  }

  // NAT64 well-known prefix 64:ff9b::/96 (can embed blocked IPv4 targets)
  if (/^0*64:ff9b:/i.test(ip)) {
    return true;
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    const [a, b, c, d] = parts;
    if (
      a === undefined ||
      b === undefined ||
      c === undefined ||
      d === undefined
    ) {
      return true;
    }
    if (!allowLoopback && a === 127) return true;
    // 0.0.0.0/8 (unspecified)
    if (a === 0) return true;
    // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS 169.254.169.254)
    if (a === 169 && b === 254) return true;
    // Alibaba metadata IP 100.100.100.200
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    // Multicast / reserved >= 224.0.0.0
    if (a >= 224) return true;
    return false;
  }

  // IPv6 checks
  if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return true;
  if (!allowLoopback && (ip === "::1" || ip === "0:0:0:0:0:0:0:1")) return true;
  // AWS IPv6 IMDS endpoint fd00:ec2::254
  if (/^fd00:ec2:(?:0*:)*0*254$/i.test(ip) || ip === "fd00:ec2::254") {
    return true;
  }
  // Link-local fe80::/10 and multicast ff00::/8
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  if (/^ff[0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}

export function isLoopbackHostnameOrIp(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (net.isIPv4(host)) return host.startsWith("127.");
  const mappedMatch = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(.+)$/i.exec(host);
  if (mappedMatch) {
    const rest = mappedMatch[1]!;
    if (net.isIPv4(rest)) return rest.startsWith("127.");
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      return ((hi >> 8) & 0xff) === 127;
    }
  }
  return false;
}

/**
 * Validates an upstream HTTP(S) URL against SSRF blocklists and resolves DNS once
 * so the caller can pin the validated IP on the outbound socket (prevents DNS rebinding).
 */
export async function validateUpstreamUrlWithDnsPinning(
  rawUrl: string,
  options?: { allowLoopback?: boolean; label?: string },
): Promise<ValidatedUpstreamTarget> {
  const label = options?.label ?? "Upstream";
  const allowLoopback = options?.allowLoopback ?? true;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: `Invalid ${label.toLowerCase()} URL`,
    });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: `${label} URL must use http:// or https://`,
    });
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new AppError("VALIDATION_ERROR", 400, {
      reason: `${label} URL must not include embedded credentials`,
    });
  }

  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    (!allowLoopback && isLoopbackHostnameOrIp(hostname))
  ) {
    throw new AppError("FORBIDDEN", 403, {
      reason: `${label} upstream host is blocked`,
    });
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 || ipVersion === 6) {
    if (isBlockedUpstreamIp(hostname, { allowLoopback })) {
      throw new AppError("FORBIDDEN", 403, {
        reason: `${label} upstream IP range is blocked`,
      });
    }
    return {
      url: parsed,
      resolvedAddress: hostname,
      family: ipVersion,
      resolvedAddresses: [{ address: hostname, family: ipVersion }],
    };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: `Unable to resolve ${label.toLowerCase()} host`,
    });
  }
  if (addresses.length === 0) {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: `Unable to resolve ${label.toLowerCase()} host`,
    });
  }
  const normalizedAddresses: ResolvedUpstreamAddress[] = [];
  for (const entry of addresses) {
    if (isBlockedUpstreamIp(entry.address, { allowLoopback })) {
      throw new AppError("FORBIDDEN", 403, {
        reason: `${label} upstream resolved to a blocked IP range`,
      });
    }
    normalizedAddresses.push({
      address: entry.address,
      family: entry.family === 6 ? 6 : 4,
    });
  }

  const first = normalizedAddresses[0]!;
  return {
    url: parsed,
    resolvedAddress: first.address,
    family: first.family,
    resolvedAddresses: normalizedAddresses,
  };
}

export function createPinnedLookup(
  target: ValidatedUpstreamTarget,
): NonNullable<http.RequestOptions["lookup"]> {
  return ((
    _hostname: string,
    options: unknown,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ) => {
    const allRequested =
      typeof options === "object" &&
      options !== null &&
      (options as { all?: boolean }).all === true;
    const requestedFamily =
      typeof options === "number"
        ? options
        : typeof options === "object" && options !== null
          ? (options as { family?: number }).family
          : undefined;
    const allEntries =
      target.resolvedAddresses.length > 0
        ? target.resolvedAddresses
        : [{ address: target.resolvedAddress, family: target.family }];
    const filtered =
      requestedFamily === 4 || requestedFamily === 6
        ? allEntries.filter((entry) => entry.family === requestedFamily)
        : allEntries;

    if (filtered.length === 0) {
      const err = new Error(
        `Pinned upstream host has no matching IPv${requestedFamily} address`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      callback(err, "", 0);
      return;
    }

    if (allRequested) {
      callback(
        null,
        filtered.map((entry) => ({
          address: entry.address,
          family: entry.family,
        })),
      );
    } else {
      const first = filtered[0]!;
      callback(null, first.address, first.family);
    }
  }) as unknown as NonNullable<http.RequestOptions["lookup"]>;
}
