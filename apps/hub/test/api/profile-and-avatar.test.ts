import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createHubApp, loadHubConfig } from "../../dist/index.js";
import type { HubAppContext } from "../../dist/app.js";
import {
  MAX_AVATAR_BYTES,
  validateAvatarImage,
} from "../../dist/core/avatar-image.js";

function buildPngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function buildMinimalPng(
  width = 16,
  height = 16,
  options: { includeIdat?: boolean; includeActl?: boolean } = {},
): Buffer {
  const { includeIdat = true, includeActl = false } = options;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const parts: Buffer[] = [sig, buildPngChunk("IHDR", ihdrData)];
  if (includeActl) {
    const actlData = Buffer.alloc(8);
    actlData.writeUInt32BE(2, 0);
    parts.push(buildPngChunk("acTL", actlData));
  }
  if (includeIdat) {
    parts.push(buildPngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x03, 0x00])));
  }
  parts.push(
    Buffer.from([
      0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]),
  );
  return Buffer.concat(parts);
}

function buildMinimalJpeg(
  width = 32,
  height = 32,
  options: { includeSos?: boolean } = {},
): Buffer {
  const { includeSos = true } = options;
  // SOI + SOF0 segment (length 11: precision 8, height, width, 1 component)
  const header = Buffer.alloc(15);
  header[0] = 0xff;
  header[1] = 0xd8;
  header[2] = 0xff;
  header[3] = 0xc0;
  header.writeUInt16BE(11, 4);
  header[6] = 8;
  header.writeUInt16BE(height, 7);
  header.writeUInt16BE(width, 9);
  header[11] = 1;
  header[12] = 1;
  header[13] = 0x11;
  header[14] = 0;

  const sos = includeSos
    ? Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])
    : Buffer.alloc(0);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([header, sos, eoi]);
}

function buildMinimalWebpVp8l(width = 24, height = 24): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x2f;
  const packed = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(packed >>> 0, 21);
  return buf;
}

function buildMinimalWebpVp8x(
  canvasWidth: number,
  canvasHeight: number,
  options: { animated?: boolean; innerWidth?: number; innerHeight?: number } = {},
): Buffer {
  const {
    animated = false,
    innerWidth = canvasWidth,
    innerHeight = canvasHeight,
  } = options;
  const vp8xData = Buffer.alloc(10);
  vp8xData[0] = animated ? 0x02 : 0x00;
  const cw = canvasWidth - 1;
  const ch = canvasHeight - 1;
  vp8xData[4] = cw & 0xff;
  vp8xData[5] = (cw >>> 8) & 0xff;
  vp8xData[6] = (cw >>> 16) & 0xff;
  vp8xData[7] = ch & 0xff;
  vp8xData[8] = (ch >>> 8) & 0xff;
  vp8xData[9] = (ch >>> 16) & 0xff;

  const vp8lData = Buffer.alloc(10);
  vp8lData[0] = 0x2f;
  const packed =
    ((innerWidth - 1) & 0x3fff) | (((innerHeight - 1) & 0x3fff) << 14);
  vp8lData.writeUInt32LE(packed >>> 0, 1);

  const chunks = Buffer.concat([
    Buffer.from("WEBP", "ascii"),
    Buffer.from("VP8X", "ascii"),
    Buffer.from([10, 0, 0, 0]),
    vp8xData,
    Buffer.from("VP8L", "ascii"),
    Buffer.from([10, 0, 0, 0]),
    vp8lData,
  ]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(chunks.byteLength, 4);
  return Buffer.concat([riff, chunks]);
}

function buildMultipartFile(
  filename: string,
  contentType: string,
  content: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = "----LapinAvatarTestBoundary99";
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([head, content, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function extractSessionCookie(setCookie: string | string[] | undefined): string {
  const values = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  const raw = values.find((v) => v.startsWith("lapin_session="));
  assert.ok(raw, "Expected lapin_session Set-Cookie header");
  return raw.split(";")[0]!;
}

describe("Profile & avatar validator (unit + security)", () => {
  it("accepts valid PNG, JPEG, and WebP headers and rejects hostile payloads", () => {
    assert.deepEqual(validateAvatarImage(buildMinimalPng(64, 64)), {
      mimeType: "image/png",
      width: 64,
      height: 64,
    });
    assert.deepEqual(validateAvatarImage(buildMinimalJpeg(128, 96)), {
      mimeType: "image/jpeg",
      width: 128,
      height: 96,
    });
    assert.deepEqual(validateAvatarImage(buildMinimalWebpVp8l(256, 256)), {
      mimeType: "image/webp",
      width: 256,
      height: 256,
    });

    // Empty payload
    assert.throws(
      () => validateAvatarImage(Buffer.alloc(0)),
      (err: { code?: string }) => err.code === "AVATAR_INVALID_FORMAT",
    );

    // SVG XSS payload disguised as image
    assert.throws(
      () =>
        validateAvatarImage(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
        ),
      (err: { code?: string }) => err.code === "AVATAR_INVALID_FORMAT",
    );

    // GIF rejected
    assert.throws(
      () => validateAvatarImage(Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;")),
      (err: { code?: string }) => err.code === "AVATAR_INVALID_FORMAT",
    );

    // Decompression bomb dimensions (> 2048px)
    assert.throws(
      () => validateAvatarImage(buildMinimalPng(4096, 4096)),
      (err: { code?: string }) => err.code === "AVATAR_DIMENSIONS_TOO_LARGE",
    );

    // Truncated PNG (no IDAT) and animated APNG (acTL) rejected
    assert.throws(
      () => validateAvatarImage(buildMinimalPng(64, 64, { includeIdat: false })),
      (err: { code?: string }) => err.code === "AVATAR_INVALID_FORMAT",
    );
    assert.throws(
      () => validateAvatarImage(buildMinimalPng(64, 64, { includeActl: true })),
      (err: { code?: string }) => err.code === "AVATAR_INVALID_FORMAT",
    );

    // Truncated JPEG (no SOS marker) rejected
    assert.throws(
      () => validateAvatarImage(buildMinimalJpeg(64, 64, { includeSos: false })),
      (err: { code?: string }) => err.code === "AVATAR_INVALID_FORMAT",
    );

    // Static VP8X + VP8L accepted, animated VP8X rejected, spoofed inner frame > 2048 rejected
    assert.deepEqual(validateAvatarImage(buildMinimalWebpVp8x(128, 128)), {
      mimeType: "image/webp",
      width: 128,
      height: 128,
    });
    assert.throws(
      () => validateAvatarImage(buildMinimalWebpVp8x(128, 128, { animated: true })),
      (err: { code?: string }) => err.code === "AVATAR_INVALID_FORMAT",
    );
    assert.throws(
      () =>
        validateAvatarImage(
          buildMinimalWebpVp8x(128, 128, { innerWidth: 3000, innerHeight: 3000 }),
        ),
      (err: { code?: string }) => err.code === "AVATAR_DIMENSIONS_TOO_LARGE",
    );

    // Oversized payload (> 512 KB)
    const oversized = Buffer.concat([
      buildMinimalPng(32, 32),
      Buffer.alloc(MAX_AVATAR_BYTES + 64),
    ]);
    assert.throws(
      () => validateAvatarImage(oversized),
      (err: { code?: string }) => err.code === "AVATAR_TOO_LARGE",
    );
  });
});

describe("Profile, password rotation, and avatar API", () => {
  let ctx: HubAppContext;
  let tempDir: string;
  let adminCookie: string;
  let memberId: string;
  let memberCookie1: string;
  let memberCookie2: string;
  let otherMemberCookie: string;

  before(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-profile-test-"));
    const cfg = loadHubConfig({
      LAPIN_DB_PATH: ":memory:",
      LAPIN_GCODE_DIR: tempDir,
      LAPIN_ADMIN_USERNAME: "master",
      LAPIN_ADMIN_PASSWORD: "master-strong-password-1",
      LAPIN_LOGIN_RATE_LIMIT_MAX: "50",
    });
    ctx = await createHubApp(cfg);

    const adminLogin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "master", password: "master-strong-password-1" },
    });
    adminCookie = extractSessionCookie(adminLogin.headers["set-cookie"]);

    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: adminCookie },
      payload: {
        username: "member.profile",
        displayName: "Original Name",
        password: "initial-password-123",
        role: "member",
      },
    });
    assert.equal(created.statusCode, 201);
    memberId = created.json().user.id;
    assert.equal(created.json().user.avatarUpdatedAt, null);

    // Log in from two independent sessions (simulating two devices)
    const login1 = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "member.profile", password: "initial-password-123" },
    });
    memberCookie1 = extractSessionCookie(login1.headers["set-cookie"]);

    const login2 = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "member.profile", password: "initial-password-123" },
    });
    memberCookie2 = extractSessionCookie(login2.headers["set-cookie"]);

    // Second regular member to verify IDOR prevention on GET /api/users/:id/avatar
    const createdOther = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: adminCookie },
      payload: {
        username: "member.other",
        displayName: "Other Member",
        password: "other-password-123",
        role: "member",
      },
    });
    assert.equal(createdOther.statusCode, 201);
    const otherLogin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "member.other", password: "other-password-123" },
    });
    otherMemberCookie = extractSessionCookie(otherLogin.headers["set-cookie"]);
  });

  after(async () => {
    await ctx.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("allows members to update displayName without escalating role or active flags", async () => {
    const res = await ctx.app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { cookie: memberCookie1 },
      payload: {
        displayName: "  Maria Silva  ",
        role: "master_admin",
        active: false,
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().user.displayName, "Maria Silva");
    assert.equal(res.json().user.role, "member");
    assert.equal(res.json().user.active, true);

    // Blank displayName rejected with 400
    const badRes = await ctx.app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { cookie: memberCookie1 },
      payload: { displayName: "   " },
    });
    assert.equal(badRes.statusCode, 400);
    assert.equal(badRes.json().error.code, "VALIDATION_ERROR");
  });

  it("handles avatar upload, hardened serving, deletion, and hostile inputs", async () => {
    // Unauthenticated avatar fetch blocked
    const unauth = await ctx.app.inject({
      method: "GET",
      url: `/api/users/${memberId}/avatar`,
    });
    assert.equal(unauth.statusCode, 401);

    // Missing avatar returns 404 AVATAR_NOT_FOUND
    const notFound = await ctx.app.inject({
      method: "GET",
      url: `/api/users/${memberId}/avatar`,
      headers: { cookie: memberCookie1 },
    });
    assert.equal(notFound.statusCode, 404);
    assert.equal(notFound.json().error.code, "AVATAR_NOT_FOUND");

    // Hostile SVG disguised with .png filename and image/png MIME rejected
    const svgPart = buildMultipartFile(
      "avatar.png",
      "image/png",
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    );
    const svgRes = await ctx.app.inject({
      method: "PUT",
      url: "/api/auth/me/avatar",
      headers: { cookie: memberCookie1, "content-type": svgPart.contentType },
      payload: svgPart.body,
    });
    assert.equal(svgRes.statusCode, 400);
    assert.equal(svgRes.json().error.code, "AVATAR_INVALID_FORMAT");

    // Oversized > 512 KB upload rejected with 413 AVATAR_TOO_LARGE
    const hugePng = Buffer.concat([
      buildMinimalPng(64, 64),
      Buffer.alloc(MAX_AVATAR_BYTES + 1024),
    ]);
    const hugePart = buildMultipartFile("huge.png", "image/png", hugePng);
    const hugeRes = await ctx.app.inject({
      method: "PUT",
      url: "/api/auth/me/avatar",
      headers: { cookie: memberCookie1, "content-type": hugePart.contentType },
      payload: hugePart.body,
    });
    assert.equal(hugeRes.statusCode, 413);
    assert.equal(hugeRes.json().error.code, "AVATAR_TOO_LARGE");

    // Valid PNG upload succeeds and serves with strict sandbox headers
    const validPng = buildMinimalPng(128, 128);
    const pngPart = buildMultipartFile("photo.png", "application/octet-stream", validPng);
    const uploadRes = await ctx.app.inject({
      method: "PUT",
      url: "/api/auth/me/avatar",
      headers: { cookie: memberCookie1, "content-type": pngPart.contentType },
      payload: pngPart.body,
    });
    assert.equal(uploadRes.statusCode, 200);
    assert.ok(typeof uploadRes.json().user.avatarUpdatedAt === "string");

    const fetchRes = await ctx.app.inject({
      method: "GET",
      url: `/api/users/${memberId}/avatar`,
      headers: { cookie: adminCookie },
    });
    assert.equal(fetchRes.statusCode, 200);
    assert.equal(fetchRes.headers["content-type"], "image/png");
    assert.equal(fetchRes.headers["x-content-type-options"], "nosniff");
    assert.equal(
      fetchRes.headers["content-security-policy"],
      "default-src 'none'; sandbox",
    );
    assert.equal(fetchRes.headers["cache-control"], "private, no-cache");
    assert.equal(fetchRes.headers["cross-origin-resource-policy"], "same-origin");
    assert.ok(typeof fetchRes.headers.etag === "string");
    assert.deepEqual(fetchRes.rawPayload, validPng);

    // Conditional ETag revalidation returns 304 Not Modified with security headers
    const notModified = await ctx.app.inject({
      method: "GET",
      url: `/api/users/${memberId}/avatar`,
      headers: {
        cookie: memberCookie1,
        "if-none-match": fetchRes.headers.etag,
      },
    });
    assert.equal(notModified.statusCode, 304);
    assert.equal(notModified.rawPayload.byteLength, 0);
    assert.equal(notModified.headers["x-content-type-options"], "nosniff");
    assert.equal(notModified.headers["cross-origin-resource-policy"], "same-origin");

    // IDOR prevention: another regular member cannot fetch a peer's avatar
    const idorRes = await ctx.app.inject({
      method: "GET",
      url: `/api/users/${memberId}/avatar`,
      headers: { cookie: otherMemberCookie },
    });
    assert.equal(idorRes.statusCode, 403);
    assert.equal(idorRes.json().error.code, "FORBIDDEN");

    // Delete avatar clears avatarUpdatedAt and returns 404 afterward
    const delRes = await ctx.app.inject({
      method: "DELETE",
      url: "/api/auth/me/avatar",
      headers: { cookie: memberCookie1 },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().user.avatarUpdatedAt, null);

    const afterDel = await ctx.app.inject({
      method: "GET",
      url: `/api/users/${memberId}/avatar`,
      headers: { cookie: adminCookie },
    });
    assert.equal(afterDel.statusCode, 404);
  });

  it("rotates caller session, revokes other sessions, and rejects wrong current password without logging caller out", async () => {
    // Wrong current password returns 400 CURRENT_PASSWORD_INVALID (keeps session alive)
    const wrongPw = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/me/password",
      headers: { cookie: memberCookie1 },
      payload: {
        currentPassword: "wrong-password",
        newPassword: "new-strong-password-456",
      },
    });
    assert.equal(wrongPw.statusCode, 400);
    assert.equal(wrongPw.json().error.code, "CURRENT_PASSWORD_INVALID");

    // Cross-origin request blocked by CSRF guard
    const crossOrigin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/me/password",
      headers: {
        cookie: memberCookie1,
        origin: "https://evil.example",
        host: "localhost:3000",
      },
      payload: {
        currentPassword: "initial-password-123",
        newPassword: "new-strong-password-456",
      },
    });
    assert.equal(crossOrigin.statusCode, 403);

    // Protocol-mismatched Origin (https Origin against http request) blocked by CSRF guard
    const schemeMismatch = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/me/password",
      headers: {
        cookie: memberCookie1,
        origin: "https://localhost:3000",
        host: "localhost:3000",
      },
      payload: {
        currentPassword: "initial-password-123",
        newPassword: "new-strong-password-456",
      },
    });
    assert.equal(schemeMismatch.statusCode, 403);

    // Valid password change rotates cookie and revokes all prior sessions
    const okChange = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/me/password",
      headers: { cookie: memberCookie1 },
      payload: {
        currentPassword: "initial-password-123",
        newPassword: "new-strong-password-456",
      },
    });
    assert.equal(okChange.statusCode, 200);
    const rotatedCookie = extractSessionCookie(okChange.headers["set-cookie"]);
    assert.notEqual(rotatedCookie, memberCookie1);

    // Non-/api/auth/me 401 must NOT send Set-Cookie deletion (avoids racing a concurrent rotation)
    const stalePrinters = await ctx.app.inject({
      method: "GET",
      url: "/api/printers",
      headers: { cookie: memberCookie1 },
    });
    assert.equal(stalePrinters.statusCode, 401);
    assert.equal(stalePrinters.headers["set-cookie"], undefined);

    // Device 2 session is revoked immediately and /api/auth/me clears the stale cookie
    const dev2Me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: memberCookie2 },
    });
    assert.equal(dev2Me.statusCode, 401);
    assert.match(String(dev2Me.headers["set-cookie"]), /Max-Age=0/);

    // Old device 1 cookie is also dead
    const oldDev1Me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: memberCookie1 },
    });
    assert.equal(oldDev1Me.statusCode, 401);

    // Rotated cookie works seamlessly
    const newDev1Me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: rotatedCookie },
    });
    assert.equal(newDev1Me.statusCode, 200);
    assert.equal(newDev1Me.json().user.displayName, "Maria Silva");

    // Old password rejected, new password accepted
    const oldLogin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "member.profile", password: "initial-password-123" },
    });
    assert.equal(oldLogin.statusCode, 401);

    const newLogin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "member.profile", password: "new-strong-password-456" },
    });
    assert.equal(newLogin.statusCode, 200);

    // Upload avatar again then delete user as master_admin -> CASCADE deletes avatar
    const pngPart = buildMultipartFile("reupload.png", "image/png", buildMinimalPng(32, 32));
    const reup = await ctx.app.inject({
      method: "PUT",
      url: "/api/auth/me/avatar",
      headers: { cookie: rotatedCookie, "content-type": pngPart.contentType },
      payload: pngPart.body,
    });
    assert.equal(reup.statusCode, 200);

    const delUser = await ctx.app.inject({
      method: "DELETE",
      url: `/api/users/${memberId}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(delUser.statusCode, 204);

    const orphanAvatar = await ctx.app.inject({
      method: "GET",
      url: `/api/users/${memberId}/avatar`,
      headers: { cookie: adminCookie },
    });
    assert.equal(orphanAvatar.statusCode, 404);
  });

  it("closes caller WebSocket with 4402 and peer device WebSocket with 4401 on password rotation", async () => {
    const wsTempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-pw-ws-"));
    const wsCtx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: wsTempDir,
        LAPIN_HUB_HOST: "127.0.0.1",
        LAPIN_HUB_PORT: "0",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "ws-rotation-password-1",
      }),
    );

    try {
      const address = await wsCtx.app.listen({ host: "127.0.0.1", port: 0 });
      const parsed = new URL(address);
      const origin = `${parsed.protocol}//${parsed.host}`;
      const wsUrl = `ws://${parsed.host}/api/ws`;

      const loginA = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          username: "admin",
          password: "ws-rotation-password-1",
        }),
      });
      const cookieA = extractSessionCookie(
        loginA.headers.get("set-cookie") ?? undefined,
      );

      const loginB = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          username: "admin",
          password: "ws-rotation-password-1",
        }),
      });
      const cookieB = extractSessionCookie(
        loginB.headers.get("set-cookie") ?? undefined,
      );

      const WsCtor = WebSocket as unknown as new (
        url: string,
        opts: { headers: Record<string, string> },
      ) => WebSocket;

      const wsA = new WsCtor(wsUrl, { headers: { cookie: cookieA, origin } });
      const wsB = new WsCtor(wsUrl, { headers: { cookie: cookieB, origin } });

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          wsA.addEventListener("message", () => resolve(), { once: true });
          wsA.addEventListener("error", () => reject(new Error("wsA failed")), {
            once: true,
          });
        }),
        new Promise<void>((resolve, reject) => {
          wsB.addEventListener("message", () => resolve(), { once: true });
          wsB.addEventListener("error", () => reject(new Error("wsB failed")), {
            once: true,
          });
        }),
      ]);

      const closeA = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("wsA close timeout")), 3000);
        wsA.addEventListener(
          "close",
          (ev) => {
            clearTimeout(timer);
            resolve(ev.code);
          },
          { once: true },
        );
      });
      const closeB = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("wsB close timeout")), 3000);
        wsB.addEventListener(
          "close",
          (ev) => {
            clearTimeout(timer);
            resolve(ev.code);
          },
          { once: true },
        );
      });

      const changeRes = await fetch(`${address}/api/auth/me/password`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieA, origin },
        body: JSON.stringify({
          currentPassword: "ws-rotation-password-1",
          newPassword: "ws-rotation-password-2",
        }),
      });
      assert.equal(changeRes.status, 200);
      const rotatedCookie = extractSessionCookie(
        changeRes.headers.get("set-cookie") ?? undefined,
      );

      assert.equal(await closeA, 4402);
      assert.equal(await closeB, 4401);

      // Reconnecting with the rotated cookie succeeds immediately
      const wsNew = new WsCtor(wsUrl, {
        headers: { cookie: rotatedCookie, origin },
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("wsNew timeout")), 3000);
        wsNew.addEventListener(
          "message",
          () => {
            clearTimeout(timer);
            wsNew.close();
            resolve();
          },
          { once: true },
        );
        wsNew.addEventListener(
          "error",
          () => {
            clearTimeout(timer);
            reject(new Error("wsNew failed"));
          },
          { once: true },
        );
      });
    } finally {
      await wsCtx.close();
      rmSync(wsTempDir, { recursive: true, force: true });
    }
  });

  it("I06: revokes previous session cookie and closes its WebSocket with 4401 on login without touching failed logins or other browsers", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-login-revoke-"));
    const ctx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tempDir,
        LAPIN_HUB_HOST: "127.0.0.1",
        LAPIN_HUB_PORT: "0",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "admin-login-password-1",
      }),
    );

    try {
      const address = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
      const parsed = new URL(address);
      const origin = `${parsed.protocol}//${parsed.host}`;
      const wsUrl = `ws://${parsed.host}/api/ws`;

      // 1. Login as admin (Browser 1) and create member account B
      const loginAdminRes = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          username: "admin",
          password: "admin-login-password-1",
        }),
      });
      assert.equal(loginAdminRes.status, 200);
      const cookieA = extractSessionCookie(
        loginAdminRes.headers.get("set-cookie") ?? undefined,
      );

      const createB = await fetch(`${address}/api/users`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieA,
          origin,
          "x-requested-with": "fetch",
        },
        body: JSON.stringify({
          username: "member_b",
          displayName: "Member B",
          password: "member-b-password-1",
          role: "member",
        }),
      });
      assert.equal(createB.status, 201);

      // 2. Also open a separate independent session for admin (Browser 2, no previous cookie sent)
      const loginOtherBrowser = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({
          username: "admin",
          password: "admin-login-password-1",
        }),
      });
      assert.equal(loginOtherBrowser.status, 200);
      const cookieOtherBrowser = extractSessionCookie(
        loginOtherBrowser.headers.get("set-cookie") ?? undefined,
      );

      const WsCtor = WebSocket as unknown as new (
        url: string,
        opts: { headers: Record<string, string> },
      ) => WebSocket;

      const wsA = new WsCtor(wsUrl, { headers: { cookie: cookieA, origin } });
      const wsOther = new WsCtor(wsUrl, {
        headers: { cookie: cookieOtherBrowser, origin },
      });

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          wsA.addEventListener("message", () => resolve(), { once: true });
          wsA.addEventListener("error", () => reject(new Error("wsA failed")), {
            once: true,
          });
        }),
        new Promise<void>((resolve, reject) => {
          wsOther.addEventListener("message", () => resolve(), { once: true });
          wsOther.addEventListener(
            "error",
            () => reject(new Error("wsOther failed")),
            { once: true },
          );
        }),
      ]);

      // 3. Adversarial: failed login carrying cookieA MUST NOT revoke cookieA or close wsA
      let wsAClosedEarly = false;
      wsA.addEventListener("close", () => {
        wsAClosedEarly = true;
      });
      const failedLogin = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieA, origin },
        body: JSON.stringify({
          username: "member_b",
          password: "wrong-password-123",
        }),
      });
      assert.equal(failedLogin.status, 401);
      const meAfterFailed = await fetch(`${address}/api/auth/me`, {
        headers: { cookie: cookieA, origin },
      });
      assert.equal(meAfterFailed.status, 200);
      assert.equal(wsAClosedEarly, false);

      // 4. Successful login as member_b from Browser 1 (sending cookieA) MUST revoke cookieA
      //    and close wsA with 4401 ("Session replaced"), while leaving wsOther untouched
      const closeAPromise = new Promise<{ code: number; reason: string }>(
        (resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("wsA close timeout")),
            3000,
          );
          wsA.addEventListener(
            "close",
            (ev) => {
              clearTimeout(timer);
              resolve({ code: ev.code, reason: ev.reason });
            },
            { once: true },
          );
        },
      );

      let wsOtherClosed = false;
      wsOther.addEventListener("close", () => {
        wsOtherClosed = true;
      });

      const loginBRes = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieA, origin },
        body: JSON.stringify({
          username: "member_b",
          password: "member-b-password-1",
        }),
      });
      assert.equal(loginBRes.status, 200);
      const cookieB = extractSessionCookie(
        loginBRes.headers.get("set-cookie") ?? undefined,
      );
      assert.notEqual(cookieB, cookieA);

      const closeA = await closeAPromise;
      assert.equal(closeA.code, 4401);
      assert.equal(closeA.reason, "Session replaced");

      // Speculative probe (?probe=1) with revoked cookieA returns 401 WITHOUT clearing
      // the browser's cookie jar (prevents wiping a peer tab's freshly rotated cookie)
      const probeOld = await fetch(`${address}/api/auth/me?probe=1`, {
        headers: { cookie: cookieA, origin },
      });
      assert.equal(probeOld.status, 401);
      assert.equal(probeOld.headers.get("set-cookie"), null);

      // Ordinary /api/auth/me (without probe=1) with revoked cookieA returns 401 and clears stale cookie
      const meOld = await fetch(`${address}/api/auth/me`, {
        headers: { cookie: cookieA, origin },
      });
      assert.equal(meOld.status, 401);
      assert.match(String(meOld.headers.get("set-cookie")), /Max-Age=0/i);

      // New cookieB resolves to member_b
      const meNew = await fetch(`${address}/api/auth/me`, {
        headers: { cookie: cookieB, origin },
      });
      assert.equal(meNew.status, 200);
      const meNewJson = (await meNew.json()) as { user: { username: string } };
      assert.equal(meNewJson.user.username, "member_b");

      // Independent browser session (cookieOtherBrowser / wsOther) stays alive
      const meOther = await fetch(`${address}/api/auth/me`, {
        headers: { cookie: cookieOtherBrowser, origin },
      });
      assert.equal(meOther.status, 200);
      assert.equal(wsOtherClosed, false);
      wsOther.close();
    } finally {
      await ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
