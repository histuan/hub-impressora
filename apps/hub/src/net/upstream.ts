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
 * Blocks cloud metadata, link-local, unspecified, NAT64, 6to4, Teredo, discard-only,
 * deprecated IPv4-compatible (`::/96`), and multicast targets — after stripping `%zone`
 * IDs and canonicalizing valid IPv6 addresses via `new URL` — while allowing legitimate
 * LAN printers/cameras and (when enabled) local Pi loopback (`127.0.0.1` / `::1`).
 */
export function isBlockedUpstreamIp(
  rawIp: string,
  options?: { allowLoopback?: boolean },
): boolean {
  const allowLoopback = options?.allowLoopback ?? true;
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!ip) return true;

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

  // IPv6 checks (strip %zone, canonicalize via WHATWG URL, fail closed on invalid IP strings)
  const canonical = canonicalizeIpv6(ip);
  if (!canonical) {
    return true;
  }
  const hextets = parseIpv6Hextets(canonical);
  if (!hextets) {
    return true;
  }
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // IPv4-mapped IPv6 `::ffff:0:0/96` -> validate embedded IPv4 target
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const ipv4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isBlockedUpstreamIp(ipv4, options);
  }

  // IPv4-translated IPv6 `::ffff:0:0:0/96` (RFC 2765)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return true;
  }

  // `::/96` (unspecified `::`, loopback `::1`, and deprecated IPv4-compatible `::a.b.c.d`)
  // Keep `::1` allowed ONLY when `allowLoopback === true`.
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    if (h6 === 0 && h7 === 1) {
      return !allowLoopback;
    }
    return true;
  }

  // NAT64 `64:ff9b::/96` and Local-Use NAT64 `64:ff9b:1::/48`
  if (h0 === 0x0064 && h1 === 0xff9b) {
    return true;
  }

  // 6to4 `2002::/16` (can embed arbitrary IPv4 targets)
  if (h0 === 0x2002) {
    return true;
  }

  // Teredo `2001::/32` (`2001:0000::/32`)
  if (h0 === 0x2001 && h1 === 0x0000) {
    return true;
  }

  // Discard-Only `100::/64` (RFC 6666)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // AWS IPv6 IMDS endpoint `fd00:ec2::254`
  if (
    h0 === 0xfd00 &&
    h1 === 0x0ec2 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 0x0254
  ) {
    return true;
  }

  // Link-local `fe80::/10` and multicast `ff00::/8`
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xff00) === 0xff00) return true;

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
  if (net.isIPv4(host)) return host.startsWith("127.");

  const canonical = canonicalizeIpv6(host);
  if (!canonical) return false;
  if (canonical === "::1") return true;

  const hextets = parseIpv6Hextets(canonical);
  if (!hextets) return false;
  const [h0, h1, h2, h3, h4, h5, h6] = hextets as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return ((h6 >> 8) & 0xff) === 127;
  }
  return false;
}

function canonicalizeIpv6(rawIp: string): string | null {
  const stripped = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zoneIdx = stripped.indexOf("%");
  const withoutZone = zoneIdx === -1 ? stripped : stripped.slice(0, zoneIdx);
  if (!withoutZone || !net.isIPv6(withoutZone)) {
    return null;
  }
  try {
    const parsed = new URL(`http://[${withoutZone}]/`);
    const host = parsed.hostname;
    if (!host.startsWith("[") || !host.endsWith("]")) {
      return null;
    }
    return host.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }
}

function parseIpv6Hextets(canonical: string): number[] | null {
  const halves = canonical.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 0) {
    return null;
  }
  const groups = [
    ...left,
    ...(halves.length === 2 ? new Array<string>(missing).fill("0") : []),
    ...right,
  ];
  if (groups.length !== 8) return null;
  const hextets: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    hextets.push(Number.parseInt(group, 16));
  }
  return hextets;
}

const DEFAULT_DNS_LOOKUP_TIMEOUT_MS = 5_000;

export type UpstreamDnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface ValidateUpstreamUrlOptions {
  allowLoopback?: boolean | undefined;
  label?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  lookup?: UpstreamDnsLookup | undefined;
  singleflightCache?:
    | Map<string, Promise<Array<{ address: string; family: number }>>>
    | undefined;
}

const inFlightLookups = new Map<
  string,
  Promise<Array<{ address: string; family: number }>>
>();

function startDnsLookup(
  hostname: string,
  lookupFn: UpstreamDnsLookup,
  cache: Map<string, Promise<Array<{ address: string; family: number }>>> | null,
): Promise<Array<{ address: string; family: number }>> {
  if (cache) {
    const existing = cache.get(hostname);
    if (existing) {
      return existing;
    }
  }

  let lookupPromise: Promise<Array<{ address: string; family: number }>>;
  try {
    lookupPromise = Promise.resolve(lookupFn(hostname, { all: true }));
  } catch (err) {
    lookupPromise = Promise.reject(err);
  }
  // Prevent unhandledRejection when all callers time out or abort before lookup fails.
  lookupPromise.catch(() => {});

  if (cache) {
    cache.set(hostname, lookupPromise);
    lookupPromise
      .finally(() => {
        if (cache.get(hostname) === lookupPromise) {
          cache.delete(hostname);
        }
      })
      .catch(() => {});
  }

  return lookupPromise;
}

/**
 * Validates an upstream HTTP(S) URL against SSRF blocklists and resolves DNS once
 * so the caller can pin the validated IP on the outbound socket (prevents DNS rebinding).
 */
export async function validateUpstreamUrlWithDnsPinning(
  rawUrl: string,
  options?: ValidateUpstreamUrlOptions,
): Promise<ValidatedUpstreamTarget> {
  const label = options?.label ?? "Upstream";
  const allowLoopback = options?.allowLoopback ?? true;
  const rawTimeoutMs = options?.timeoutMs ?? DEFAULT_DNS_LOOKUP_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 0
      ? rawTimeoutMs
      : DEFAULT_DNS_LOOKUP_TIMEOUT_MS;
  const signal = options?.signal;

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

  if (signal?.aborted) {
    throw new AppError("ADAPTER_ERROR", 502, {
      reason: `${label} host resolution aborted`,
    });
  }

  const lookupPromise = startDnsLookup(
    hostname,
    options?.lookup ?? lookup,
    options?.lookup ? (options.singleflightCache ?? null) : inFlightLookups,
  );

  let addresses: Array<{ address: string; family: number }>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    addresses = await new Promise<Array<{ address: string; family: number }>>(
      (resolve, reject) => {
        let settled = false;
        const finish = (
          err: unknown,
          resolved?: Array<{ address: string; family: number }>,
        ) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve(resolved!);
        };

        timer = setTimeout(() => {
          finish(
            new AppError("ADAPTER_ERROR", 502, {
              reason: `${label} host resolution timed out`,
            }),
          );
        }, timeoutMs);
        timer.unref();

        if (signal) {
          onAbort = () => {
            finish(
              new AppError("ADAPTER_ERROR", 502, {
                reason: `${label} host resolution aborted`,
              }),
            );
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }

        lookupPromise.then(
          (resolved) => finish(null, resolved),
          () => {
            finish(
              new AppError("ADAPTER_ERROR", 502, {
                reason: `Unable to resolve ${label.toLowerCase()} host`,
              }),
            );
          },
        );
      },
    );
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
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
    callback?: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ) => {
    const resolvedCallback =
      typeof options === "function"
        ? (options as NonNullable<typeof callback>)
        : callback!;
    const lookupOptions = typeof options === "function" ? undefined : options;
    const allRequested =
      typeof lookupOptions === "object" &&
      lookupOptions !== null &&
      (lookupOptions as { all?: boolean }).all === true;
    const requestedFamily =
      typeof lookupOptions === "number"
        ? lookupOptions
        : typeof lookupOptions === "object" && lookupOptions !== null
          ? (lookupOptions as { family?: number }).family
          : undefined;
    const allEntries =
      target.resolvedAddresses.length > 0
        ? target.resolvedAddresses
        : [{ address: target.resolvedAddress, family: target.family }];
    const filtered =
      requestedFamily === 4 || requestedFamily === 6
        ? allEntries.filter((entry) => entry.family === requestedFamily)
        : allEntries;

    // Defer via setImmediate to preserve Node's async dns.lookup contract:
    // tls.connect (including setServername on HTTPS hostnames) and ClientRequest.onSocket
    // (onSocketNT attaching socketErrorListener) must complete before internalConnect runs.
    if (filtered.length === 0) {
      const err = new Error(
        `Pinned upstream host has no matching IPv${requestedFamily} address`,
      ) as NodeJS.ErrnoException;
      err.code = "ENOTFOUND";
      setImmediate(resolvedCallback, err, "", 0);
      return;
    }

    if (allRequested) {
      const entries = filtered.map((entry) => ({
        address: entry.address,
        family: entry.family,
      }));
      setImmediate(resolvedCallback, null, entries);
    } else {
      const first = filtered[0]!;
      setImmediate(resolvedCallback, null, first.address, first.family);
    }
  }) as unknown as NonNullable<http.RequestOptions["lookup"]>;
}
