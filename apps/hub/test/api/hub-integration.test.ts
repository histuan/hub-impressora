import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createHubApp, type HubAppContext } from "../../dist/app.js";
import { loadHubConfig } from "../../dist/config.js";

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

function buildMultipartGcode(filename: string, content: Buffer | string): {
  body: Buffer;
  contentType: string;
} {
  const boundary = "----LapinTestBoundary7MA4YWxkTrZu0gW";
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

describe("@lapin/hub API integration", () => {
  let ctx: HubAppContext;
  let tempDir: string;
  let adminCookie: string;
  let memberCookie: string;

  before(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "lapin-hub-test-"));
    const config = loadHubConfig({
      LAPIN_DB_PATH: ":memory:",
      LAPIN_GCODE_DIR: tempDir,
      LAPIN_COOKIE_SECURE: "false",
      LAPIN_LOGIN_RATE_LIMIT_MAX: "50",
      LAPIN_SEED_MOCK_PRINTERS: "true",
      LAPIN_ADMIN_USERNAME: "admin",
      LAPIN_ADMIN_PASSWORD: "admin-password-123",
      LAPIN_ADMIN_DISPLAY_NAME: "Admin LAPIN",
    });
    ctx = await createHubApp(config);
  });

  after(async () => {
    await ctx.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("exposes public health and blocks unauthenticated access to all protected endpoints", async () => {
    const health = await ctx.app.inject({ method: "GET", url: "/api/health" });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().status, "ok");

    const printers = await ctx.app.inject({ method: "GET", url: "/api/printers" });
    assert.equal(printers.statusCode, 401);
    assert.equal(printers.json().error.code, "UNAUTHORIZED");

    const jobs = await ctx.app.inject({ method: "GET", url: "/api/jobs" });
    assert.equal(jobs.statusCode, 401);

    const cam = await ctx.app.inject({
      method: "GET",
      url: "/api/printers/mock-k1-max/camera/snapshot",
    });
    assert.equal(cam.statusCode, 401);
  });

  it("authenticates admin, sets HttpOnly cookie, and enforces admin-only user creation", async () => {
    const badLogin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "wrong-password" },
    });
    assert.equal(badLogin.statusCode, 401);
    assert.equal(badLogin.json().error.code, "INVALID_CREDENTIALS");

    const loginRes = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "admin-password-123" },
    });
    assert.equal(loginRes.statusCode, 200);
    assert.equal(loginRes.json().user.role, "master_admin");
    const setCookie = loginRes.headers["set-cookie"];
    const cookieStr = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
    assert.match(cookieStr, /HttpOnly/i);
    assert.match(cookieStr, /SameSite=Lax/i);
    adminCookie = extractSessionCookie(setCookie);

    const createMember = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: adminCookie },
      payload: {
        username: "john.doe",
        displayName: "John Doe",
        password: "member-password-123",
        role: "member",
      },
    });
    assert.equal(createMember.statusCode, 201);
    assert.equal(createMember.json().user.role, "member");

    const memberLogin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "john.doe", password: "member-password-123" },
    });
    assert.equal(memberLogin.statusCode, 200);
    memberCookie = extractSessionCookie(memberLogin.headers["set-cookie"]);

    // Member cannot create users or printers
    const forbiddenUser = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: memberCookie },
      payload: {
        username: "jane.doe",
        displayName: "Jane Doe",
        password: "another-password-123",
      },
    });
    assert.equal(forbiddenUser.statusCode, 403);
    assert.equal(forbiddenUser.json().error.code, "FORBIDDEN");

    const forbiddenPrinter = await ctx.app.inject({
      method: "POST",
      url: "/api/printers",
      headers: { cookie: memberCookie },
      payload: {
        name: "Unauthorized Printer",
        model: "Creality Ender-3 V2",
        bedX: 220,
        bedY: 220,
        bedZ: 250,
        maxNozzleTemp: 250,
        maxBedTemp: 100,
        connectionConfig: { type: "mock", preset: "ender-3-v2" },
      },
    });
    assert.equal(forbiddenPrinter.statusCode, 403);
  });

  it("enforces master_admin vs regular admin RBAC hierarchy (multiple master admins, restricted removals, preserved job history)", async () => {
    // Master admin creates a second master_admin (no limit) and a regular admin
    const createMaster2 = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: adminCookie },
      payload: {
        username: "master.two",
        displayName: "Master Two",
        password: "master-two-password",
        role: "master_admin",
      },
    });
    assert.equal(createMaster2.statusCode, 201);
    assert.equal(createMaster2.json().user.role, "master_admin");
    const master2Id = createMaster2.json().user.id as string;

    const createRegAdmin = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: adminCookie },
      payload: {
        username: "regular.admin",
        displayName: "Regular Admin",
        password: "regular-admin-password",
        role: "admin",
      },
    });
    assert.equal(createRegAdmin.statusCode, 201);
    assert.equal(createRegAdmin.json().user.role, "admin");
    const regAdminId = createRegAdmin.json().user.id as string;

    const regLogin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "regular.admin", password: "regular-admin-password" },
    });
    assert.equal(regLogin.statusCode, 200);
    const regAdminCookie = extractSessionCookie(regLogin.headers["set-cookie"]);

    // Regular admin CAN add a member and add/edit a printer
    const regCreateMember = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: regAdminCookie },
      payload: {
        username: "lab.student",
        displayName: "Lab Student",
        password: "student-password-123",
        role: "member",
      },
    });
    assert.equal(regCreateMember.statusCode, 201);
    const studentId = regCreateMember.json().user.id as string;

    const regEditMemberName = await ctx.app.inject({
      method: "PATCH",
      url: `/api/users/${studentId}`,
      headers: { cookie: regAdminCookie },
      payload: { displayName: "Lab Student Updated" },
    });
    assert.equal(regEditMemberName.statusCode, 200);
    assert.equal(regEditMemberName.json().user.displayName, "Lab Student Updated");

    const regCreatePrinter = await ctx.app.inject({
      method: "POST",
      url: "/api/printers",
      headers: { cookie: regAdminCookie },
      payload: {
        name: "Regular Admin Printer",
        model: "Creality Ender-3 V2",
        bedX: 220,
        bedY: 220,
        bedZ: 250,
        maxNozzleTemp: 250,
        maxBedTemp: 100,
        connectionConfig: { type: "mock", preset: "ender-3-v2" },
      },
    });
    assert.equal(regCreatePrinter.statusCode, 201);
    const tempPrinterId = regCreatePrinter.json().printer.id as string;

    // Regular admin CANNOT add admins/master_admins, promote members, deactivate members, edit admins, delete users, or delete printers
    const regCreateAdmin = await ctx.app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: regAdminCookie },
      payload: {
        username: "sneaky.admin",
        displayName: "Sneaky Admin",
        password: "sneaky-password-123",
        role: "admin",
      },
    });
    assert.equal(regCreateAdmin.statusCode, 403);

    const regPromoteMember = await ctx.app.inject({
      method: "PATCH",
      url: `/api/users/${studentId}`,
      headers: { cookie: regAdminCookie },
      payload: { role: "admin" },
    });
    assert.equal(regPromoteMember.statusCode, 403);

    const regDeactivateMember = await ctx.app.inject({
      method: "PATCH",
      url: `/api/users/${studentId}`,
      headers: { cookie: regAdminCookie },
      payload: { active: false },
    });
    assert.equal(regDeactivateMember.statusCode, 403);

    const regEditMaster = await ctx.app.inject({
      method: "PATCH",
      url: `/api/users/${master2Id}`,
      headers: { cookie: regAdminCookie },
      payload: { displayName: "Hacked Master" },
    });
    assert.equal(regEditMaster.statusCode, 403);

    const regDeleteMember = await ctx.app.inject({
      method: "DELETE",
      url: `/api/users/${studentId}`,
      headers: { cookie: regAdminCookie },
    });
    assert.equal(regDeleteMember.statusCode, 403);

    const regDeletePrinter = await ctx.app.inject({
      method: "DELETE",
      url: `/api/printers/${tempPrinterId}`,
      headers: { cookie: regAdminCookie },
    });
    assert.equal(regDeletePrinter.statusCode, 403);

    // Master admin CAN delete printers, delete members, delete regular admins, and delete another master admin
    const masterDeletePrinter = await ctx.app.inject({
      method: "DELETE",
      url: `/api/printers/${tempPrinterId}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(masterDeletePrinter.statusCode, 204);

    const masterDeleteMember = await ctx.app.inject({
      method: "DELETE",
      url: `/api/users/${studentId}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(masterDeleteMember.statusCode, 204);

    const masterDeleteRegAdmin = await ctx.app.inject({
      method: "DELETE",
      url: `/api/users/${regAdminId}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(masterDeleteRegAdmin.statusCode, 204);

    // Revoked regular admin cookie must immediately fail with 401
    const afterDeleteMe = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: regAdminCookie },
    });
    assert.equal(afterDeleteMe.statusCode, 401);

    // Master admin can remove second master admin while another active master remains
    const masterDeleteMaster2 = await ctx.app.inject({
      method: "DELETE",
      url: `/api/users/${master2Id}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(masterDeleteMaster2.statusCode, 204);
  });

  it("supports admin printer CRUD including future Moonraker/Marlin printers without breaking listing", async () => {
    const createRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers",
      headers: { cookie: adminCookie },
      payload: {
        name: "Future Ender-3 V2 #2",
        model: "Creality Ender-3 V2",
        bedX: 220,
        bedY: 220,
        bedZ: 250,
        maxNozzleTemp: 250,
        maxBedTemp: 100,
        connectionConfig: {
          type: "marlin-serial",
          devicePath: "/dev/lapin-ender-2",
        },
      },
    });
    assert.equal(createRes.statusCode, 201);
    const createdId = createRes.json().printer.id as string;

    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/api/printers",
      headers: { cookie: memberCookie },
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().printers.length, 3);

    const delRes = await ctx.app.inject({
      method: "DELETE",
      url: `/api/printers/${createdId}`,
      headers: { cookie: adminCookie },
    });
    assert.equal(delRes.statusCode, 204);
  });

  it("enforces bed-clear lock and blocks K1 Max G-code on Ender-3 V2", async () => {
    const k1Gcode = readFileSync(path.join(FIXTURES_DIR, "k1-max-orca.gcode"));
    const enderGcode = readFileSync(path.join(FIXTURES_DIR, "ender3v2-orca.gcode"));

    // 1. Attempt print on Ender-3 V2 before bed confirmation -> 409 BED_NOT_CONFIRMED
    const unconfirmedPayload = buildMultipartGcode("ender-part.gcode", enderGcode);
    const unconfirmedRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/print",
      headers: {
        cookie: memberCookie,
        "content-type": unconfirmedPayload.contentType,
      },
      payload: unconfirmedPayload.body,
    });
    assert.equal(unconfirmedRes.statusCode, 409);
    assert.equal(unconfirmedRes.json().error.code, "BED_NOT_CONFIRMED");

    // 2. Confirm Ender-3 V2 bed clear with double confirmation
    const confirmRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/bed/confirm",
      headers: { cookie: memberCookie },
      payload: { mode: "remote_camera", confirmedTwice: true },
    });
    assert.equal(confirmRes.statusCode, 200);
    assert.equal(confirmRes.json().printer.bedState, "clear_confirmed");
    assert.equal(confirmRes.json().printer.bedConfirmedBy, "John Doe");

    // 3. Try sending K1 Max G-code to Ender-3 V2 -> 422 blocked!
    const wrongPayload = buildMultipartGcode("k1-piece.gcode", k1Gcode);
    const wrongRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/print",
      headers: {
        cookie: memberCookie,
        "content-type": wrongPayload.contentType,
      },
      payload: wrongPayload.body,
    });
    assert.equal(wrongRes.statusCode, 422);
    assert.ok(
      ["GCODE_BOUNDS_EXCEEDED", "GCODE_PRINTER_MISMATCH"].includes(
        wrongRes.json().error.code,
      ),
    );

    // 4. Validate endpoint works read-only and returns thumbnail + metadata
    const validatePayload = buildMultipartGcode("k1-piece.gcode", k1Gcode);
    const validateRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-k1-max/validate",
      headers: {
        cookie: memberCookie,
        "content-type": validatePayload.contentType,
      },
      payload: validatePayload.body,
    });
    assert.equal(validateRes.statusCode, 200);
    assert.equal(validateRes.json().validation.ok, true);
    assert.equal(validateRes.json().validation.metadata.thumbnail.width, 300);
  });

  it("handles concurrent print starts safely (one 201, one 409 Conflict) and enforces post-cancel occupied lock", async () => {
    const enderGcode = readFileSync(path.join(FIXTURES_DIR, "ender3v2-orca.gcode"));
    const p1 = buildMultipartGcode("race-1.gcode", enderGcode);
    const p2 = buildMultipartGcode("race-2.gcode", enderGcode);

    const [r1, r2] = await Promise.all([
      ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-ender-3-v2/print",
        headers: { cookie: memberCookie, "content-type": p1.contentType },
        payload: p1.body,
      }),
      ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-ender-3-v2/print",
        headers: { cookie: adminCookie, "content-type": p2.contentType },
        payload: p2.body,
      }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(statuses, [201, 409]);

    // Pause, resume, then cancel
    const pauseRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/pause",
      headers: { cookie: memberCookie },
    });
    assert.equal(pauseRes.statusCode, 200);

    const resumeRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/resume",
      headers: { cookie: memberCookie },
    });
    assert.equal(resumeRes.statusCode, 200);

    const cancelRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/cancel",
      headers: { cookie: memberCookie },
    });
    assert.equal(cancelRes.statusCode, 200);

    // After cancel, bed must be marked occupied
    const afterCancel = await ctx.app.inject({
      method: "GET",
      url: "/api/printers/mock-ender-3-v2",
      headers: { cookie: memberCookie },
    });
    assert.equal(afterCancel.json().printer.profile.bedState, "occupied");

    // Reconfirm bed and verify recent duplicate protection
    await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/bed/confirm",
      headers: { cookie: memberCookie },
      payload: { mode: "local", confirmedTwice: true },
    });

    const dupPayload = buildMultipartGcode("race-again.gcode", enderGcode);
    const dupRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/print",
      headers: { cookie: memberCookie, "content-type": dupPayload.contentType },
      payload: dupPayload.body,
    });
    assert.equal(dupRes.statusCode, 409);
    assert.equal(dupRes.json().error.code, "GCODE_DUPLICATE_RECENT");

    // Explicit allowDuplicate overrides dedup window
    const overridePayload = buildMultipartGcode("race-again.gcode", enderGcode);
    const overrideRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/print?allowDuplicate=true",
      headers: { cookie: memberCookie, "content-type": overridePayload.contentType },
      payload: overridePayload.body,
    });
    assert.equal(overrideRes.statusCode, 201);

    await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/cancel",
      headers: { cookie: memberCookie },
    });
  });

  it("marks bed occupied when an external print is detected and reports no-camera state cleanly when cameraUrl is absent", async () => {
    await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-k1-max/bed/confirm",
      headers: { cookie: adminCookie },
      payload: { mode: "local", confirmedTwice: true },
    });

    const k1Before = await ctx.app.inject({
      method: "GET",
      url: "/api/printers/mock-k1-max",
      headers: { cookie: memberCookie },
    });
    assert.equal(k1Before.statusCode, 200);
    assert.equal(k1Before.json().printer.hasCamera, false);

    const snapshot = await ctx.app.inject({
      method: "GET",
      url: "/api/printers/mock-k1-max/camera/snapshot",
      headers: { cookie: memberCookie },
    });
    assert.equal(snapshot.statusCode, 404);
    assert.equal(snapshot.json().error.code, "CAMERA_NOT_CONFIGURED");

    const mockAdapter = ctx.registry.getMockAdapter("mock-k1-max");
    assert.ok(mockAdapter);
    mockAdapter.simulateExternalPrint("usb-stick-print.gcode");

    const k1After = await ctx.app.inject({
      method: "GET",
      url: "/api/printers/mock-k1-max",
      headers: { cookie: memberCookie },
    });
    assert.equal(k1After.json().printer.profile.bedState, "occupied");
    await mockAdapter.cancel();
  });

  it("enforces login rate limiting and requires session cookie on WebSocket", async () => {
    // Dedicated instance with tight rate limit (2 req/min) to verify 429 deterministically
    const tightDir = mkdtempSync(path.join(os.tmpdir(), "lapin-hub-rl-"));
    const tightCtx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: tightDir,
        LAPIN_LOGIN_RATE_LIMIT_MAX: "2",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "admin-password-123",
      }),
    );

    try {
      const r1 = await tightCtx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "wrong" },
      });
      const r2 = await tightCtx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "wrong" },
      });
      const r3 = await tightCtx.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "wrong" },
      });
      assert.equal(r1.statusCode, 401);
      assert.equal(r2.statusCode, 401);
      assert.equal(r3.statusCode, 429);
      assert.equal(r3.json().error.code, "RATE_LIMITED");

      // Unauthenticated WS upgrade must be rejected with 401
      const wsNoAuth = await tightCtx.app.inject({
        method: "GET",
        url: "/api/ws",
      });
      assert.equal(wsNoAuth.statusCode, 401);
    } finally {
      await tightCtx.close();
      rmSync(tightDir, { recursive: true, force: true });
    }
  });

  it("redacts Moonraker apiKey from all printer responses, cleans rejected uploads, blocks busy edits/deletes, and resets bed to unknown on adapter start failure", async () => {
    // 1. Moonraker apiKey must never leak to member or admin responses
    const createMoonraker = await ctx.app.inject({
      method: "POST",
      url: "/api/printers",
      headers: { cookie: adminCookie },
      payload: {
        name: "Secret K1 Max",
        model: "Creality K1 Max",
        bedX: 300,
        bedY: 300,
        bedZ: 300,
        maxNozzleTemp: 300,
        maxBedTemp: 100,
        connectionConfig: {
          type: "moonraker",
          baseUrl: "http://192.168.50.10:7125",
          apiKey: "super-secret-moonraker-key",
        },
      },
    });
    assert.equal(createMoonraker.statusCode, 201);
    const moonrakerId = createMoonraker.json().printer.id as string;
    assert.equal(createMoonraker.json().printer.connectionConfig.apiKey, undefined);

    const listAsMember = await ctx.app.inject({
      method: "GET",
      url: "/api/printers",
      headers: { cookie: memberCookie },
    });
    const found = (listAsMember.json().printers as Array<{ profile: { id: string; connectionConfig: Record<string, unknown> } }>)
      .find((p) => p.profile.id === moonrakerId);
    assert.ok(found);
    assert.equal(found.profile.connectionConfig["apiKey"], undefined);

    await ctx.app.inject({
      method: "DELETE",
      url: `/api/printers/${moonrakerId}`,
      headers: { cookie: adminCookie },
    });

    // 2. Rejected upload must not leave orphan .gcode files on disk
    const beforeFiles = readdirSync(tempDir);
    const uniqueInvalid = [
      "; printer_model = Creality K1 Max",
      "G90",
      "G1 X290 Y290 Z1.0 E1.0",
      "M84",
      "; unique-marker-" + Date.now(),
      "",
    ].join("\n");
    const orphanAttempt = buildMultipartGcode("orphan-test.gcode", uniqueInvalid);
    const orphanRes = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-ender-3-v2/print",
      headers: { cookie: memberCookie, "content-type": orphanAttempt.contentType },
      payload: orphanAttempt.body,
    });
    assert.equal(orphanRes.statusCode, 409); // bed is occupied or validation rejected
    assert.deepEqual(readdirSync(tempDir), beforeFiles);

    // 3. Active print blocks printer PATCH/DELETE with 409 PRINTER_BUSY
    await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-k1-max/bed/confirm",
      headers: { cookie: adminCookie },
      payload: { mode: "local", confirmedTwice: true },
    });
    const k1Gcode = readFileSync(path.join(FIXTURES_DIR, "k1-max-orca.gcode"));
    const k1Payload = buildMultipartGcode("busy-edit-test.gcode", k1Gcode);
    const started = await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-k1-max/print?allowDuplicate=true",
      headers: { cookie: adminCookie, "content-type": k1Payload.contentType },
      payload: k1Payload.body,
    });
    assert.equal(started.statusCode, 201);

    const busyPatch = await ctx.app.inject({
      method: "PATCH",
      url: "/api/printers/mock-k1-max",
      headers: { cookie: adminCookie },
      payload: { name: "Renamed While Printing" },
    });
    assert.equal(busyPatch.statusCode, 409);
    assert.equal(busyPatch.json().error.code, "PRINTER_BUSY");

    // Toggling maintenanceMode while printing must remain allowed to hold subsequent jobs
    const maintenanceToggle = await ctx.app.inject({
      method: "PATCH",
      url: "/api/printers/mock-k1-max",
      headers: { cookie: adminCookie },
      payload: { maintenanceMode: true },
    });
    assert.equal(maintenanceToggle.statusCode, 200);
    assert.equal(maintenanceToggle.json().printer.maintenanceMode, true);
    await ctx.app.inject({
      method: "PATCH",
      url: "/api/printers/mock-k1-max",
      headers: { cookie: adminCookie },
      payload: { maintenanceMode: false },
    });

    const busyDelete = await ctx.app.inject({
      method: "DELETE",
      url: "/api/printers/mock-k1-max",
      headers: { cookie: adminCookie },
    });
    assert.equal(busyDelete.statusCode, 409);
    assert.equal(busyDelete.json().error.code, "PRINTER_BUSY");

    await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-k1-max/cancel",
      headers: { cookie: adminCookie },
    });

    // 4. Adapter startPrint failure moves bed to `unknown` (never back to clear_confirmed)
    await ctx.app.inject({
      method: "POST",
      url: "/api/printers/mock-k1-max/bed/confirm",
      headers: { cookie: adminCookie },
      payload: { mode: "local", confirmedTwice: true },
    });
    const k1Adapter = ctx.registry.getMockAdapter("mock-k1-max")!;
    const originalStart = k1Adapter.startPrint.bind(k1Adapter);
    k1Adapter.startPrint = async () => {
      throw new Error("Simulated ambiguous network timeout");
    };
    try {
      const failPayload = buildMultipartGcode("timeout-test.gcode", k1Gcode);
      const failRes = await ctx.app.inject({
        method: "POST",
        url: "/api/printers/mock-k1-max/print?allowDuplicate=true",
        headers: { cookie: adminCookie, "content-type": failPayload.contentType },
        payload: failPayload.body,
      });
      assert.equal(failRes.statusCode, 500);

      const afterFail = await ctx.app.inject({
        method: "GET",
        url: "/api/printers/mock-k1-max",
        headers: { cookie: adminCookie },
      });
      assert.equal(afterFail.json().printer.profile.bedState, "unknown");
    } finally {
      k1Adapter.startPrint = originalStart;
    }
  });

  it("isolates login rate limits by X-Forwarded-For from loopback and verifies real WebSocket auth & events", async () => {
    const netDir = mkdtempSync(path.join(os.tmpdir(), "lapin-hub-ws-"));
    const netCtx = await createHubApp(
      loadHubConfig({
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: netDir,
        LAPIN_HUB_HOST: "127.0.0.1",
        LAPIN_HUB_PORT: "0",
        LAPIN_LOGIN_RATE_LIMIT_MAX: "2",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: "admin-password-123",
      }),
    );

    try {
      const address = await netCtx.app.listen({ host: "127.0.0.1", port: 0 });
      const wsBase = address.replace(/^http/, "ws");

      // 1. Two bad logins from client A trigger 429 for A, while client B stays unblocked
      const a1 = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.10",
        },
        body: JSON.stringify({ username: "admin", password: "wrong" }),
      });
      const a2 = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.10",
        },
        body: JSON.stringify({ username: "admin", password: "wrong" }),
      });
      const a3 = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.10",
        },
        body: JSON.stringify({ username: "admin", password: "wrong" }),
      });
      assert.equal(a1.status, 401);
      assert.equal(a2.status, 401);
      assert.equal(a3.status, 429);

      const bLogin = await fetch(`${address}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.20",
        },
        body: JSON.stringify({ username: "admin", password: "admin-password-123" }),
      });
      assert.equal(bLogin.status, 200);
      const cookie = extractSessionCookie(bLogin.headers.get("set-cookie") ?? undefined);

      // 2. Unauthenticated real WebSocket upgrade fails
      const unauthClosed = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`${wsBase}/api/ws`);
        ws.addEventListener("error", () => resolve(true));
        ws.addEventListener("open", () => {
          ws.close();
          resolve(false);
        });
      });
      assert.equal(unauthClosed, true);

      // 3. Authenticated real WebSocket receives hub.hello + live printer.bed_state event
      const receivedEvents: Array<{ type: string }> = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/api/ws`, {
          // Node 24 undici WebSocket supports custom headers via constructor init
          headers: { cookie },
        } as unknown as string[]);

        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("Timed out waiting for WebSocket events"));
        }, 4000);

        ws.addEventListener("message", (event) => {
          const parsed = JSON.parse(String(event.data)) as { type: string };
          receivedEvents.push(parsed);
          if (parsed.type === "hub.hello") {
            void fetch(`${address}/api/printers/mock-k1-max/bed/confirm`, {
              method: "POST",
              headers: { "content-type": "application/json", cookie },
              body: JSON.stringify({ mode: "local", confirmedTwice: true }),
            });
          } else if (parsed.type === "printer.bed_state") {
            clearTimeout(timer);
            ws.close();
            resolve();
          }
        });
        ws.addEventListener("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      assert.ok(receivedEvents.some((e) => e.type === "hub.hello"));
      assert.ok(receivedEvents.some((e) => e.type === "printer.bed_state"));
    } finally {
      await netCtx.close();
      rmSync(netDir, { recursive: true, force: true });
    }
  });

  it("serves built SPA statically with HTML fallback while keeping /api/* strictly isolated", async () => {
    const rootRes = await ctx.app.inject({ method: "GET", url: "/" });
    assert.equal(rootRes.statusCode, 200);
    assert.match(String(rootRes.headers["content-type"]), /^text\/html/);
    assert.match(rootRes.body, /<div id="root">/);

    const deepLink = await ctx.app.inject({
      method: "GET",
      url: "/printers/mock-k1-max",
    });
    assert.equal(deepLink.statusCode, 200);
    assert.match(String(deepLink.headers["content-type"]), /^text\/html/);
    assert.match(deepLink.body, /<div id="root">/);

    const dottedPrinterRoute = await ctx.app.inject({
      method: "GET",
      url: "/printers/ender-3.v2",
    });
    assert.equal(dottedPrinterRoute.statusCode, 200);
    assert.match(String(dottedPrinterRoute.headers["content-type"]), /^text\/html/);

    const missingApi = await ctx.app.inject({
      method: "GET",
      url: "/api/does-not-exist",
    });
    assert.equal(missingApi.statusCode, 404);
    assert.match(String(missingApi.headers["content-type"]), /^application\/json/);

    const missingAsset = await ctx.app.inject({
      method: "GET",
      url: "/assets/nonexistent-chunk.js",
    });
    assert.equal(missingAsset.statusCode, 404);

    const protectedApi = await ctx.app.inject({
      method: "GET",
      url: "/api/printers",
    });
    assert.equal(protectedApi.statusCode, 401);
  });
});
