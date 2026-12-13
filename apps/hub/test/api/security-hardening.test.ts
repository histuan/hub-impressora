import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { AppError } from "@lapin/shared";
import { createHubApp } from "../../dist/app.js";
import { loadHubConfig } from "../../dist/config.js";
import { sanitizeFilename } from "../../dist/routes/jobs.routes.js";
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

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function buildMultipartGcode(filename: string, content: Buffer | string): {
  body: Buffer;
  contentType: string;
} {
  const boundary = "----LapinSecurityBoundary9911";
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

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(raw, "Expected Set-Cookie header");
  const cookiePair = raw.split(";")[0];
  assert.ok(cookiePair && cookiePair.startsWith("lapin_session="));
  return cookiePair;
}

describe("@lapin/hub deep security & reliability hardening", () => {
  it("sends security headers, CSP, nosniff, and no-store on private API routes and sandbox CSP on camera snapshots", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-headers-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-1",
      }),
    );

    try {
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-1" },
      });
      assert.equal(login.statusCode, 200);
      assert.equal(login.headers["x-content-type-options"], "nosniff");
      assert.equal(login.headers["x-frame-options"], "DENY");
      assert.equal(login.headers["referrer-policy"], "no-referrer");
      assert.equal(login.headers["cache-control"], "no-store");
      assert.match(String(login.headers["content-security-policy"]), /frame-ancestors 'none'/);
      const cookie = extractSessionCookie(login.headers["set-cookie"]);

      const printers = await ctx.app.inject({
        method: "GET",
        url: "/api/printers",
        headers: { cookie },
      });
      assert.equal(printers.statusCode, 200);
      assert.equal(printers.headers["cache-control"], "no-store");

      const cam = await ctx.app.inject({
        method: "GET",
        url: "/api/printers/mock-k1-max/camera/snapshot",
        headers: { cookie },
      });
      assert.equal(cam.statusCode, 404);
      assert.equal(cam.json().error.code, "CAMERA_NOT_CONFIGURED");
      assert.equal(cam.headers["x-content-type-options"], "nosniff");
      assert.equal(cam.headers["cache-control"], "no-store");
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks cross-origin and same-site-different-port CSRF and CSWSH while allowing same-origin requests", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-csrf-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_HUB_HOST: "127.0.0.1",
        LAPIN_HUB_PORT: "0",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-2",
      }),
    );

    try {
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const urlObj = new URL(address);
      const wsBase = address.replace(/^http/, "ws");

      const login = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: address,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({
          username: "admin",
          password: "strong-admin-password-2",
        }),
      });
      assert.equal(login.status, 200);
      const cookie = extractSessionCookie(login.headers.get("set-cookie") ?? undefined);

      // Same-site different port (e.g. sibling service on Pi :8081) -> 403
      const siblingPort = await fetch(
        `${address}/api/printers/mock-k1-max/bed/confirm`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie,
            origin: `http://${urlObj.hostname}:8081`,
            "sec-fetch-site": "same-site",
          },
          body: JSON.stringify({ mode: "local", confirmedTwice: true }),
        },
      );
      assert.equal(siblingPort.status, 403);

      // Cross-site request -> 403
      const crossSite = await fetch(`${address}/api/auth/logout`, {
        method: "POST",
        headers: {
          cookie,
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
      });
      assert.equal(crossSite.status, 403);

      // Cross-origin WebSocket CSWSH attempt -> rejected
      const cswshBlocked = await new Promise<boolean>((resolve, reject) => {
        let settled = false;
        const finish = (blocked: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(blocked);
        };
        const ws = new WebSocket(`${wsBase}/api/ws`, {
          headers: { cookie, origin: "https://evil.example" },
        } as unknown as string[]);
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          ws.close();
          reject(new Error("CSWSH WebSocket attempt did not settle within 3000ms"));
        }, 3000);
        ws.addEventListener("error", () => finish(true));
        ws.addEventListener("close", () => finish(true));
        ws.addEventListener("open", () => {
          ws.close();
          finish(false);
        });
      });
      assert.equal(cswshBlocked, true);

      // Same-origin request succeeds
      const sameOrigin = await fetch(
        `${address}/api/printers/mock-k1-max/bed/confirm`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie,
            origin: address,
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({ mode: "local", confirmedTwice: true }),
        },
      );
      assert.equal(sameOrigin.status, 200);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("revokes active WebSocket streams immediately on logout and rejects client WS messages", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-ws-revoke-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_HUB_HOST: "127.0.0.1",
        LAPIN_HUB_PORT: "0",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-3",
      }),
    );

    try {
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const wsBase = address.replace(/^http/, "ws");

      const login1 = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "admin",
          password: "strong-admin-password-3",
        }),
      });
      const cookie1 = extractSessionCookie(
        login1.headers.get("set-cookie") ?? undefined,
      );

      // 1. Open WS, then logout -> socket must close with 4401 and cookie must be revoked
      const { closeCode: closeCodeOnLogout, logoutPromise } = await new Promise<{
        closeCode: number;
        logoutPromise: Promise<Response> | null;
      }>((resolve, reject) => {
        let pendingLogout: Promise<Response> | null = null;
        const ws = new WebSocket(`${wsBase}/api/ws`, {
          headers: { cookie: cookie1, origin: address },
        } as unknown as string[]);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("WS was not closed after logout"));
        }, 3000);
        ws.addEventListener("open", () => {
          pendingLogout = fetch(`${address}/api/auth/logout`, {
            method: "POST",
            headers: { cookie: cookie1, origin: address },
          });
        });
        ws.addEventListener("close", (ev) => {
          clearTimeout(timer);
          resolve({ closeCode: ev.code, logoutPromise: pendingLogout });
        });
      });
      assert.equal(closeCodeOnLogout, 4401);
      assert.ok(logoutPromise, "Expected logout request to have been sent");
      const logoutRes = await logoutPromise;
      assert.equal(logoutRes.status, 200);
      const clearedCookie = logoutRes.headers.get("set-cookie") ?? "";
      assert.match(clearedCookie, /lapin_session=/);
      assert.match(clearedCookie, /Max-Age=0|Expires=Thu, 01 Jan 1970/i);

      const meAfterLogout = await fetch(`${address}/api/auth/me`, {
        headers: { cookie: cookie1 },
      });
      assert.equal(meAfterLogout.status, 401);

      // 2. Sending a client frame closes socket with 4400
      const login2 = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "admin",
          password: "strong-admin-password-3",
        }),
      });
      const cookie2 = extractSessionCookie(
        login2.headers.get("set-cookie") ?? undefined,
      );
      const closeCodeOnMsg = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/api/ws`, {
          headers: { cookie: cookie2, origin: address },
        } as unknown as string[]);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("WS did not close on unexpected client message"));
        }, 3000);
        ws.addEventListener("open", () => {
          ws.send("unexpected-client-payload");
        });
        ws.addEventListener("close", (ev) => {
          clearTimeout(timer);
          resolve(ev.code);
        });
      });
      assert.equal(closeCodeOnMsg, 4400);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects placeholder bootstrap password, auto-secures cookies over HTTPS proxy, clears invalid cookies, enforces per-user login throttle, and blocks last-admin demotion", async () => {
    const badDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-badboot-"));
    try {
      await assert.rejects(
        () =>
          createHubApp(
            loadHubConfig({
              LAPIN_DB_PATH: ":memory:",
              LAPIN_GCODE_DIR: badDir,
              LAPIN_ADMIN_USERNAME: "admin",
              LAPIN_ADMIN_PASSWORD: "change-me-strong-password",
            }),
          ),
        /placeholder password/i,
      );
    } finally {
      rmSync(badDir, { recursive: true, force: true });
    }

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-auth-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_HUB_HOST: "127.0.0.1",
        LAPIN_HUB_PORT: "0",
        LAPIN_COOKIE_SECURE: "false",
        LAPIN_LOGIN_RATE_LIMIT_MAX: "5",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-4",
      }),
    );

    try {
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });

      // Auto-secure cookie behind loopback HTTPS reverse proxy
      const httpsLogin = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify({
          username: "admin",
          password: "strong-admin-password-4",
        }),
      });
      assert.equal(httpsLogin.status, 200);
      const setCookie = httpsLogin.headers.get("set-cookie") ?? "";
      assert.match(setCookie, /;\s*Secure/i);

      // Invalid cookie returns 401 AND clears cookie
      const badCookieRes = await ctx.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { cookie: "lapin_session=" + "a".repeat(64) },
      });
      assert.equal(badCookieRes.statusCode, 401);
      assert.match(String(badCookieRes.headers["set-cookie"]), /lapin_session=;/);

      // Distributed IP brute-force against same username hits per-username limit (max = 10)
      let hitUserRateLimit = false;
      for (let i = 1; i <= 12; i++) {
        const res = await fetch(`${address}/api/auth/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `198.51.100.${i}`,
          },
          body: JSON.stringify({ username: "admin", password: "wrong-password" }),
        });
        if (res.status === 429) {
          hitUserRateLimit = true;
          break;
        }
      }
      assert.equal(hitUserRateLimit, true);

      // Last-master-admin protection: sole active master admin cannot be deactivated, demoted, or deleted
      const admin1Cookie = extractSessionCookie(setCookie);
      const createdMaster2 = await ctx.app.inject({
        method: "POST",
        url: "/api/users",
        headers: { cookie: admin1Cookie },
        payload: {
          username: "master2",
          displayName: "Master Two",
          password: "second-admin-password",
          role: "master_admin",
        },
      });
      assert.equal(createdMaster2.statusCode, 201);
      const master2Id = createdMaster2.json().user.id as string;

      const demoteMaster2 = await ctx.app.inject({
        method: "PATCH",
        url: `/api/users/${master2Id}`,
        headers: { cookie: admin1Cookie },
        payload: { role: "admin" },
      });
      assert.equal(demoteMaster2.statusCode, 200);

      const meRes = await ctx.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { cookie: admin1Cookie },
      });
      const admin1Id = meRes.json().user.id as string;
      const demoteSelf = await ctx.app.inject({
        method: "PATCH",
        url: `/api/users/${admin1Id}`,
        headers: { cookie: admin1Cookie },
        payload: { active: false },
      });
      assert.equal(demoteSelf.statusCode, 403);

      const deleteSelf = await ctx.app.inject({
        method: "DELETE",
        url: `/api/users/${admin1Id}`,
        headers: { cookie: admin1Cookie },
      });
      assert.equal(deleteSelf.statusCode, 403);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks SSRF metadata/protocol/redirect/SVG-XSS/oversized payloads in camera proxy while allowing raster PNG", async () => {
    for (const blocked of [
      "data:image/svg+xml,<svg/>",
      "file:///etc/passwd",
      "http://user:pass@127.0.0.1:8080/snap",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:0.0.0.0]/snap",
      "http://[::ffff:100.100.100.200]/latest/",
      "http://0.0.0.0/snap",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.google.internal./computeMetadata/v1/",
    ]) {
      await assert.rejects(() => validateCameraUpstreamUrl(blocked));
    }

    // Spin up a local test camera server serving SVG, redirect, oversized, and valid PNG
    const server = http.createServer((req, res) => {
      if (req.url === "/svg") {
        res.writeHead(200, { "content-type": "image/svg+xml" });
        res.end("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
      } else if (req.url === "/redirect") {
        res.writeHead(302, { location: "/png" });
        res.end();
      } else if (req.url === "/huge") {
        res.writeHead(200, { "content-type": "image/jpeg" });
        res.end(Buffer.alloc(6 * 1024 * 1024, 0xff));
      } else {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(PNG_1X1);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const camBase = `http://127.0.0.1:${addr.port}`;

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-cam-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-5",
      }),
    );

    try {
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-5" },
      });
      const adminCookie = extractSessionCookie(login.headers["set-cookie"]);

      // Create Moonraker printer pointing to our test upstream
      const created = await ctx.app.inject({
        method: "POST",
        url: "/api/printers",
        headers: { cookie: adminCookie },
        payload: {
          name: "Cam Test Printer",
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig: {
            type: "moonraker",
            baseUrl: `${camBase}`,
          },
          cameraUrl: `${camBase}/svg`,
        },
      });
      assert.equal(created.statusCode, 201);
      const printerId = created.json().printer.id as string;

      // SVG from upstream must be rejected (502)
      const svgRes = await ctx.app.inject({
        method: "GET",
        url: `/api/printers/${printerId}/camera/snapshot`,
        headers: { cookie: adminCookie },
      });
      assert.equal(svgRes.statusCode, 502);

      // Redirect from upstream must be rejected (502) without leaking upstreamStatus
      const patchRedirectRes = await ctx.app.inject({
        method: "PATCH",
        url: `/api/printers/${printerId}`,
        headers: { cookie: adminCookie },
        payload: { cameraUrl: `${camBase}/redirect` },
      });
      assert.equal(patchRedirectRes.statusCode, 200);
      const redirRes = await ctx.app.inject({
        method: "GET",
        url: `/api/printers/${printerId}/camera/snapshot`,
        headers: { cookie: adminCookie },
      });
      assert.equal(redirRes.statusCode, 502);
      assert.equal(redirRes.json().error.details?.upstreamStatus, undefined);

      // Oversized > 5 MiB upstream must be rejected (502)
      const patchHugeRes = await ctx.app.inject({
        method: "PATCH",
        url: `/api/printers/${printerId}`,
        headers: { cookie: adminCookie },
        payload: { cameraUrl: `${camBase}/huge` },
      });
      assert.equal(patchHugeRes.statusCode, 200);
      const hugeRes = await ctx.app.inject({
        method: "GET",
        url: `/api/printers/${printerId}/camera/snapshot`,
        headers: { cookie: adminCookie },
      });
      assert.equal(hugeRes.statusCode, 502);

      // Valid PNG succeeds with nosniff + sandbox CSP
      await ctx.app.inject({
        method: "PATCH",
        url: `/api/printers/${printerId}`,
        headers: { cookie: adminCookie },
        payload: { cameraUrl: `${camBase}/png` },
      });
      const pngRes = await ctx.app.inject({
        method: "GET",
        url: `/api/printers/${printerId}/camera/snapshot`,
        headers: { cookie: adminCookie },
      });
      assert.equal(pngRes.statusCode, 200);
      assert.equal(pngRes.headers["content-type"], "image/png");
      assert.equal(pngRes.headers["x-content-type-options"], "nosniff");
      assert.equal(
        pngRes.headers["content-security-policy"],
        "default-src 'none'; sandbox",
      );
    } finally {
      await ctx.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves job history on printer delete, serves lazy thumbnails without base64 bloat, reconciles interrupted jobs on restart, and handles 4xx/edge cases cleanly", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-persist-"));
    const dbPath = path.join(tempDir, "hub.db");
    const gcodeDir = path.join(tempDir, "gcodes");
    const staleTmp = path.join(gcodeDir, ".tmp-crash-leftover.gcode");

    const cfg = loadHubConfig({
      LAPIN_DB_PATH: dbPath,
      LAPIN_GCODE_DIR: gcodeDir,
      LAPIN_ADMIN_USERNAME: "admin",
      LAPIN_ADMIN_PASSWORD: "strong-admin-password-6",
    });

    const ctx1 = await createHubApp(cfg);
    let startedJobId = "";
    let customPrinterId = "";

    try {
      const login = await ctx1.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-6" },
      });
      const adminCookie = extractSessionCookie(login.headers["set-cookie"]);

      // Create disposable mock printer
      const created = await ctx1.app.inject({
        method: "POST",
        url: "/api/printers",
        headers: { cookie: adminCookie },
        payload: {
          name: "Temp K1 Max",
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
        },
      });
      assert.equal(created.statusCode, 201);
      customPrinterId = created.json().printer.id as string;

      // Duplicate printer name -> 409 PRINTER_EXISTS (never 500)
      const dupName = await ctx1.app.inject({
        method: "POST",
        url: "/api/printers",
        headers: { cookie: adminCookie },
        payload: {
          name: "Temp K1 Max",
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 60 },
        },
      });
      assert.equal(dupName.statusCode, 409);
      assert.equal(dupName.json().error.code, "PRINTER_EXISTS");

      // Decimal limit query param -> 200 (never 500)
      const decLimit = await ctx1.app.inject({
        method: "GET",
        url: "/api/jobs?limit=2.9",
        headers: { cookie: adminCookie },
      });
      assert.equal(decLimit.statusCode, 200);

      // Malformed JSON body -> 400 VALIDATION_ERROR (never 500)
      const badJson = await ctx1.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { "content-type": "application/json" },
        payload: "{not-valid-json",
      });
      assert.equal(badJson.statusCode, 400);
      assert.equal(badJson.json().error.code, "VALIDATION_ERROR");

      // sanitizeFilename rejects dot/dotdot
      assert.equal(sanitizeFilename(".."), "upload.gcode");
      assert.equal(sanitizeFilename("."), "upload.gcode");
      assert.equal(sanitizeFilename(".hidden.gcode"), "upload.gcode");

      // Confirm bed & start K1 Max print with embedded PNG thumbnail
      await ctx1.app.inject({
        method: "POST",
        url: `/api/printers/${customPrinterId}/bed/confirm`,
        headers: { cookie: adminCookie },
        payload: { mode: "local", confirmedTwice: true },
      });
      const k1Gcode = readFileSync(path.join(FIXTURES_DIR, "k1-max-orca.gcode"));
      const form = buildMultipartGcode("benchy.gcode", k1Gcode);
      const started = await ctx1.app.inject({
        method: "POST",
        url: `/api/printers/${customPrinterId}/print`,
        headers: { cookie: adminCookie, "content-type": form.contentType },
        payload: form.body,
      });
      assert.equal(started.statusCode, 201);
      startedJobId = started.json().job.id as string;
      assert.equal(started.json().job.hasThumbnail, true);
      assert.equal(started.json().job.metadata.thumbnail, null);

      // Lazy thumbnail endpoint requires auth & returns valid PNG
      const unauthThumb = await ctx1.app.inject({
        method: "GET",
        url: `/api/jobs/${startedJobId}/thumbnail`,
      });
      assert.equal(unauthThumb.statusCode, 401);

      const authThumb = await ctx1.app.inject({
        method: "GET",
        url: `/api/jobs/${startedJobId}/thumbnail`,
        headers: { cookie: adminCookie },
      });
      assert.equal(authThumb.statusCode, 200);
      assert.equal(authThumb.headers["content-type"], "image/png");
      assert.deepEqual(
        authThumb.rawPayload.subarray(0, 4),
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      );

      // Simulate abrupt crash while print is still active + stale temp file on disk
      writeFileSync(staleTmp, "; leftover", "utf8");
    } finally {
      await ctx1.close();
    }

    // Reopen Hub on the same persistent DB -> must reconcile active job & delete stale .tmp
    const ctx2 = await createHubApp(cfg);
    try {
      assert.equal(existsSync(staleTmp), false);

      const login = await ctx2.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-6" },
      });
      const adminCookie = extractSessionCookie(login.headers["set-cookie"]);

      const afterRestart = await ctx2.app.inject({
        method: "GET",
        url: `/api/printers/${customPrinterId}`,
        headers: { cookie: adminCookie },
      });
      assert.equal(afterRestart.statusCode, 200);
      assert.equal(afterRestart.json().printer.profile.bedState, "unknown");

      // Printer is NOT permanently locked — admin can delete it now
      const delRes = await ctx2.app.inject({
        method: "DELETE",
        url: `/api/printers/${customPrinterId}`,
        headers: { cookie: adminCookie },
      });
      assert.equal(delRes.statusCode, 204);

      // Job history and printerName snapshot MUST survive printer deletion!
      const jobsAfterDelete = await ctx2.app.inject({
        method: "GET",
        url: "/api/jobs",
        headers: { cookie: adminCookie },
      });
      assert.equal(jobsAfterDelete.statusCode, 200);
      const preserved = (
        jobsAfterDelete.json().jobs as Array<{
          id: string;
          state: string;
          printerName?: string;
        }>
      ).find((j) => j.id === startedJobId);
      assert.ok(preserved, "Historical job must be preserved after printer delete");
      assert.equal(preserved.state, "failed");
      assert.equal(preserved.printerName, "Temp K1 Max");

      // Admin can still access audit log of deleted printer
      const deletedAudit = await ctx2.app.inject({
        method: "GET",
        url: `/api/printers/${customPrinterId}/audit`,
        headers: { cookie: adminCookie },
      });
      assert.equal(deletedAudit.statusCode, 200);
      assert.ok(deletedAudit.json().entries.length > 0);
    } finally {
      await ctx2.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects oversized multipart uploads exceeding LAPIN_MAX_UPLOAD_BYTES with 413 on both validate and print without leaving files", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-size-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_MAX_UPLOAD_BYTES: "120",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-7",
      }),
    );

    try {
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-7" },
      });
      const cookie = extractSessionCookie(login.headers["set-cookie"]);

      await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        headers: { cookie },
        payload: { mode: "local", confirmedTwice: true },
      });

      const bigGcode = [
        "; printer_model = Creality K1 Max",
        "G90",
        "G1 X50 Y50 Z0.2 E1.0",
        "; " + "A".repeat(300),
        "M104 S0",
        "M140 S0",
        "M84",
        "",
      ].join("\n");

      const valForm = buildMultipartGcode("oversize-validate.gcode", bigGcode);
      const valRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/validate",
        headers: { cookie, "content-type": valForm.contentType },
        payload: valForm.body,
      });
      assert.equal(valRes.statusCode, 413);
      assert.equal(valRes.json().error.code, "GCODE_UPLOAD_TOO_LARGE");

      const printForm = buildMultipartGcode("oversize-print.gcode", bigGcode);
      const printRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/print",
        headers: { cookie, "content-type": printForm.contentType },
        payload: printForm.body,
      });
      assert.equal(printRes.statusCode, 413);
      assert.equal(printRes.json().error.code, "GCODE_UPLOAD_TOO_LARGE");

      // No orphan .gcode or .tmp files may remain on disk
      assert.deepEqual(readdirSync(tempDir), []);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces built SPA CSP invariants (zero inlined data:font URIs in CSS and strict security headers on GET /)", async () => {
    const webAssetsDir = path.resolve(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "web",
      "dist",
      "assets",
    );
    const cssFiles = readdirSync(webAssetsDir).filter((f) => f.endsWith(".css"));
    assert.ok(cssFiles.length > 0, "Expected built CSS bundle in apps/web/dist/assets");
    for (const file of cssFiles) {
      const css = readFileSync(path.join(webAssetsDir, file), "utf8");
      assert.equal(
        /data:font\//i.test(css),
        false,
        `Built CSS ${file} must not inline data:font URIs (violates strict CSP font-src 'self')`,
      );
    }

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-spa-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-8",
      }),
    );

    try {
      const res = await ctx.app.inject({ method: "GET", url: "/" });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["x-frame-options"], "DENY");
      assert.equal(res.headers["referrer-policy"], "no-referrer");
      const csp = String(res.headers["content-security-policy"] ?? "");
      assert.match(csp, /font-src 'self'(?:;|$)/);
      assert.match(csp, /script-src 'self'(?:;|$)/);
      assert.match(csp, /frame-ancestors 'none'(?:;|$)/);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("cleans orphan .gcode and thumbnails on concurrent failed uploads and blocks cancel/pause during in-flight startPrint", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-conc-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-9",
      }),
    );

    try {
      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-9" },
      });
      const cookie = extractSessionCookie(login.headers["set-cookie"]);
      const gcode = readFileSync(path.join(FIXTURES_DIR, "k1-max-orca.gcode"), "utf8");

      // Two concurrent rejected uploads with the same SHA-256 (bed not confirmed)
      const form1 = buildMultipartGcode("same-1.gcode", gcode);
      const form2 = buildMultipartGcode("same-2.gcode", gcode);
      const [res1, res2] = await Promise.all([
        ctx.app.inject({
          method: "POST",
          url: "/api/printers/mock-k1-max/print",
          headers: { cookie, "content-type": form1.contentType },
          payload: form1.body,
        }),
        ctx.app.inject({
          method: "POST",
          url: "/api/printers/mock-k1-max/print",
          headers: { cookie, "content-type": form2.contentType },
          payload: form2.body,
        }),
      ]);
      assert.equal(res1.statusCode, 409);
      assert.equal(res2.statusCode, 409);

      // Neither the .gcode nor any thumbnail file may leak on disk
      const leftoverGcodes = readdirSync(tempDir).filter((f) => f.endsWith(".gcode"));
      assert.deepEqual(leftoverGcodes, []);
      const thumbsDir = path.join(tempDir, "thumbs");
      assert.equal(existsSync(thumbsDir) ? readdirSync(thumbsDir).length : 0, 0);

      // Confirm bed and hold adapter.startPrint in flight to test cancel/pause lock serialization
      const confirmRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        headers: { cookie },
        payload: { mode: "local", confirmedTwice: true },
      });
      assert.equal(confirmRes.statusCode, 200);

      const mockAdapter = ctx.registry.getMockAdapter("mock-k1-max");
      assert.ok(mockAdapter);
      const origStart = mockAdapter.startPrint.bind(mockAdapter);
      let releaseStart!: () => void;
      let startEntered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        startEntered = r;
      });
      const gatePromise = new Promise<void>((r) => {
        releaseStart = r;
      });
      mockAdapter.startPrint = async (input) => {
        startEntered();
        await gatePromise;
        return origStart(input);
      };

      const startForm = buildMultipartGcode("inflight.gcode", gcode);
      const startPromise = ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/print",
        headers: { cookie, "content-type": startForm.contentType },
        payload: startForm.body,
      });

      await enteredPromise;

      const [cancelDuringStart, pauseDuringStart] = await Promise.all([
        ctx.app.inject({
          method: "POST",
          url: "/api/printers/mock-k1-max/cancel",
          headers: { cookie },
        }),
        ctx.app.inject({
          method: "POST",
          url: "/api/printers/mock-k1-max/pause",
          headers: { cookie },
        }),
      ]);
      assert.equal(cancelDuringStart.statusCode, 409);
      assert.equal(cancelDuringStart.json().error.code, "PRINTER_START_CONFLICT");
      assert.equal(pauseDuringStart.statusCode, 409);
      assert.equal(pauseDuringStart.json().error.code, "PRINTER_START_CONFLICT");

      releaseStart();
      const startRes = await startPromise;
      assert.equal(startRes.statusCode, 201);
      assert.equal(startRes.json().job.state, "printing");
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects WebSocket connections exceeding per-user cap in preHandler with HTTP 429 before upgrade", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-wscap-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "strong-admin-password-10",
      }),
    );

    const sockets: WebSocket[] = [];
    try {
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const parsed = new URL(address);
      const origin = `${parsed.protocol}//${parsed.host}`;
      const wsUrl = `ws://${parsed.host}/api/ws`;

      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "strong-admin-password-10" },
      });
      const cookie = extractSessionCookie(login.headers["set-cookie"]);

      const WsCtor = WebSocket as unknown as new (
        url: string,
        opts: { headers: Record<string, string> },
      ) => WebSocket;

      for (let i = 0; i < 10; i += 1) {
        const ws = new WsCtor(wsUrl, { headers: { cookie, origin } });
        sockets.push(ws);
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener("message", () => resolve(), { once: true });
          ws.addEventListener("error", () => reject(new Error("WS failed to open")), {
            once: true,
          });
        });
      }

      // 11th connection must be rejected in preHandler with HTTP 429 before upgrading
      const overflowRes = await ctx.app.inject({
        method: "GET",
        url: "/api/ws",
        headers: { cookie, origin, host: parsed.host },
      });
      assert.equal(overflowRes.statusCode, 429);
      assert.equal(overflowRes.json().error.code, "RATE_LIMITED");
    } finally {
      for (const ws of sockets) {
        ws.close();
      }
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("upgrades v2 databases cleanly via migration 003, promotes earliest admin to master_admin, and preserves job history on user delete", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { MIGRATION_001_INIT } = await import("../../dist/db/migrations/001_init.js");
    const { MIGRATION_002_PRESERVE_JOB_HISTORY } = await import(
      "../../dist/db/migrations/002_preserve_job_history.js"
    );
    const { hashPassword } = await import("../../dist/auth/password.js");

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-mig3-"));
    const dbPath = path.join(tempDir, "legacy-v2.db");
    const gcodeDir = path.join(tempDir, "gcodes");

    // Seed a legacy v2 SQLite database directly (pre-master_admin schema)
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec("PRAGMA foreign_keys = ON;");
    legacyDb.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    legacyDb.exec(MIGRATION_001_INIT.sql);
    legacyDb
      .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
      .run(1, MIGRATION_001_INIT.name, "2026-12-01T00:00:00.000Z");
    legacyDb.exec(MIGRATION_002_PRESERVE_JOB_HISTORY.sql);
    legacyDb
      .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
      .run(2, MIGRATION_002_PRESERVE_JOB_HISTORY.name, "2026-12-02T00:00:00.000Z");

    const passHash = await hashPassword("legacy-admin-password");
    legacyDb
      .prepare(
        "INSERT INTO users (id, username, display_name, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run("u-first", "admin", "First Admin", passHash, "admin", "2026-12-01T01:00:00.000Z");
    legacyDb
      .prepare(
        "INSERT INTO users (id, username, display_name, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run("u-second", "admin2", "Second Admin", passHash, "admin", "2026-12-01T02:00:00.000Z");
    legacyDb
      .prepare(
        "INSERT INTO users (id, username, display_name, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run("u-member", "member1", "Former Member", passHash, "member", "2026-12-01T03:00:00.000Z");
    legacyDb
      .prepare(
        `INSERT INTO jobs (id, printer_id, printer_name, user_id, user_display_name, filename, sha256, file_path, state, metadata_json, has_thumbnail, started_at, finished_at, error_code, created_at)
         VALUES ('j-legacy', 'mock-k1-max', 'LAPIN K1 Max', 'u-member', 'Former Member', 'part.gcode', 'abc', '/tmp/part.gcode', 'completed', NULL, 0, '2026-12-01T04:00:00.000Z', '2026-12-01T05:00:00.000Z', NULL, '2026-12-01T04:00:00.000Z')`,
      )
      .run();
    legacyDb.close();

    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: dbPath,
        LAPIN_GCODE_DIR: gcodeDir,
      }),
    );

    try {
      const loginFirst = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "legacy-admin-password" },
      });
      assert.equal(loginFirst.statusCode, 200);
      assert.equal(loginFirst.json().user.role, "master_admin");
      const masterCookie = extractSessionCookie(loginFirst.headers["set-cookie"]);

      const loginSecond = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin2", password: "legacy-admin-password" },
      });
      assert.equal(loginSecond.statusCode, 200);
      assert.equal(loginSecond.json().user.role, "admin");

      // Master admin deletes member who owns historical job -> succeeds with 204 and preserves job history
      const delMember = await ctx.app.inject({
        method: "DELETE",
        url: "/api/users/u-member",
        headers: { cookie: masterCookie },
      });
      assert.equal(delMember.statusCode, 204);

      const jobsRes = await ctx.app.inject({
        method: "GET",
        url: "/api/jobs",
        headers: { cookie: masterCookie },
      });
      assert.equal(jobsRes.statusCode, 200);
      const preservedJob = (
        jobsRes.json().jobs as Array<{ id: string; userDisplayName: string }>
      ).find((j) => j.id === "j-legacy");
      assert.ok(preservedJob);
      assert.equal(preservedJob.userDisplayName, "Former Member");
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("blocks regular admin from reactivating deactivated members, closes active WS on user deletion with 4401, and rolls back migration 003 on FK violations", async () => {
    // 1. Regular admin must receive 403 trying to reactivate a deactivated member & deleted user's WS closes with 4401
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-rbac-ws-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "master",
        LAPIN_ADMIN_PASSWORD: "strong-master-password-11",
      }),
    );

    try {
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const parsed = new URL(address);
      const origin = `${parsed.protocol}//${parsed.host}`;
      const wsUrl = `ws://${parsed.host}/api/ws`;

      const masterLogin = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "master", password: "strong-master-password-11" },
      });
      const masterCookie = extractSessionCookie(masterLogin.headers["set-cookie"]);

      const createAdmin = await ctx.app.inject({
        method: "POST",
        url: "/api/users",
        headers: { cookie: masterCookie },
        payload: {
          username: "regadmin",
          displayName: "Regular Admin",
          password: "regadmin-password-123",
          role: "admin",
        },
      });
      assert.equal(createAdmin.statusCode, 201);

      const createMember = await ctx.app.inject({
        method: "POST",
        url: "/api/users",
        headers: { cookie: masterCookie },
        payload: {
          username: "suspended_member",
          displayName: "Suspended Member",
          password: "member-password-123",
          role: "member",
        },
      });
      assert.equal(createMember.statusCode, 201);
      const memberId = createMember.json().user.id as string;

      // Member opens live WS before being deleted
      const memberLogin = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "suspended_member", password: "member-password-123" },
      });
      const memberCookie = extractSessionCookie(memberLogin.headers["set-cookie"]);

      const WsCtor = WebSocket as unknown as new (
        url: string,
        opts: { headers: Record<string, string> },
      ) => WebSocket;
      const memberWs = new WsCtor(wsUrl, {
        headers: { cookie: memberCookie, origin },
      });
      await new Promise<void>((resolve, reject) => {
        memberWs.addEventListener("message", () => resolve(), { once: true });
        memberWs.addEventListener("error", () => reject(new Error("Member WS failed")), {
          once: true,
        });
      });

      const closeCodePromise = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS close")), 3000);
        memberWs.addEventListener(
          "close",
          (ev) => {
            clearTimeout(timer);
            resolve(ev.code);
          },
          { once: true },
        );
      });

      // Master deactivates member -> WS closes with 4401
      const deactivateRes = await ctx.app.inject({
        method: "PATCH",
        url: `/api/users/${memberId}`,
        headers: { cookie: masterCookie },
        payload: { active: false },
      });
      assert.equal(deactivateRes.statusCode, 200);
      assert.equal(await closeCodePromise, 4401);

      // Regular admin attempts to reactivate the member -> MUST be 403 FORBIDDEN
      const adminLogin = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "regadmin", password: "regadmin-password-123" },
      });
      const adminCookie = extractSessionCookie(adminLogin.headers["set-cookie"]);

      const reactivateRes = await ctx.app.inject({
        method: "PATCH",
        url: `/api/users/${memberId}`,
        headers: { cookie: adminCookie },
        payload: { active: true },
      });
      assert.equal(reactivateRes.statusCode, 403);
      assert.equal(reactivateRes.json().error.code, "FORBIDDEN");

      // Re-activate by master, open a fresh WS, then DELETE user -> WS must close with 4401
      const masterReactivate = await ctx.app.inject({
        method: "PATCH",
        url: `/api/users/${memberId}`,
        headers: { cookie: masterCookie },
        payload: { active: true },
      });
      assert.equal(masterReactivate.statusCode, 200);

      const memberLogin2 = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "suspended_member", password: "member-password-123" },
      });
      const memberCookie2 = extractSessionCookie(memberLogin2.headers["set-cookie"]);

      const memberWs2 = new WsCtor(wsUrl, {
        headers: { cookie: memberCookie2, origin },
      });
      await new Promise<void>((resolve, reject) => {
        memberWs2.addEventListener("message", () => resolve(), { once: true });
        memberWs2.addEventListener("error", () => reject(new Error("Member WS2 failed")), {
          once: true,
        });
      });
      const deleteClosePromise = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for delete WS close")), 3000);
        memberWs2.addEventListener(
          "close",
          (ev) => {
            clearTimeout(timer);
            resolve(ev.code);
          },
          { once: true },
        );
      });

      const delRes = await ctx.app.inject({
        method: "DELETE",
        url: `/api/users/${memberId}`,
        headers: { cookie: masterCookie },
      });
      assert.equal(delRes.statusCode, 204);
      assert.equal(await deleteClosePromise, 4401);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }

    // 2. Migration 003 rolls back atomically when PRAGMA foreign_key_check finds violations
    const { DatabaseSync } = await import("node:sqlite");
    const { openDatabase } = await import("../../dist/db/database.js");
    const { MIGRATION_001_INIT } = await import("../../dist/db/migrations/001_init.js");
    const { MIGRATION_002_PRESERVE_JOB_HISTORY } = await import(
      "../../dist/db/migrations/002_preserve_job_history.js"
    );

    const fkDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-fk-rollback-"));
    const fkDbPath = path.join(fkDir, "corrupt-v2.db");
    try {
      const broken = new DatabaseSync(fkDbPath);
      broken.exec("PRAGMA foreign_keys = OFF;");
      broken.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );
      `);
      broken.exec(MIGRATION_001_INIT.sql);
      broken
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(1, MIGRATION_001_INIT.name, "2026-12-01T00:00:00.000Z");
      broken.exec(MIGRATION_002_PRESERVE_JOB_HISTORY.sql);
      broken
        .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(2, MIGRATION_002_PRESERVE_JOB_HISTORY.name, "2026-12-02T00:00:00.000Z");
      // Insert orphan session pointing to a non-existent user -> FK violation!
      broken
        .prepare(
          "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES ('orphan-hash', 'missing-user', '2099-01-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z')",
        )
        .run();
      broken.close();

      assert.throws(() => openDatabase(fkDbPath), /Foreign key check failed/);

      // Verify schema_migrations did NOT commit version 3
      const verify = new DatabaseSync(fkDbPath);
      const versions = (
        verify.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{
          version: number;
        }>
      ).map((r) => r.version);
      verify.close();
      assert.deepEqual(versions, [1, 2]);
    } finally {
      rmSync(fkDir, { recursive: true, force: true });
    }
  });

  it("drops Moonraker apiKey when baseUrl changes, destroys leaked MJPEG sockets, prevents AdapterRegistry resurrection, isolates post-auth rate limits, preserves account lockouts against LRU eviction, and prunes old G-code files", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-sec-p1p2-"));
    const receivedKeysA: Array<string | undefined> = [];
    const receivedKeysB: Array<string | undefined> = [];
    let mjpegUpstreamClosed = false;

    const serverA = http.createServer((req, res) => {
      receivedKeysA.push(req.headers["x-api-key"] as string | undefined);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          result: { status: { print_stats: { state: "standby" } } },
        }),
      );
    });
    const serverB = http.createServer((req, res) => {
      receivedKeysB.push(req.headers["x-api-key"] as string | undefined);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          result: { status: { print_stats: { state: "standby" } } },
        }),
      );
    });
    const mjpegServer = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "multipart/x-mixed-replace; boundary=frame",
      });
      res.write("--frame\r\nContent-Type: image/jpeg\r\n\r\nfakejpeg");
      const timer = setInterval(() => {
        if (!res.destroyed) {
          res.write("--frame\r\nContent-Type: image/jpeg\r\n\r\nfakejpeg");
        }
      }, 40);
      res.on("close", () => {
        clearInterval(timer);
        mjpegUpstreamClosed = true;
      });
    });

    await Promise.all([
      new Promise<void>((r) => serverA.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => serverB.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => mjpegServer.listen(0, "127.0.0.1", () => r())),
    ]);

    const portA = (serverA.address() as { port: number }).port;
    const portB = (serverB.address() as { port: number }).port;
    const portCam = (mjpegServer.address() as { port: number }).port;

    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: path.join(tempDir, "gcodes"),
        LAPIN_ADMIN_USERNAME: "master",
        LAPIN_ADMIN_PASSWORD: "MasterStrongPassword123!",
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_LOGIN_RATE_LIMIT_MAX: "5",
      }),
    );

    try {
      const loginRes = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "master", password: "MasterStrongPassword123!" },
      });
      assert.equal(loginRes.statusCode, 200);
      const cookie = (loginRes.headers["set-cookie"] as string).split(";")[0]!;

      // 1. Moonraker apiKey preserved on same baseUrl, DROPPED if baseUrl changes
      const createRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers",
        headers: { cookie },
        payload: {
          name: "K1 Key Guard",
          model: "Creality K1 Max",
          bedX: 300,
          bedY: 300,
          bedZ: 300,
          maxNozzleTemp: 300,
          maxBedTemp: 100,
          connectionConfig: {
            type: "moonraker",
            baseUrl: `http://127.0.0.1:${portA}`,
            apiKey: "super-secret-moonraker-key",
            minFreeStorageMb: 500,
          },
          cameraUrl: `http://127.0.0.1:${portCam}/stream`,
        },
      });
      assert.equal(createRes.statusCode, 201);
      const printerId = (createRes.json() as { printer: { id: string } }).printer.id;

      // Same baseUrl edit (only minFreeStorageMb changes) MUST preserve apiKey
      const sameOriginPatch = await ctx.app.inject({
        method: "PATCH",
        url: `/api/printers/${printerId}`,
        headers: { cookie },
        payload: {
          connectionConfig: {
            type: "moonraker",
            baseUrl: `http://127.0.0.1:${portA}`,
            minFreeStorageMb: 600,
          },
        },
      });
      assert.equal(sameOriginPatch.statusCode, 200);
      await ctx.app.inject({
        method: "GET",
        url: `/api/printers/${printerId}`,
        headers: { cookie },
      });
      assert.ok(
        receivedKeysA.includes("super-secret-moonraker-key"),
        "apiKey must be preserved when baseUrl does not change",
      );

      // Changing baseUrl to serverB (omitting apiKey) MUST NOT leak apiKey to serverB!
      const changedOriginPatch = await ctx.app.inject({
        method: "PATCH",
        url: `/api/printers/${printerId}`,
        headers: { cookie },
        payload: {
          connectionConfig: {
            type: "moonraker",
            baseUrl: `http://127.0.0.1:${portB}`,
            minFreeStorageMb: 600,
          },
        },
      });
      assert.equal(changedOriginPatch.statusCode, 200);
      await ctx.app.inject({
        method: "GET",
        url: `/api/printers/${printerId}`,
        headers: { cookie },
      });
      assert.ok(receivedKeysB.length >= 1, "expected request to serverB");
      assert.equal(
        receivedKeysB.some((k) => k !== undefined),
        false,
        "Moonraker apiKey leaked to new baseUrl!",
      );

      // 1b. POST /api/printers/:id/reset on an adapter without resetError MUST return 400
      // and NOT audit error_cleared; MoonrakerAdapter now implements resetError() and succeeds.
      const cachedMoonraker = ctx.registry.get(printerId) as
        | { resetError?: () => Promise<void> }
        | undefined;
      assert.ok(cachedMoonraker && typeof cachedMoonraker.resetError === "function");
      const savedReset = cachedMoonraker.resetError;
      Object.defineProperty(cachedMoonraker, "resetError", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      try {
        const unsupportedResetRes = await ctx.app.inject({
          method: "POST",
          url: `/api/printers/${printerId}/reset`,
          headers: { cookie },
        });
        assert.equal(unsupportedResetRes.statusCode, 400);
        assert.equal(unsupportedResetRes.json().error.code, "VALIDATION_ERROR");
        const auditAfterUnsupported = ctx.services.printers.getAuditLog(
          printerId,
          20,
          "master_admin",
        );
        assert.equal(
          auditAfterUnsupported.some((e) => e.action === "printer.error_cleared"),
          false,
        );
      } finally {
        Object.defineProperty(cachedMoonraker, "resetError", {
          value: savedReset,
          configurable: true,
          writable: true,
        });
      }

      const moonrakerResetRes = await ctx.app.inject({
        method: "POST",
        url: `/api/printers/${printerId}/reset`,
        headers: { cookie },
      });
      assert.equal(moonrakerResetRes.statusCode, 200);
      const moonrakerAudit = ctx.services.printers.getAuditLog(
        printerId,
        20,
        "master_admin",
      );
      assert.equal(
        moonrakerAudit.some((e) => e.action === "printer.error_cleared"),
        true,
      );

      // 2. Camera proxy MUST destroy upstream socket immediately on unsupported MJPEG stream
      const camRes = await ctx.app.inject({
        method: "GET",
        url: `/api/printers/${printerId}/camera/snapshot`,
        headers: { cookie },
      });
      assert.equal(camRes.statusCode, 502);
      const waitDeadline = Date.now() + 1000;
      while (!mjpegUpstreamClosed && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(
        mjpegUpstreamClosed,
        true,
        "CameraProxyService leaked open MJPEG upstream socket",
      );

      // 3. AdapterRegistry MUST NOT resurrect deleted printer from stale profile
      const staleProfile = ctx.services.printers.requirePrinter(printerId);
      const delPrinterRes = await ctx.app.inject({
        method: "DELETE",
        url: `/api/printers/${printerId}`,
        headers: { cookie },
      });
      assert.equal(delPrinterRes.statusCode, 204);
      assert.throws(
        () => ctx.registry.getOrCreate(staleProfile),
        /PRINTER_NOT_FOUND/,
      );
      assert.equal(ctx.registry.get(printerId), undefined);

      // 4. Shared-NAT unauthenticated 401 floods MUST NOT exhaust authenticated user rate limits
      for (let i = 0; i < 35; i += 1) {
        const unauth = await ctx.app.inject({
          method: "POST",
          url: "/api/printers/mock-k1-max/validate",
          remoteAddress: "10.20.30.40",
        });
        assert.equal(unauth.statusCode, 401);
      }
      const authAfterFlood = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/validate",
        headers: { cookie },
        remoteAddress: "10.20.30.40",
      });
      // Reaches handler (406 missing multipart Content-Type from @fastify/multipart) rather than 429 RATE_LIMITED!
      assert.equal(authAfterFlood.statusCode, 406);
      assert.equal(
        (authAfterFlood.json() as { error: { code: string } }).error.code,
        "VALIDATION_ERROR",
      );

      // 5. Unknown-username flood (>1000 keys) MUST NOT evict real account lockout
      for (let i = 0; i < 10; i += 1) {
        await assert.rejects(
          () =>
            ctx.services.auth.login({
              username: "master",
              password: "wrong-password-123",
            }),
          /INVALID_CREDENTIALS/,
        );
      }
      await assert.rejects(
        () =>
          ctx.services.auth.login({
            username: "master",
            password: "MasterStrongPassword123!",
          }),
        /RATE_LIMITED/,
      );
      // Flood > 1000 nonexistent usernames (direct tracker saturation test via authService)
      const internalAuth = ctx.services.auth as unknown as {
        recordFailedAttempt: (
          tracker: Map<string, number[]>,
          key: string,
          isKnown: boolean,
        ) => void;
        failedUnknownLoginAttempts: Map<string, number[]>;
      };
      for (let i = 0; i < 1050; i += 1) {
        internalAuth.recordFailedAttempt(
          internalAuth.failedUnknownLoginAttempts,
          `ghost_user_${i}`,
          false,
        );
      }
      await assert.rejects(
        () =>
          ctx.services.auth.login({
            username: "master",
            password: "MasterStrongPassword123!",
          }),
        /RATE_LIMITED/,
      );

      // 6. Terminal-state guard: delayed handleAdapterJobFailed MUST NOT overwrite a canceled job or clear_confirmed bed
      await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        headers: { cookie },
        payload: { mode: "local", confirmedTwice: true },
      });
      const sampleGcode = readFileSync(path.join(FIXTURES_DIR, "k1-max-orca.gcode"));
      const boundary = "----LapinSecGuardBoundary";
      const mpBody = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="k1.gcode"\r\nContent-Type: text/plain\r\n\r\n`,
        ),
        sampleGcode,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const startRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/print",
        headers: {
          cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: mpBody,
      });
      assert.equal(startRes.statusCode, 201);
      const jobId = (startRes.json() as { job: { id: string } }).job.id;

      const cancelRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/cancel",
        headers: { cookie },
      });
      assert.equal(cancelRes.statusCode, 200);

      // Re-confirm bed for next print, then simulate stale delayed adapter failure for old jobId
      await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/bed/confirm",
        headers: { cookie },
        payload: { mode: "local", confirmedTwice: true },
      });
      ctx.services.prints.handleAdapterJobFailed(
        "mock-k1-max",
        jobId,
        "stale_delayed_event",
      );
      const jobRow = ctx.services.prints
        .listJobs(10, "mock-k1-max")
        .find((j) => j.id === jobId);
      assert.equal(jobRow?.state, "canceled");
      assert.equal(
        ctx.services.printers.requirePrinter("mock-k1-max").bedState,
        "clear_confirmed",
      );

      // 7. GcodeStore absolute path + pruneOldGcodeFiles removes excess old files while keeping protected SHA
      const gcodeDir = path.join(tempDir, "gcodes");
      const filesBefore = readdirSync(gcodeDir).filter((f) => f.endsWith(".gcode"));
      assert.ok(filesBefore.length >= 1);
      const protectedSha = filesBefore[0]!.replace(/\.gcode$/, "");
      for (let i = 0; i < 30; i += 1) {
        const fakeSha = i.toString(16).padStart(64, "0");
        writeFileSync(path.join(gcodeDir, `${fakeSha}.gcode`), "G28\nM84\n");
      }
      const pruned = await ctx.services.prints.pruneStoredGcodeFiles();
      assert.ok(pruned >= 5, `expected old .gcode files to be pruned, got ${pruned}`);
      assert.equal(existsSync(path.join(gcodeDir, `${protectedSha}.gcode`)), true);

      // 8. DNS pinning preserves dual-stack resolvedAddresses (IPv6 + IPv4 fallback for localhost/*.local)
      const { createPinnedLookup } = await import("../../dist/core/upstream-network.js");
      const dualLookup = createPinnedLookup({
        url: new URL("http://localhost:8080/snap"),
        resolvedAddress: "::1",
        family: 6,
        resolvedAddresses: [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ],
      });
      const allResolved = await new Promise<Array<{ address: string; family: number }>>(
        (resolve, reject) => {
          (
            dualLookup as unknown as (
              host: string,
              opts: { all: true },
              cb: (err: Error | null, res: Array<{ address: string; family: number }>) => void,
            ) => void
          )("localhost", { all: true }, (err, res) => (err ? reject(err) : resolve(res)));
        },
      );
      assert.equal(allResolved.length, 2);
      assert.deepEqual(
        allResolved.map((e) => e.address),
        ["::1", "127.0.0.1"],
      );
      const ipv4Only = await new Promise<{ address: string; family: number }>(
        (resolve, reject) => {
          (
            dualLookup as unknown as (
              host: string,
              opts: { family: 4 },
              cb: (err: Error | null, addr: string, fam: number) => void,
            ) => void
          )("localhost", { family: 4 }, (err, addr, fam) =>
            err ? reject(err) : resolve({ address: addr, family: fam }),
          );
        },
      );
      assert.deepEqual(ipv4Only, { address: "127.0.0.1", family: 4 });
    } finally {
      await ctx.close();
      await Promise.all([
        new Promise<void>((r) => serverA.close(() => r())),
        new Promise<void>((r) => serverB.close(() => r())),
        new Promise<void>((r) => mjpegServer.close(() => r())),
      ]);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("T09-01: enforces global scrypt semaphore across changeMyPassword hashPassword, createUser, and updateUser", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-t09-01-scrypt-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_ADMIN_USERNAME: "master",
        LAPIN_ADMIN_PASSWORD: "MasterStrongPassword123!",
      }),
    );

    try {
      const login = await ctx.services.auth.login({
        username: "master",
        password: "MasterStrongPassword123!",
      });
      const masterActor = login.user;
      const member = await ctx.services.auth.createUser(masterActor, {
        username: "member1",
        displayName: "Member One",
        password: "MemberPassword123!",
        role: "member",
      });

      const internalAuth = ctx.services.auth as unknown as {
        activeScryptOps: number;
        sessionsRepo: {
          findValidSession: (...args: unknown[]) => unknown;
        };
      };

      // 1. When activeScryptOps is saturated (8), createUser and password-updating updateUser
      // MUST fail closed with 429 RATE_LIMITED, while non-password updateUser still succeeds.
      internalAuth.activeScryptOps = 8;
      await assert.rejects(
        () =>
          ctx.services.auth.createUser(masterActor, {
            username: "blocked-user",
            displayName: "Blocked User",
            password: "StrongPassword123!",
            role: "member",
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 429 &&
          err.code === "RATE_LIMITED",
      );

      await assert.rejects(
        () =>
          ctx.services.auth.updateUser(masterActor, member.id, {
            password: "UpdatedStrongPassword123!",
          }),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 429 &&
          err.code === "RATE_LIMITED",
      );

      // Non-password metadata update must NOT be blocked by scrypt saturation
      const renamed = await ctx.services.auth.updateUser(masterActor, member.id, {
        displayName: "Member One Updated",
      });
      assert.equal(renamed.displayName, "Member One Updated");
      assert.equal(internalAuth.activeScryptOps, 8);
      internalAuth.activeScryptOps = 0;

      // 2. changeMyPassword MUST keep activeScryptOps held across hashPassword(newPassword)
      // and release it right BEFORE the SQLite transaction (findValidSession runs synchronously
      // in the same microtask right after activeScryptOps drops back to 0).
      const origFindValid = internalAuth.sessionsRepo.findValidSession.bind(
        internalAuth.sessionsRepo,
      );
      let scryptBacking = internalAuth.activeScryptOps;
      let findValidCalled = false;
      let scryptAtTransactionStart = -1;
      let findValidHadRunOnReleaseMicrotask: boolean | null = null;

      Object.defineProperty(internalAuth, "activeScryptOps", {
        configurable: true,
        get: () => scryptBacking,
        set: (next: number) => {
          const prev = scryptBacking;
          scryptBacking = next;
          if (prev > 0 && next === 0) {
            queueMicrotask(() => {
              findValidHadRunOnReleaseMicrotask = findValidCalled;
            });
          }
        },
      });
      internalAuth.sessionsRepo.findValidSession = (...args: unknown[]) => {
        findValidCalled = true;
        scryptAtTransactionStart = scryptBacking;
        return origFindValid(...args);
      };

      try {
        const { hashSessionToken } = await import("../../dist/auth/session.js");
        const tokenHash = hashSessionToken(login.token);
        await ctx.services.auth.changeMyPassword(masterActor, tokenHash, {
          currentPassword: "MasterStrongPassword123!",
          newPassword: "MasterNewPassword456!",
        });
      } finally {
        internalAuth.sessionsRepo.findValidSession = origFindValid;
        Object.defineProperty(internalAuth, "activeScryptOps", {
          configurable: true,
          writable: true,
          value: scryptBacking,
        });
      }

      assert.equal(
        findValidHadRunOnReleaseMicrotask,
        true,
        "changeMyPassword released activeScryptOps BEFORE hashPassword(newPassword) completed!",
      );
      assert.equal(
        scryptAtTransactionStart,
        0,
        "changeMyPassword must release activeScryptOps before entering the SQLite transaction",
      );
      assert.equal(internalAuth.activeScryptOps, 0);
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("I05: revalidates sessionTokenHash inside SQLite transaction after async scrypt/multipart in createUser, updateUser, and uploadMyAvatar", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-i05-session-reval-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_COOKIE_SECURE: "false",
        LAPIN_LOGIN_RATE_LIMIT_MAX: "50",
        LAPIN_ADMIN_USERNAME: "master",
        LAPIN_ADMIN_PASSWORD: "MasterStrongPassword123!",
      }),
    );

    try {
      // Login #1 for createUser revocation test
      const login1 = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "master", password: "MasterStrongPassword123!" },
      });
      assert.equal(login1.statusCode, 200);
      const cookie1 = extractSessionCookie(login1.headers["set-cookie"]);

      const targetMemberRes = await ctx.app.inject({
        method: "POST",
        url: "/api/users",
        headers: { cookie: cookie1 },
        payload: {
          username: "target-user",
          displayName: "Original Target",
          password: "TargetPassword123!",
          role: "member",
        },
      });
      assert.equal(targetMemberRes.statusCode, 201);
      const targetUserId = (targetMemberRes.json() as { user: { id: string } }).user.id;

      // Hook AuthService.hashPasswordBounded so we can revoke the caller session mid-scrypt
      const internalAuth = ctx.services.auth as unknown as {
        hashPasswordBounded: (password: string) => Promise<string>;
      };
      const origHashBounded = internalAuth.hashPasswordBounded.bind(ctx.services.auth);

      const installHashGate = () => {
        let onEntered!: () => void;
        const entered = new Promise<void>((r) => {
          onEntered = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        internalAuth.hashPasswordBounded = async (pw: string) => {
          const hashed = await origHashBounded(pw);
          onEntered();
          await gate;
          return hashed;
        };
        return { entered, release };
      };

      // 1. POST /api/users: revoke session via password rotation (keeps user active & master_admin) mid-scrypt -> MUST return 401 and NOT insert user
      const gate1 = installHashGate();
      const createPromise = ctx.app.inject({
        method: "POST",
        url: "/api/users",
        headers: { cookie: cookie1 },
        payload: {
          username: "ghost-created",
          displayName: "Ghost User",
          password: "GhostPassword123!",
          role: "member",
        },
      });
      await gate1.entered;
      internalAuth.hashPasswordBounded = origHashBounded;

      const rotateRes = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/me/password",
        headers: { cookie: cookie1 },
        payload: {
          currentPassword: "MasterStrongPassword123!",
          newPassword: "MasterRotatedPassword456!",
        },
      });
      assert.equal(rotateRes.statusCode, 200);
      const cookie2 = extractSessionCookie(rotateRes.headers["set-cookie"]);

      gate1.release();
      const createRes = await createPromise;
      assert.equal(createRes.statusCode, 401);
      assert.equal(createRes.json().error.code, "UNAUTHORIZED");

      const listAfterCreate = await ctx.app.inject({
        method: "GET",
        url: "/api/users",
        headers: { cookie: cookie2 },
      });
      const usernames = (
        listAfterCreate.json().users as Array<{ username: string }>
      ).map((u) => u.username);
      assert.equal(
        usernames.includes("ghost-created"),
        false,
        "Revoked session MUST NOT persist a newly created user after scrypt",
      );

      // 2. PATCH /api/users/:id (with password reset): revoke session via logout mid-scrypt -> MUST return 401 and leave target unchanged
      const gate2 = installHashGate();
      const updatePromise = ctx.app.inject({
        method: "PATCH",
        url: `/api/users/${targetUserId}`,
        headers: { cookie: cookie2 },
        payload: {
          displayName: "Tampered Target",
          password: "HijackedPassword999!",
        },
      });
      await gate2.entered;
      internalAuth.hashPasswordBounded = origHashBounded;

      const logoutRes = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/logout",
        headers: { cookie: cookie2 },
      });
      assert.equal(logoutRes.statusCode, 200);

      gate2.release();
      const updateRes = await updatePromise;
      assert.equal(updateRes.statusCode, 401);
      assert.equal(updateRes.json().error.code, "UNAUTHORIZED");

      // Confirm target user displayName and password were NOT altered
      const targetLoginRes = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "target-user", password: "TargetPassword123!" },
      });
      assert.equal(targetLoginRes.statusCode, 200);
      assert.equal(
        (targetLoginRes.json() as { user: { displayName: string } }).user.displayName,
        "Original Target",
      );

      // 3. PUT /api/auth/me/avatar: revoke session mid-multipart upload over real HTTP -> MUST return 401 and NOT persist avatar
      const targetCookie = extractSessionCookie(targetLoginRes.headers["set-cookie"]);
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const baseUrl = new URL(address);
      const boundary = "----LapinI05AvatarBoundary";
      const partHeader = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="avatar.png"\r\n` +
          `Content-Type: image/png\r\n\r\n`,
        "utf8",
      );
      const partFooter = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");

      const avatarStatus = await new Promise<{ statusCode: number; body: string }>(
        (resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port: Number(baseUrl.port),
              path: "/api/auth/me/avatar",
              method: "PUT",
              headers: {
                cookie: targetCookie,
                origin: baseUrl.origin,
                "content-type": `multipart/form-data; boundary=${boundary}`,
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => {
                resolve({
                  statusCode: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                });
              });
            },
          );
          req.on("error", reject);

          // Send multipart headers + first 8 bytes of PNG so requireAuth passes and stream reading begins
          req.write(partHeader);
          req.write(PNG_1X1.subarray(0, 8));

          setTimeout(async () => {
            try {
              // Revoke target session while multipart body is still streaming
              const out = await ctx.app.inject({
                method: "POST",
                url: "/api/auth/logout",
                headers: { cookie: targetCookie },
              });
              assert.equal(out.statusCode, 200);
              req.write(PNG_1X1.subarray(8));
              req.end(partFooter);
            } catch (err) {
              req.destroy(err instanceof Error ? err : new Error(String(err)));
            }
          }, 60);
        },
      );

      assert.equal(avatarStatus.statusCode, 401);
      assert.equal(
        (JSON.parse(avatarStatus.body) as { error: { code: string } }).error.code,
        "UNAUTHORIZED",
      );

      // Re-login as master and verify NO avatar was stored for targetUserId
      const masterRelogin = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "master", password: "MasterRotatedPassword456!" },
      });
      assert.equal(masterRelogin.statusCode, 200);
      const masterCookie = extractSessionCookie(masterRelogin.headers["set-cookie"]);
      const avatarCheck = await ctx.app.inject({
        method: "GET",
        url: `/api/users/${targetUserId}/avatar`,
        headers: { cookie: masterCookie },
      });
      assert.equal(avatarCheck.statusCode, 404);
      assert.equal(avatarCheck.json().error.code, "AVATAR_NOT_FOUND");
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("I11: bounds concurrent validateUpload calls (429), configures Fastify defensive timeouts, and times out stalled G-code and avatar streams releasing slots", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-i11-upload-bounds-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_COOKIE_SECURE: "false",
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "AdminStrongPassword123!",
      }),
      {
        uploadChunkIdleTimeoutMs: 120,
        avatarUploadTimeoutMs: 120,
      },
    );

    try {
      // 1. Defensive Fastify HTTP server timeouts must be non-zero and 150 MB-upload compatible
      assert.ok(ctx.app.server.headersTimeout > 0);
      assert.ok(ctx.app.server.keepAliveTimeout > 0);
      assert.ok(
        ctx.app.server.headersTimeout > ctx.app.server.keepAliveTimeout,
        "headersTimeout must exceed keepAliveTimeout",
      );
      assert.ok(
        ctx.app.server.requestTimeout >= 5 * 60 * 1000,
        "requestTimeout must be finite and compatible with large 150 MB uploads",
      );
      assert.equal(
        ctx.app.server.timeout,
        0,
        "server.timeout must remain 0 so long POST /print (Moonraker upload) and POST /resume (Marlin reheat) responses are not destroyed",
      );

      const login = await ctx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "AdminStrongPassword123!" },
      });
      assert.equal(login.statusCode, 200);
      const cookie = extractSessionCookie(login.headers["set-cookie"]);

      const validGcode =
        "; printer_model = Creality K1 Max\nG28\nG90\nG1 X40 Y40 Z0.2 E1.0 F1500\nM84\n";

      // 2. Saturate all 4 validateUpload slots -> 5th concurrent /validate MUST fail immediately with 429 RATE_LIMITED
      const streams = [
        new PassThrough(),
        new PassThrough(),
        new PassThrough(),
        new PassThrough(),
      ];
      const inFlight = streams.map((s, idx) =>
        ctx.services.prints.validateUpload("mock-k1-max", `part-${idx}.gcode`, s),
      );
      for (const s of streams) {
        s.write("; printer_model = Creality K1 Max\nG28\n");
      }

      // 5th concurrent call via service
      const fifthStream = new PassThrough();
      await assert.rejects(
        () => ctx.services.prints.validateUpload("mock-k1-max", "fifth.gcode", fifthStream),
        (err: unknown) =>
          err instanceof AppError &&
          err.statusCode === 429 &&
          err.code === "RATE_LIMITED",
      );
      assert.equal(fifthStream.destroyed, true);

      // 5th concurrent call via HTTP POST /api/printers/:id/validate
      const boundary = "----LapinI11ValidateBoundary";
      const mpBody = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="fifth-http.gcode"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n` +
          validGcode +
          `\r\n--${boundary}--\r\n`,
        "utf8",
      );
      const fifthHttp = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/validate",
        headers: {
          cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: mpBody,
      });
      assert.equal(fifthHttp.statusCode, 429);
      assert.equal(fifthHttp.json().error.code, "RATE_LIMITED");

      // 3. Leave the 4 streams stalled without sending more bytes -> ALL 4 MUST time out (408) and release slots!
      const settled = await Promise.allSettled(inFlight);
      for (const res of settled) {
        assert.equal(res.status, "rejected");
        assert.ok(res.reason instanceof AppError);
        assert.equal(res.reason.statusCode, 408);
      }

      // After stalled streams time out, slots are released and a normal /validate returns 200 OK
      const recoveredHttp = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/validate",
        headers: {
          cookie,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        payload: mpBody,
      });
      assert.equal(recoveredHttp.statusCode, 200);
      assert.equal(recoveredHttp.json().validation.ok, true);

      // 4. Stalled persist:true stream in GcodeStore times out with 408 and leaves zero temp files behind
      const store = new GcodeStore(tempDir, 1024 * 1024, 100);
      const stalledPersist = new PassThrough();
      stalledPersist.write("G28\n");
      await assert.rejects(
        () => store.ingestStream(stalledPersist, { persist: true }),
        (err: unknown) => err instanceof AppError && err.statusCode === 408,
      );
      assert.equal(
        readdirSync(tempDir).filter((f) => f.startsWith(".tmp-")).length,
        0,
        "Timed-out persist stream must clean up temporary .tmp-*.gcode files",
      );

      // 5. Stalled PUT /api/auth/me/avatar over real HTTP times out with 408 instead of hanging forever
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const baseUrl = new URL(address);
      const avatarBoundary = "----LapinI11AvatarTimeout";
      const avatarResp = await new Promise<{ statusCode: number; connection: string | undefined }>((resolve) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: Number(baseUrl.port),
            path: "/api/auth/me/avatar",
            method: "PUT",
            headers: {
              cookie,
              origin: baseUrl.origin,
              "content-type": `multipart/form-data; boundary=${avatarBoundary}`,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              req.destroy();
              resolve({
                statusCode: res.statusCode ?? 0,
                connection: res.headers.connection,
              });
            });
          },
        );
        req.on("error", () => {
          // Socket may reset after 408 response is flushed while client body is still open
        });
        req.write(
          `--${avatarBoundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="stalled.png"\r\n` +
            `Content-Type: image/png\r\n\r\n`,
        );
        req.write(PNG_1X1.subarray(0, 8));
        // Intentionally never finish sending the avatar body
      });
      assert.equal(avatarResp.statusCode, 408);
      assert.equal(avatarResp.connection, "close");

      // 6. POST /api/printers/:id/validate that sends multipart HTTP headers but never sends any body
      // MUST time out with 408 + Connection: close via multipart part deadline
      const emptyBodyResp = await new Promise<{ statusCode: number; connection: string | undefined }>((resolve) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: Number(baseUrl.port),
            path: "/api/printers/mock-k1-max/validate",
            method: "POST",
            headers: {
              cookie,
              origin: baseUrl.origin,
              "content-type": `multipart/form-data; boundary=${boundary}`,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              req.destroy();
              resolve({
                statusCode: res.statusCode ?? 0,
                connection: res.headers.connection,
              });
            });
          },
        );
        req.on("error", () => {
          // Socket may reset after 408 response is flushed while client body is still open
        });
        req.flushHeaders();
        // Intentionally never send multipart part headers or file bytes
      });
      assert.equal(emptyBodyResp.statusCode, 408);
      assert.equal(emptyBodyResp.connection, "close");

      // 7. 429 RATE_LIMITED on an incomplete streaming multipart upload MUST return Connection: close
      // so the keep-alive TCP socket is closed cleanly rather than hanging subsequent requests.
      const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const holdStreams = [
        new PassThrough(),
        new PassThrough(),
        new PassThrough(),
        new PassThrough(),
      ];
      const holdPromises = holdStreams.map((s, idx) =>
        ctx.services.prints.validateUpload("mock-k1-max", `hold-${idx}.gcode`, s),
      );
      try {
        const rateLimitedHttp = await new Promise<{
          statusCode: number;
          connection: string | undefined;
        }>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port: Number(baseUrl.port),
              path: "/api/printers/mock-k1-max/validate",
              method: "POST",
              agent: keepAliveAgent,
              headers: {
                cookie,
                origin: baseUrl.origin,
                "content-type": `multipart/form-data; boundary=${boundary}`,
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => {
                req.destroy();
                resolve({
                  statusCode: res.statusCode ?? 0,
                  connection: res.headers.connection,
                });
              });
            },
          );
          req.on("error", () => {});
          req.write(
            `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="file"; filename="stream-429.gcode"\r\n` +
              `Content-Type: application/octet-stream\r\n\r\n` +
              "G28\n",
          );
          // Leave body open so request.raw.complete === false when 429 is sent
          setTimeout(() => reject(new Error("Timed out waiting for 429 response")), 3000).unref();
        });
        assert.equal(rateLimitedHttp.statusCode, 429);
        assert.equal(rateLimitedHttp.connection, "close");
      } finally {
        for (const s of holdStreams) {
          s.end(validGcode);
        }
        await Promise.allSettled(holdPromises);
        keepAliveAgent.destroy();
      }
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
