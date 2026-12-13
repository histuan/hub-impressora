import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { statfs } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { FastifyRequest } from "fastify";
import { AppError } from "@lapin/shared";
import { createHubApp } from "../../dist/app.js";
import { assertSameOriginRequest } from "../../dist/auth/security-guards.js";
import { loadHubConfig } from "../../dist/config.js";
import {
  isBlockedUpstreamIp,
  isLoopbackHostnameOrIp,
  validateUpstreamUrlWithDnsPinning,
} from "../../dist/core/upstream-network.js";
import { validateCameraUpstreamUrl } from "../../dist/services/camera-proxy.service.js";
import { GcodeStore } from "../../dist/storage/gcode-store.js";

const FIXTURES_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "packages",
  "gcode",
  "test",
  "fixtures",
);

const MIN_LOCAL_HEADROOM_BYTES = 256 * 1024 * 1024;

function extractSessionCookie(
  setCookieHeader: string | string[] | undefined,
): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(raw, "Expected Set-Cookie header");
  const cookiePair = raw.split(";")[0];
  assert.ok(cookiePair && cookiePair.startsWith("lapin_session="));
  return cookiePair;
}

function buildMultipartGcode(
  filename: string,
  content: Buffer | string,
): { body: Buffer; contentType: string } {
  const boundary = "----LapinLote4Boundary7788";
  const fileBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    "utf8",
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([header, fileBuf, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function makeFakeRequest(input: {
  protocol: string;
  host?: string;
  headers: Record<string, string | string[] | undefined>;
}): FastifyRequest {
  return {
    protocol: input.protocol,
    host: input.host ?? "",
    headers: input.headers,
  } as unknown as FastifyRequest;
}

describe("Lote 4 adversarial hardening (camera proxy, CSRF host ports, IPv6 SSRF, prod seed, disk accounting & orphan thumbnails)", () => {
  it("acquires camera stream slot BEFORE getCameraSource() and dns.lookup(), and enforces per-user snapshot rateLimit", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-lote4-cam-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_MAX_CAMERA_STREAMS: "2",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-l4-1",
      }),
    );

    try {
      // 1a. Burst of 6 concurrent getSnapshot() calls with maxCameraStreamsPerPrinter=2
      // MUST acquire slot BEFORE calling adapter.getCameraSource().
      ctx.registry.getOrCreate(ctx.services.printers.requirePrinter("mock-k1-max"));
      const mockAdapter = ctx.registry.getMockAdapter("mock-k1-max");
      assert.ok(mockAdapter);
      const origGetCameraSource = mockAdapter.getCameraSource.bind(mockAdapter);
      let getCameraSourceCalls = 0;
      let releaseGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      mockAdapter.getCameraSource = async () => {
        getCameraSourceCalls += 1;
        await gatePromise;
        return null;
      };

      const burstPromises = Array.from({ length: 6 }, () =>
        ctx.services.cameras.getSnapshot("mock-k1-max"),
      );
      const burstSettledPromise = Promise.allSettled(burstPromises);

      try {
        // Yield so all synchronous pre-await work runs across the 6 calls
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(
          getCameraSourceCalls,
          2,
          `Expected at most 2 concurrent getCameraSource() calls under burst, got ${getCameraSourceCalls}`,
        );
      } finally {
        releaseGate();
      }
      const burstResults = await burstSettledPromise;
      const rateLimited = burstResults.filter(
        (r) =>
          r.status === "rejected" &&
          r.reason instanceof AppError &&
          r.reason.statusCode === 429 &&
          r.reason.code === "RATE_LIMITED",
      );
      const notConfigured = burstResults.filter(
        (r) =>
          r.status === "rejected" &&
          r.reason instanceof AppError &&
          r.reason.statusCode === 404 &&
          r.reason.code === "CAMERA_NOT_CONFIGURED",
      );
      assert.equal(rateLimited.length, 4);
      assert.equal(notConfigured.length, 2);

      // Slots must be released in finally even after 404 errors
      mockAdapter.getCameraSource = origGetCameraSource;
      await assert.rejects(
        () => ctx.services.cameras.getSnapshot("mock-k1-max"),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 404 &&
          err.code === "CAMERA_NOT_CONFIGURED",
      );

      // 1b. When slots are full, getSnapshot() MUST fail immediately with 429 RATE_LIMITED
      // BEFORE calling validateCameraUpstreamUrl() / dns.lookup() (which would return 502 ADAPTER_ERROR).
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-l4-1" },
      });
      assert.equal(login.statusCode, 200);
      const adminCookie = extractSessionCookie(login.headers["set-cookie"]);

      const createdDnsPrinter = await ctx.app.inject({
        method: "POST",
        url: "/api/printers",
        headers: { cookie: adminCookie },
        payload: {
          name: "DNS Burst Camera Printer",
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
          cameraUrl: "http://nonexistent-lapin-camera.invalid/snap",
        },
      });
      assert.equal(createdDnsPrinter.statusCode, 201);
      const dnsPrinterId = createdDnsPrinter.json().printer.id as string;

      const slot1 = ctx.services.cameras.acquireStreamSlot(dnsPrinterId);
      const slot2 = ctx.services.cameras.acquireStreamSlot(dnsPrinterId);
      try {
        const dnsBurst = await Promise.allSettled(
          Array.from({ length: 4 }, () =>
            ctx.services.cameras.getSnapshot(dnsPrinterId),
          ),
        );
        for (const item of dnsBurst) {
          assert.equal(item.status, "rejected");
          if (item.status === "rejected") {
            assert.ok(item.reason instanceof AppError);
            assert.equal(
              item.reason.statusCode,
              429,
              `Expected 429 RATE_LIMITED before dns.lookup, got ${item.reason.statusCode} ${item.reason.code}`,
            );
            assert.equal(item.reason.code, "RATE_LIMITED");
          }
        }
      } finally {
        slot1();
        slot2();
      }

      // 1c. Per-user route rateLimit on GET /api/printers/:id/camera/snapshot
      // Unauthenticated 401 flood from shared NAT IP must NOT consume authenticated user quota.
      const createMember = await ctx.app.inject({
        method: "POST",
        url: "/api/users",
        headers: { cookie: adminCookie },
        payload: {
          username: "cam_member",
          displayName: "Camera Member",
          password: "member-password-l4-1",
          role: "member",
        },
      });
      assert.equal(createMember.statusCode, 201);
      const memberLogin = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "cam_member", password: "member-password-l4-1" },
      });
      const memberCookie = extractSessionCookie(memberLogin.headers["set-cookie"]);

      for (let i = 0; i < 130; i += 1) {
        const unauth = await ctx.app.inject({
          method: "GET",
          url: "/api/printers/mock-k1-max/camera/snapshot",
          remoteAddress: "10.30.40.50",
        });
        assert.equal(unauth.statusCode, 401);
      }

      const firstAuth = await ctx.app.inject({
        method: "GET",
        url: "/api/printers/mock-k1-max/camera/snapshot",
        headers: { cookie: adminCookie },
        remoteAddress: "10.30.40.50",
      });
      assert.equal(firstAuth.statusCode, 404);

      let hitCameraRateLimit = false;
      for (let i = 0; i < 150; i += 1) {
        const res = await ctx.app.inject({
          method: "GET",
          url: "/api/printers/mock-k1-max/camera/snapshot",
          headers: { cookie: adminCookie },
          remoteAddress: "10.30.40.50",
        });
        if (res.statusCode === 429) {
          assert.equal(res.json().error.code, "RATE_LIMITED");
          hitCameraRateLimit = true;
          break;
        }
      }
      assert.equal(
        hitCameraRateLimit,
        true,
        "Expected per-user rateLimit (429 RATE_LIMITED) on camera snapshot route",
      );

      // Different user on the same NAT IP still has independent camera quota
      const memberRes = await ctx.app.inject({
        method: "GET",
        url: "/api/printers/mock-k1-max/camera/snapshot",
        headers: { cookie: memberCookie },
        remoteAddress: "10.30.40.50",
      });
      assert.equal(memberRes.statusCode, 404);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("normalizes default :443/:80 ports on Host/X-Forwarded-Host in CSRF guard while rejecting mismatched ports and invalid hosts", async () => {
    // Unit-level verification of assertSameOriginRequest
    assert.doesNotThrow(() =>
      assertSameOriginRequest(
        makeFakeRequest({
          protocol: "https",
          host: "relay-impressora.tail1234.ts.net:443",
          headers: {
            host: "relay-impressora.tail1234.ts.net:443",
            origin: "https://relay-impressora.tail1234.ts.net",
            "sec-fetch-site": "same-origin",
          },
        }),
      ),
    );

    assert.doesNotThrow(() =>
      assertSameOriginRequest(
        makeFakeRequest({
          protocol: "http",
          host: "lapin.local:80",
          headers: {
            host: "lapin.local:80",
            origin: "http://lapin.local",
            "sec-fetch-site": "same-origin",
          },
        }),
      ),
    );

    assert.doesNotThrow(() =>
      assertSameOriginRequest(
        makeFakeRequest({
          protocol: "https",
          host: "[::1]:443",
          headers: {
            host: "[::1]:443",
            origin: "https://[::1]",
          },
        }),
      ),
    );

    assert.doesNotThrow(() =>
      assertSameOriginRequest(
        makeFakeRequest({
          protocol: "http",
          host: "[::1]:80",
          headers: {
            host: "[::1]:80",
            origin: "http://[::1]",
          },
        }),
      ),
    );

    // Mismatched default ports (443 on HTTP, 80 on HTTPS) and non-default ports MUST still be 403
    for (const badCase of [
      {
        protocol: "http",
        host: "relay-impressora.tail1234.ts.net:443",
        origin: "http://relay-impressora.tail1234.ts.net",
      },
      {
        protocol: "https",
        host: "relay-impressora.tail1234.ts.net:80",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
      {
        protocol: "https",
        host: "relay-impressora.tail1234.ts.net:8443",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
      // Malformed / injected Host values MUST be rejected with 403
      {
        protocol: "https",
        host: "relay-impressora.tail1234.ts.net/injected",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
      {
        protocol: "https",
        host: "user@relay-impressora.tail1234.ts.net",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
      {
        protocol: "https",
        host: "relay-impressora.tail1234.ts.net:99999",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
      {
        protocol: "https",
        host: "relay-impressora.tail1234.ts.net, evil.example",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
      {
        protocol: "https",
        host: "relay-impressora.tail1234.ts.net:",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
      {
        protocol: "https",
        host: "",
        origin: "https://relay-impressora.tail1234.ts.net",
      },
    ]) {
      assert.throws(
        () =>
          assertSameOriginRequest(
            makeFakeRequest({
              protocol: badCase.protocol,
              host: badCase.host,
              headers: {
                host: badCase.host,
                origin: badCase.origin,
              },
            }),
          ),
        (err: unknown) => err instanceof AppError && err.statusCode === 403,
        `Expected 403 for protocol=${badCase.protocol} host=${badCase.host}`,
      );
    }

    // End-to-end Fastify trustProxy test with X-Forwarded-Host / X-Forwarded-Proto
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-lote4-csrf-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-l4-2",
      }),
    );

    try {
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-l4-2" },
      });
      assert.equal(login.statusCode, 200);
      const cookie = extractSessionCookie(login.headers["set-cookie"]);

      // Behind Tailscale Serve/Funnel (HTTPS proxy forwarding :443 in X-Forwarded-Host)
      const httpsProxy = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        remoteAddress: "127.0.0.1",
        headers: {
          cookie,
          "x-forwarded-proto": "https",
          "x-forwarded-host": "relay-impressora.tail1234.ts.net:443",
          origin: "https://relay-impressora.tail1234.ts.net",
          "sec-fetch-site": "same-origin",
        },
        payload: { mode: "local", confirmedTwice: true },
      });
      assert.equal(httpsProxy.statusCode, 200);

      // Behind HTTP proxy forwarding :80 in X-Forwarded-Host
      const httpProxy = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        remoteAddress: "127.0.0.1",
        headers: {
          cookie,
          "x-forwarded-proto": "http",
          "x-forwarded-host": "lapin.local:80",
          origin: "http://lapin.local",
          "sec-fetch-site": "same-origin",
        },
        payload: { mode: "local", confirmedTwice: true },
      });
      assert.equal(httpProxy.statusCode, 200);

      // Direct Host header with :80 on HTTP
      const directHost80 = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        headers: {
          cookie,
          host: "lapin.local:80",
          origin: "http://lapin.local",
          "sec-fetch-site": "same-origin",
        },
        payload: { mode: "local", confirmedTwice: true },
      });
      assert.equal(directHost80.statusCode, 200);

      // Invalid X-Forwarded-Host must return 403
      const badProxyHost = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        remoteAddress: "127.0.0.1",
        headers: {
          cookie,
          "x-forwarded-proto": "https",
          "x-forwarded-host": "relay-impressora.tail1234.ts.net:443/evil",
          origin: "https://relay-impressora.tail1234.ts.net",
          "sec-fetch-site": "same-origin",
        },
        payload: { mode: "local", confirmedTwice: true },
      });
      assert.equal(badProxyHost.statusCode, 403);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks IPv6 SSRF bypasses (2002::/16, 2001::/32, 100::/64, ::/96, %zone, non-canonical 0::ffff) without blocking valid LAN IPv6", async () => {
    const alwaysBlockedIps = [
      // 6to4 (2002::/16)
      "2002::1",
      "2002:a9fe:a9fe::1",
      "2002:7f00:0001::1",
      // Teredo (2001::/32)
      "2001::1",
      "2001:0::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
      // Discard-Only (100::/64)
      "100::1",
      "0100:0000:0000:0000::abcd",
      // IPv4-compatible / ::/96 (everything except ::1)
      "::169.254.169.254",
      "::a9fe:a9fe",
      "0:0:0:0:0:0:a9fe:a9fe",
      "::127.0.0.1",
      "::7f00:1",
      "::2",
      "::",
      "0::0",
      // Non-canonical IPv4-mapped IPv6 targeting blocked IPv4 ranges
      "0::ffff:169.254.169.254",
      "0:0::ffff:a9fe:a9fe",
      "0000::ffff:169.254.169.254%eth0",
      "0::ffff:0.0.0.0",
      "0::ffff:100.100.100.200",
      // Zone IDs on blocked ranges
      "fe80::1%eth0",
      "fd00:ec2::254%eth0",
      "fd00:0ec2:0::0254",
      "64:ff9b::169.254.169.254%eth0",
      // Malformed / non-IP strings must fail closed
      ":::1",
      "not-an-ip",
      "",
    ];

    for (const ip of alwaysBlockedIps) {
      assert.equal(
        isBlockedUpstreamIp(ip, { allowLoopback: true }),
        true,
        `Expected ${ip} to be blocked even with allowLoopback=true`,
      );
      assert.equal(
        isBlockedUpstreamIp(ip, { allowLoopback: false }),
        true,
        `Expected ${ip} to be blocked with allowLoopback=false`,
      );
    }

    // Loopback with %zone or non-canonical forms: allowed ONLY when allowLoopback=true
    const loopbackVariants = [
      "::1",
      "::1%lo",
      "0::1",
      "0:0::1%eth0",
      "0000:0000:0000:0000:0000:0000:0000:0001%lo",
      "0::ffff:127.0.0.1",
      "0::ffff:7f00:1%lo",
    ];
    for (const ip of loopbackVariants) {
      assert.equal(
        isBlockedUpstreamIp(ip, { allowLoopback: false }),
        true,
        `Expected loopback variant ${ip} to be blocked when allowLoopback=false`,
      );
      assert.equal(
        isBlockedUpstreamIp(ip, { allowLoopback: true }),
        false,
        `Expected loopback variant ${ip} to be allowed when allowLoopback=true`,
      );
      assert.equal(
        isLoopbackHostnameOrIp(ip),
        true,
        `Expected isLoopbackHostnameOrIp(${ip}) to be true`,
      );
    }

    // Legitimate non-blocked IPv6 addresses must NOT be falsely blocked
    for (const allowedIp of [
      "fd12:3456:789a::10",
      "2001:db8::1",
      "100:1::1",
      "0::ffff:192.168.1.50",
    ]) {
      assert.equal(
        isBlockedUpstreamIp(allowedIp, { allowLoopback: false }),
        false,
        `Expected legitimate IPv6 ${allowedIp} not to be blocked`,
      );
    }

    // Full URL validation must reject all IPv6 bypass URLs with 403
    for (const url of [
      "http://[2002:a9fe:a9fe::1]/snap",
      "http://[2001::1]/snap",
      "http://[100::1]/snap",
      "http://[::169.254.169.254]/latest/meta-data/",
      "http://[0::ffff:169.254.169.254]/latest/meta-data/",
    ]) {
      await assert.rejects(
        () => validateCameraUpstreamUrl(url),
        (err: unknown) => err instanceof AppError && err.statusCode === 403,
        `Expected 403 for ${url}`,
      );
    }

    await assert.rejects(
      () =>
        validateUpstreamUrlWithDnsPinning("http://[0::1]/printer/info", {
          allowLoopback: false,
          label: "Moonraker",
        }),
      (err: unknown) => err instanceof AppError && err.statusCode === 403,
    );
  });

  it("defaults seedMockPrinters to false when NODE_ENV=production unless explicitly enabled", async () => {
    assert.equal(loadHubConfig({ NODE_ENV: "production" }).seedMockPrinters, false);
    assert.equal(loadHubConfig({ NODE_ENV: " PRODUCTION " }).seedMockPrinters, false);
    assert.equal(
      loadHubConfig({
        NODE_ENV: "production",
        LAPIN_SEED_MOCK_PRINTERS: "true",
      }).seedMockPrinters,
      true,
    );
    assert.equal(loadHubConfig({ NODE_ENV: "development" }).seedMockPrinters, true);
    assert.equal(loadHubConfig({}).seedMockPrinters, true);

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-lote4-prod-"));
    const ctx = await createHubApp(
      loadHubConfig({
        NODE_ENV: "production",
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-l4-4",
      }),
    );
    try {
      const printers = await ctx.services.printers.listPrintersWithStatus("master_admin");
      assert.equal(
        printers.length,
        0,
        "Expected zero mock printers seeded when NODE_ENV=production",
      );
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("accounts for concurrent in-flight uploads in statfs disk headroom check (4 concurrent uploads at disk limit)", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-lote4-disk-"));
    const fsStats = await statfs(tempDir);
    const realFreeBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
    assert.ok(
      Number.isFinite(realFreeBytes) &&
        realFreeBytes > MIN_LOCAL_HEADROOM_BYTES + 10_000,
      `Need >256 MiB free on test volume to run statfs boundary test (got ${realFreeBytes})`,
    );

    // Pick maxUploadBytes so 2 concurrent uploads + 256 MiB headroom fit,
    // while 3 or 4 concurrent uploads exceed realFreeBytes.
    const simulatedMaxUploadBytes = Math.floor(
      (realFreeBytes - MIN_LOCAL_HEADROOM_BYTES) / 2.5,
    );

    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_MAX_UPLOAD_BYTES: String(simulatedMaxUploadBytes),
        LAPIN_SEED_MOCK_PRINTERS: "false",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-l4-5",
      }),
    );

    try {
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-l4-5" },
      });
      assert.equal(login.statusCode, 200);
      const actor = login.json().user;
      const cookie = extractSessionCookie(login.headers["set-cookie"]);

      // Create 4 mock printers and confirm all 4 beds
      const printerIds: string[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const res = await ctx.app.inject({
          method: "POST",
          url: "/api/printers",
          headers: { cookie },
          payload: {
            name: `Disk Test Printer ${i}`,
            model: "Creality K1 Max",
            bedX: 300,
            bedY: 300,
            bedZ: 300,
            maxNozzleTemp: 300,
            maxBedTemp: 100,
            connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
          },
        });
        assert.equal(res.statusCode, 201);
        const id = res.json().printer.id as string;
        printerIds.push(id);

        const confirm = await ctx.app.inject({
          method: "POST",
          url: `/api/printers/${id}/bed/confirm`,
          headers: { cookie },
          payload: { mode: "local", confirmedTwice: true },
        });
        assert.equal(confirm.statusCode, 200);
      }

      // Launch 4 concurrent uploads using PassThrough streams held open until disk checks finish
      const streams = printerIds.map(() => new PassThrough());
      const uploadPromises = printerIds.map((printerId, idx) => {
        const stream = streams[idx]!;
        stream.write(`; printer_model = Creality K1 Max\n; upload ${idx}\nG90\n`);
        return ctx.services.prints.startUploadedPrint(
          actor,
          printerId,
          `concurrent-${idx}.gcode`,
          stream,
          { confirmWarnings: true, allowDuplicate: true },
        );
      });
      const settledPromise = Promise.allSettled(uploadPromises);

      // Give all 4 concurrent uploads time to hit statfs while streams stay open
      await new Promise((r) => setTimeout(r, 80));

      for (const stream of streams) {
        stream.end("G1 X50 Y50 Z0.2 E1.0\nM104 S0\nM140 S0\nM84\n");
      }

      const settled = await settledPromise;
      const succeeded = settled.filter((r) => r.status === "fulfilled");
      const storageLow = settled.filter(
        (r) =>
          r.status === "rejected" &&
          r.reason instanceof AppError &&
          r.reason.statusCode === 409 &&
          r.reason.code === "PRINTER_STORAGE_LOW",
      );

      assert.equal(
        succeeded.length,
        2,
        `Expected exactly 2 concurrent uploads to fit disk headroom, got ${succeeded.length} succeeded and ${storageLow.length} PRINTER_STORAGE_LOW`,
      );
      assert.equal(
        storageLow.length,
        2,
        `Expected 2 concurrent uploads to be rejected with 409 PRINTER_STORAGE_LOW`,
      );

      // Once the in-flight uploads finish, active upload counters MUST be back at 0
      // so a subsequent upload on a rejected printer succeeds.
      const rejectedIdx = settled.findIndex((r) => r.status === "rejected");
      assert.ok(rejectedIdx >= 0);
      const retryStream = new PassThrough();
      retryStream.end(
        "; printer_model = Creality K1 Max\nG90\nG1 X40 Y40 Z0.2 E1.0\nM104 S0\nM140 S0\nM84\n",
      );
      const retryRes = await ctx.services.prints.startUploadedPrint(
        actor,
        printerIds[rejectedIdx]!,
        "after-drain.gcode",
        retryStream,
        { confirmWarnings: true, allowDuplicate: true },
      );
      assert.equal(retryRes.job.state, "printing");
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("leaves zero orphan PNG thumbnails on 422 rejected uploads while preserving thumbnails referenced by existing jobs", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-lote4-thumb-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-l4-6",
      }),
    );

    try {
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-l4-6" },
      });
      assert.equal(login.statusCode, 200);
      const cookie = extractSessionCookie(login.headers["set-cookie"]);

      // Confirm bed so request passes fast pre-check and reaches full G-code validation (422)
      const confirm = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        headers: { cookie },
        payload: { mode: "local", confirmedTwice: true },
      });
      assert.equal(confirm.statusCode, 200);

      const validGcode = readFileSync(
        path.join(FIXTURES_DIR, "k1-max-orca.gcode"),
        "utf8",
      );
      // Inject an over-temperature command so validation fails with 422 while keeping the valid embedded PNG thumbnail
      const invalidTempGcode = validGcode.replace(
        "EXTRUDER_TEMP=220",
        "EXTRUDER_TEMP=500",
      );
      assert.notEqual(invalidTempGcode, validGcode);

      const badForm = buildMultipartGcode("overtemp-with-thumb.gcode", invalidTempGcode);
      const badRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/print",
        headers: { cookie, "content-type": badForm.contentType },
        payload: badForm.body,
      });
      assert.equal(badRes.statusCode, 422);
      assert.equal(badRes.json().error.code, "GCODE_TEMP_EXCEEDED");

      const leftoverGcodes = readdirSync(tempDir).filter((f) => f.endsWith(".gcode"));
      assert.deepEqual(leftoverGcodes, []);

      const thumbsDir = path.join(tempDir, "thumbs");
      const leftoverThumbs = existsSync(thumbsDir)
        ? readdirSync(thumbsDir).filter((f) => f.endsWith(".png"))
        : [];
      assert.deepEqual(
        leftoverThumbs,
        [],
        `Expected zero orphan PNG thumbnails after 422 rejection, found: ${leftoverThumbs.join(", ")}`,
      );

      // Valid upload DOES save thumbnail, and a subsequent 409 duplicate rejection MUST NOT delete it
      const goodForm = buildMultipartGcode("valid-with-thumb.gcode", validGcode);
      const goodRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/print",
        headers: { cookie, "content-type": goodForm.contentType },
        payload: goodForm.body,
      });
      assert.equal(goodRes.statusCode, 201);
      const jobId = goodRes.json().job.id as string;
      assert.equal(goodRes.json().job.hasThumbnail, true);

      const thumbBeforeDup = await ctx.app.inject({
        method: "GET",
        url: `/api/jobs/${jobId}/thumbnail`,
        headers: { cookie },
      });
      assert.equal(thumbBeforeDup.statusCode, 200);
      assert.equal(thumbBeforeDup.headers["content-type"], "image/png");

      await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/cancel",
        headers: { cookie },
      });
      await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        headers: { cookie },
        payload: { mode: "local", confirmedTwice: true },
      });

      const dupForm = buildMultipartGcode("dup-with-thumb.gcode", validGcode);
      const dupRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/print",
        headers: { cookie, "content-type": dupForm.contentType },
        payload: dupForm.body,
      });
      assert.equal(dupRes.statusCode, 409);
      assert.equal(dupRes.json().error.code, "GCODE_DUPLICATE_RECENT");

      const thumbAfterDup = await ctx.app.inject({
        method: "GET",
        url: `/api/jobs/${jobId}/thumbnail`,
        headers: { cookie },
      });
      assert.equal(thumbAfterDup.statusCode, 200);
      assert.equal(thumbAfterDup.headers["content-type"], "image/png");

      // Defense-in-depth: releaseRef({ cleanupIfOrphan: true, cleanupThumbnail: true })
      // removes both .gcode and thumbs/<sha>.png if a post-thumbnail transaction fails without DB refs.
      const raceDir = mkdtempSync(path.join(os.tmpdir(), "lapin-lote4-thumb-race-"));
      try {
        const store = new GcodeStore(raceDir, 10 * 1024 * 1024);
        const s = new PassThrough();
        s.end(validGcode);
        const stored = await store.ingestStream(s, { persist: true });
        const thumbBase64 = stored.analysis.metadata.thumbnail?.dataBase64;
        assert.ok(thumbBase64);
        assert.equal(
          await store.saveThumbnail(stored.analysis.sha256, thumbBase64),
          true,
        );
        assert.equal(
          existsSync(path.join(raceDir, "thumbs", `${stored.analysis.sha256}.png`)),
          true,
        );
        await stored.releaseRef({
          cleanupIfOrphan: true,
          cleanupThumbnail: true,
          isReferencedInDb: () => false,
        });
        assert.equal(
          existsSync(path.join(raceDir, `${stored.analysis.sha256}.gcode`)),
          false,
        );
        assert.equal(
          existsSync(path.join(raceDir, "thumbs", `${stored.analysis.sha256}.png`)),
          false,
        );
      } finally {
        rmSync(raceDir, { recursive: true, force: true });
      }
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("T06-02: binds camera snapshot disconnect abort to reply.raw close (does not falsely abort normal GET, does abort on client disconnect)", async () => {
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    let slowReqEntered!: () => void;
    const slowReqPromise = new Promise<void>((r) => {
      slowReqEntered = r;
    });
    let slowUpstreamClosed = false;

    const camServer = http.createServer((req, res) => {
      if (req.url === "/delayed-png") {
        setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { "content-type": "image/png" });
            res.end(png1x1);
          }
        }, 60);
        return;
      }
      if (req.url === "/hang") {
        slowReqEntered();
        req.on("close", () => {
          slowUpstreamClosed = true;
        });
        // Hold open until client aborts
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      camServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const camAddr = camServer.address();
    assert.ok(camAddr && typeof camAddr !== "string");
    const camBase = `http://127.0.0.1:${camAddr.port}`;

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-t06-02-cam-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_HUB_HOST: "127.0.0.1",
        LAPIN_HUB_PORT: "0",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-t0602",
      }),
    );

    try {
      // Simulate request.raw draining before handler completes (as middleware/parsers do on Node 24):
      // request.raw emits 'close' immediately on empty GET while reply.raw is still open!
      ctx.app.addHook("onRequest", async (req) => {
        if (req.url.includes("/camera/snapshot")) {
          req.raw.resume();
        }
      });

      const hubBase = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const loginRes = await fetch(`${hubBase}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "admin",
          password: "strong-admin-password-t0602",
        }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = extractSessionCookie(
        loginRes.headers.get("set-cookie") ?? undefined,
      );

      const createRes = await fetch(`${hubBase}/api/printers`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: hubBase,
        },
        body: JSON.stringify({
          name: "Camera Reply Close Printer",
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
          cameraUrl: `${camBase}/delayed-png`,
        }),
      });
      assert.equal(createRes.status, 201);
      const printerId = ((await createRes.json()) as { printer: { id: string } })
        .printer.id;

      // 1. Real HTTP GET over TCP must NOT falsely abort when request.raw emits 'close'
      // after empty GET request body finishes before delayed upstream responds.
      const snapRes = await fetch(
        `${hubBase}/api/printers/${printerId}/camera/snapshot`,
        { headers: { cookie } },
      );
      assert.equal(snapRes.status, 200);
      assert.equal(snapRes.headers.get("content-type"), "image/png");
      const snapBytes = Buffer.from(await snapRes.arrayBuffer());
      assert.deepEqual(snapBytes, png1x1);

      // 2. Client closing TCP mid-flight MUST abort upstream camera fetch via reply.raw 'close'.
      const patchRes = await fetch(`${hubBase}/api/printers/${printerId}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie,
          origin: hubBase,
        },
        body: JSON.stringify({ cameraUrl: `${camBase}/hang` }),
      });
      assert.equal(patchRes.status, 200);

      const clientReq = http.get(
        `${hubBase}/api/printers/${printerId}/camera/snapshot`,
        { headers: { cookie } },
      );
      clientReq.on("error", () => {
        // Expected when destroyed
      });

      await slowReqPromise;
      clientReq.destroy();

      const deadline = Date.now() + 2000;
      while (!slowUpstreamClosed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(
        slowUpstreamClosed,
        true,
        "Client disconnect must abort upstream camera socket via reply.raw close",
      );
    } finally {
      await ctx.close();
      camServer.closeAllConnections?.();
      await new Promise<void>((resolve) => camServer.close(() => resolve()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("T06-03: enforces DNS lookup timeout, AbortSignal cancellation without unhandledRejection, singleflight dedupe, and per-caller IP policy", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // 1. Timeout rejects promptly with 502 ADAPTER_ERROR and late lookup rejection causes zero unhandledRejection
      let rejectLateTimeout!: (err: Error) => void;
      const timeoutStart = Date.now();
      await assert.rejects(
        () =>
          validateUpstreamUrlWithDnsPinning("http://stalled-printer.local:7125", {
            label: "Moonraker",
            timeoutMs: 35,
            lookup: () =>
              new Promise((_resolve, reject) => {
                rejectLateTimeout = reject;
              }),
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 502 &&
          err.code === "ADAPTER_ERROR",
      );
      assert.ok(Date.now() - timeoutStart < 1000);
      rejectLateTimeout(new Error("late ENOTFOUND after timeout"));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(unhandledRejections, []);

      // 2. AbortSignal cancels pending DNS lookup with 502 ADAPTER_ERROR without unhandledRejection
      const abortCtrl = new AbortController();
      let rejectLateAbort!: (err: Error) => void;
      const abortedPending = validateUpstreamUrlWithDnsPinning(
        "http://aborted-camera.local/snap",
        {
          label: "Camera",
          timeoutMs: 5_000,
          signal: abortCtrl.signal,
          lookup: () =>
            new Promise((_resolve, reject) => {
              rejectLateAbort = reject;
            }),
        },
      );
      abortCtrl.abort();
      await assert.rejects(
        () => abortedPending,
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 502 &&
          err.code === "ADAPTER_ERROR",
      );
      rejectLateAbort(new Error("late EAI_AGAIN after abort"));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(unhandledRejections, []);

      // Already-aborted signal fails immediately before invoking lookup (also via validateCameraUpstreamUrl)
      let calledOnPreAborted = false;
      await assert.rejects(
        () =>
          validateUpstreamUrlWithDnsPinning("http://never-called.local/snap", {
            signal: abortCtrl.signal,
            lookup: async () => {
              calledOnPreAborted = true;
              return [{ address: "192.168.1.50", family: 4 }];
            },
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 502 &&
          err.code === "ADAPTER_ERROR",
      );
      assert.equal(calledOnPreAborted, false);

      await assert.rejects(
        () =>
          validateCameraUpstreamUrl(
            "http://never-called-camera.local/snap",
            abortCtrl.signal,
          ),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 502 &&
          err.code === "ADAPTER_ERROR",
      );

      // 3. Singleflight deduplicates concurrent lookups per hostname and enforces allowLoopback per caller
      const isolatedCache = new Map<
        string,
        Promise<Array<{ address: string; family: number }>>
      >();
      let lookupCalls = 0;
      let resolveShared!: (
        addrs: Array<{ address: string; family: number }>,
      ) => void;
      const sharedLookup = () => {
        lookupCalls += 1;
        return new Promise<Array<{ address: string; family: number }>>(
          (resolve) => {
            resolveShared = resolve;
          },
        );
      };

      const callerAllowLoopback = validateUpstreamUrlWithDnsPinning(
        "http://shared-host.local:7125",
        {
          allowLoopback: true,
          timeoutMs: 2_000,
          lookup: sharedLookup,
          singleflightCache: isolatedCache,
        },
      );
      const callerBlockLoopback = validateUpstreamUrlWithDnsPinning(
        "http://shared-host.local:7125",
        {
          allowLoopback: false,
          timeoutMs: 2_000,
          lookup: sharedLookup,
          singleflightCache: isolatedCache,
        },
      );

      assert.equal(lookupCalls, 1, "Singleflight must coalesce concurrent lookups");
      assert.equal(isolatedCache.size, 1);

      resolveShared([{ address: "127.0.0.1", family: 4 }]);
      const allowedTarget = await callerAllowLoopback;
      assert.equal(allowedTarget.resolvedAddress, "127.0.0.1");
      await assert.rejects(
        () => callerBlockLoopback,
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 403 &&
          err.code === "FORBIDDEN",
      );

      // Cache entry must be cleaned up in .finally() after settlement
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(isolatedCache.size, 0);

      // Custom lookup WITHOUT singleflightCache must ignore global inFlightLookups
      let customCount = 0;
      await Promise.all([
        validateUpstreamUrlWithDnsPinning("http://isolated-custom.local:7125", {
          lookup: async () => {
            customCount += 1;
            return [{ address: "192.168.1.20", family: 4 }];
          },
        }),
        validateUpstreamUrlWithDnsPinning("http://isolated-custom.local:7125", {
          lookup: async () => {
            customCount += 1;
            return [{ address: "192.168.1.21", family: 4 }];
          },
        }),
      ]);
      assert.equal(customCount, 2);

      // Singleflight cleans up cache on rejection too, with zero unhandledRejection
      await assert.rejects(
        () =>
          validateUpstreamUrlWithDnsPinning("http://failing-sf.local:7125", {
            timeoutMs: 2_000,
            singleflightCache: isolatedCache,
            lookup: async () => {
              throw new Error("ENOTFOUND");
            },
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 502 &&
          err.code === "ADAPTER_ERROR",
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(isolatedCache.size, 0);
      assert.deepEqual(unhandledRejections, []);

      // Real default-lookup singleflight on localhost resolves cleanly
      const [locA, locB] = await Promise.all([
        validateUpstreamUrlWithDnsPinning("http://localhost:7125", {
          allowLoopback: true,
        }),
        validateUpstreamUrlWithDnsPinning("http://localhost:7125", {
          allowLoopback: true,
        }),
      ]);
      assert.ok(
        locA.resolvedAddress === "127.0.0.1" || locA.resolvedAddress === "::1",
      );
      assert.equal(locB.resolvedAddress, locA.resolvedAddress);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
