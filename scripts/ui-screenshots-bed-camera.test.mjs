// Verifies real-Chrome geometry of BedConfirmModal and CameraModal with a
// loopback synthetic camera (no real printer, external network, or private image).
// Fails if playwright-core, Google Chrome, or the simulated camera is unavailable.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { chromium } from "playwright-core";
import { getBrandProfile } from "../packages/shared/dist/index.js";
import { createHubApp, loadHubConfig } from "../apps/hub/dist/index.js";

const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const VIEWPORTS = [
  { name: "320x568-font110", width: 320, height: 568, fontScale: "110", ...PHONE },
  { name: "320x568-font100", width: 320, height: 568, fontScale: "100", ...PHONE },
  { name: "390x844", width: 390, height: 844, ...PHONE },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "1440x900", width: 1440, height: 900 },
];

const IMG_W = 320;
const IMG_H = 180;
const PRINTER_NAME = "Bancada 02 (Ender-3 V2)";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const full = Buffer.concat([typeBuf, data]);
  let crc = 0xffffffff;
  for (let i = 0; i < full.length; i += 1) {
    crc = CRC_TABLE[(crc ^ full[i]) & 0xff] ^ (crc >>> 8);
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([lenBuf, full, crcBuf]);
}

function makeSyntheticBedPng(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const border = x < 8 || x >= width - 8 || y < 8 || y >= height - 8;
      const grid = x % 32 < 2 || y % 32 < 2;
      raw[row + 1 + x * 3] = border ? 245 : grid ? 190 : 55;
      raw[row + 2 + x * 3] = border ? 165 : grid ? 220 : 145;
      raw[row + 3 + x * 3] = border ? 35 : grid ? 245 : 195;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Runs inside Chrome to inspect dialog, camera viewport, image, and control geometry.
function measureDialogGeometry() {
  const dlg = document.querySelector("dialog[open]");
  if (!dlg) throw new Error("No open dialog");
  const dlgB = dlg.querySelector(".dlg-b");
  if (!dlgB) throw new Error("No .dlg-b inside open dialog");
  const cam = dlgB.querySelector(".cam");
  if (!cam) throw new Error("No .cam inside .dlg-b");

  const intersect = (a, b) => {
    const left = Math.max(a.left, b.left);
    const top = Math.max(a.top, b.top);
    const right = Math.min(a.right, b.right);
    const bottom = Math.min(a.bottom, b.bottom);
    return {
      left,
      top,
      right,
      bottom,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    };
  };

  const vpRect = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const dlgRect = dlg.getBoundingClientRect();
  const dlgBRect = dlgB.getBoundingClientRect();
  const dlgBVis = intersect(dlgBRect, vpRect);
  const camRect = cam.getBoundingClientRect();
  const camStyle = getComputedStyle(cam);
  const camInner = {
    left: camRect.left + parseFloat(camStyle.borderLeftWidth),
    top: camRect.top + parseFloat(camStyle.borderTopWidth),
    right: camRect.right - parseFloat(camStyle.borderRightWidth),
    bottom: camRect.bottom - parseFloat(camStyle.borderBottomWidth),
  };
  const camInnerVis = intersect(camInner, dlgBVis);

  const measureControl = (el, clipBox) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const vis = intersect(r, clipBox);
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hitCenter = document.elementFromPoint(cx, cy);
    const label = el.closest("label");
    return {
      text: (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " "),
      disabled: "disabled" in el ? Boolean(el.disabled) : false,
      checked: "checked" in el ? Boolean(el.checked) : false,
      rectW: Number(r.width.toFixed(2)),
      rectH: Number(r.height.toFixed(2)),
      visibleW: Number(vis.width.toFixed(2)),
      visibleH: Number(vis.height.toFixed(2)),
      clippedH: Number(Math.max(0, r.height - vis.height).toFixed(2)),
      centerHitSelf: Boolean(
        hitCenter && (el.contains(hitCenter) || hitCenter.contains(el) || label?.contains(hitCenter)),
      ),
      centerHitDesc: hitCenter
        ? `${hitCenter.tagName.toLowerCase()}.${[...hitCenter.classList].join(".")}`
        : "null",
    };
  };

  const img = cam.querySelector("img.cam-img");
  const imgInfo =
    img && !img.hidden
      ? (() => {
          const r = img.getBoundingClientRect();
          const vis = intersect(r, camInnerVis);
          return {
            complete: img.complete,
            naturalW: img.naturalWidth,
            naturalH: img.naturalHeight,
            rectW: Number(r.width.toFixed(2)),
            rectH: Number(r.height.toFixed(2)),
            visibleW: Number(vis.width.toFixed(2)),
            visibleH: Number(vis.height.toFixed(2)),
            visibleAreaPx: Math.round(vis.width * vis.height),
          };
        })()
      : null;

  const tag = cam.querySelector(".cam-tag");
  const tagInfo = tag
    ? (() => {
        const r = tag.getBoundingClientRect();
        const vis = intersect(r, camInnerVis);
        return {
          text: tag.textContent.trim().replace(/\s+/g, " "),
          rectH: Number(r.height.toFixed(2)),
          visibleH: Number(vis.height.toFixed(2)),
          clippedH: Number(Math.max(0, r.height - vis.height).toFixed(2)),
        };
      })()
    : null;

  const sub = dlg.querySelector(".dlg-sub");
  const subLines = sub ? (() => {
    const range = document.createRange();
    range.selectNodeContents(sub);
    return range.getClientRects().length;
  })() : 0;

  const expected16x9H = Number(((camRect.width * 9) / 16).toFixed(2));
  return {
    title: document.title,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    dlgOverflowX: dlg.scrollWidth - dlg.clientWidth,
    dlgBOverflowX: dlgB.scrollWidth - dlgB.clientWidth,
    dlgRectH: Number(dlgRect.height.toFixed(2)),
    subLines,
    dlgB: {
      clientH: dlgB.clientHeight,
      scrollH: dlgB.scrollHeight,
      scrollTop: Math.round(dlgB.scrollTop),
      canScrollY: dlgB.scrollHeight > dlgB.clientHeight + 1,
    },
    cam: {
      rectW: Number(camRect.width.toFixed(2)),
      rectH: Number(camRect.height.toFixed(2)),
      expected16x9H,
      visibleW: Number(intersect(camRect, dlgBVis).width.toFixed(2)),
      visibleH: Number(intersect(camRect, dlgBVis).height.toFixed(2)),
      flexShrink: camStyle.flexShrink,
    },
    img: imgInfo,
    tag: tagInfo,
    refreshBtn: measureControl(cam.querySelector(".cam-tools button"), camInnerVis),
    retryBtn: measureControl(cam.querySelector(".cam-fallback button"), camInnerVis),
    modalRefreshBtn: measureControl(dlgB.querySelector(".cam-modal-meta button"), dlgBVis),
    checkbox: measureControl(dlgB.querySelector('input[type="checkbox"]'), dlgBVis),
    closeBtn: measureControl(dlg.querySelector("button.x"), vpRect),
    footerBtns: [...dlg.querySelectorAll(".dlg-f button")].map((b) => measureControl(b, vpRect)),
  };
}

async function waitForDialogSettled(page) {
  await page.locator("dialog[open]").waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    const dlg = document.querySelector("dialog[open]");
    if (dlg) {
      await Promise.allSettled(dlg.getAnimations().map((a) => a.finished));
    }
  });
}

async function waitForLoadedCameraImage(page, dialogSelector = "dialog[open]") {
  await page.waitForFunction(
    ({ sel, w, h }) => {
      const img = document.querySelector(`${sel} .cam img.cam-img`);
      return Boolean(img && !img.hidden && img.complete && img.naturalWidth === w && img.naturalHeight === h);
    },
    { sel: dialogSelector, w: IMG_W, h: IMG_H },
  );
}

describe("Modal camera geometry in real Chrome", () => {
  const gcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bed-cam-layout-"));
  const password = crypto.randomBytes(18).toString("base64url");
  const testPng = makeSyntheticBedPng(IMG_W, IMG_H);

  let cameraServer;
  let cameraMode = "ok";
  let cameraRequests = 0;
  let hub;
  let baseURL;
  let browser;
  let sessionCookie;
  let printerId;
  let expectedProductName;

  before(async () => {
    cameraServer = http.createServer((req, res) => {
      cameraRequests += 1;
      if (cameraMode === "error") {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("simulated camera error");
        return;
      }
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "no-store",
      });
      res.end(testPng);
    });
    await new Promise((resolve, reject) => {
      cameraServer.once("error", reject);
      cameraServer.listen(0, "127.0.0.1", resolve);
    });
    const addr = cameraServer.address();
    assert.ok(addr && typeof addr === "object", "Loopback camera server did not bind");

    hub = await createHubApp(
      loadHubConfig({
        PRINT_HUB_BRAND: process.env.PRINT_HUB_BRAND,
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: gcodeDir,
        LAPIN_SEED_MOCK_PRINTERS: "false",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: password,
      }),
    );
    expectedProductName = getBrandProfile(hub.config.brand).productName;
    const admin = hub.services.auth.listUsers()[0];
    assert.ok(admin, "Admin user was not bootstrapped");

    const created = await hub.services.printers.createPrinter(admin, {
      name: PRINTER_NAME,
      model: "Creality Ender-3 V2",
      bedX: 220,
      bedY: 220,
      bedZ: 250,
      maxNozzleTemp: 250,
      maxBedTemp: 100,
      connectionConfig: { type: "mock", preset: "ender-3-v2", speedMultiplier: 1 },
      cameraUrl: `http://127.0.0.1:${addr.port}/snapshot.png`,
      maintenanceMode: false,
    });
    printerId = created.id;

    baseURL = await hub.app.listen({ host: "127.0.0.1", port: 0 });
    browser = await chromium.launch({ channel: "chrome" });

    // Authenticate once and reuse the real session cookie across viewports.
    const authCtx = await browser.newContext({ baseURL });
    try {
      const loginRes = await authCtx.request.post("/api/auth/login", {
        data: { username: "admin", password },
        headers: { origin: baseURL },
      });
      assert.equal(loginRes.status(), 200, "Admin login failed");
      const { cookies } = await authCtx.storageState();
      sessionCookie = cookies.find((c) => c.name === "lapin_session");
      assert.ok(sessionCookie, "Session cookie was not issued");
    } finally {
      await authCtx.close();
    }
  });

  after(async () => {
    let cleanupError;
    for (const step of [
      () => browser?.close(),
      () => hub?.close(),
      () =>
        new Promise((resolve) => {
          if (!cameraServer) return resolve();
          cameraServer.closeAllConnections?.();
          cameraServer.close(() => resolve());
        }),
      () => fs.rmSync(gcodeDir, { recursive: true, force: true }),
    ]) {
      try {
        await step();
      } catch (err) {
        cleanupError ??= err;
      }
    }
    if (cleanupError) throw cleanupError;
  });

  async function openAuthedPage(viewport, { allowCameraErrors = false, installClock = false } = {}) {
    const { fontScale, width, height, ...rest } = viewport;
    const context = await browser.newContext({
      baseURL,
      viewport: { width, height },
      locale: "pt-BR",
      timezoneId: "America/Fortaleza",
      reducedMotion: "reduce",
      storageState: {
        cookies: [sessionCookie],
        origins: fontScale
          ? [{ origin: baseURL, localStorage: [{ name: "lapin_font_scale", value: fontScale }] }]
          : [],
      },
      ...rest,
    });
    await context.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => {
        console.error(`[csp] ${e.effectiveDirective} blocked ${e.blockedURI}`);
      });
    });

    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    if (installClock) {
      await page.clock.install();
    }

    const errors = [];
    page.on("pageerror", (err) => errors.push(`uncaught: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const url = msg.location().url ?? "";
      if (url.includes("/api/auth/me")) return;
      if (allowCameraErrors && url.includes("/camera/snapshot")) return;
      errors.push(msg.text());
    });

    await page.goto("/", { waitUntil: "networkidle" });
    await page.locator("article.printer-card").first().waitFor();
    return { context, page, errors };
  }

  function assertNoOverflowOrErrors(m, errors, label) {
    assert.ok(
      m.title.includes(expectedProductName),
      `${label}: unexpected brand title "${m.title}" (expected "${expectedProductName}")`,
    );
    assert.deepEqual(errors, [], `${label}: console/CSP errors`);
    assert.ok(m.overflowX <= 0, `${label}: horizontal page overflow ${m.overflowX}px`);
    assert.ok(m.dlgOverflowX <= 1, `${label}: horizontal dialog overflow ${m.dlgOverflowX}px`);
    assert.ok(m.dlgBOverflowX <= 1, `${label}: horizontal .dlg-b overflow ${m.dlgBOverflowX}px`);
  }

  it("keeps 16:9 image and reachable Atualizar control in BedConfirmModal across all viewports", async () => {
    cameraMode = "ok";
    for (const vp of VIEWPORTS) {
      const { context, page, errors } = await openAuthedPage(vp);
      try {
        const beforeReqs = cameraRequests;
        await page.getByRole("button", { name: "Confirmar mesa livre" }).click();
        await waitForDialogSettled(page);
        await waitForLoadedCameraImage(page);

        const m = await page.evaluate(measureDialogGeometry);
        assertNoOverflowOrErrors(m, errors, `BedConfirmModal loaded ${vp.name}`);
        assert.ok(cameraRequests > beforeReqs, `${vp.name}: simulated camera was not requested`);
        if (vp.name === "320x568-font110") {
          assert.ok(m.subLines >= 2, `320x568-font110 subtitle should wrap to 2 lines (got ${m.subLines})`);
        }

        // Camera frame keeps its 16:9 height and is not crushed inside .dlg-b.
        assert.ok(
          Math.abs(m.cam.rectH - m.cam.expected16x9H) <= 2,
          `${vp.name}: .cam height ${m.cam.rectH}px diverged from 16:9 (${m.cam.expected16x9H}px)`,
        );
        assert.ok(
          m.cam.visibleH >= m.cam.expected16x9H - 2,
          `${vp.name}: .cam visible height ${m.cam.visibleH}px is clipped (expected ~${m.cam.expected16x9H}px)`,
        );

        // Loaded image actually decoded and has full usable visible height.
        assert.ok(m.img, `${vp.name}: missing loaded img.cam-img`);
        assert.equal(m.img.naturalW, IMG_W, `${vp.name}: unexpected naturalWidth`);
        assert.equal(m.img.naturalH, IMG_H, `${vp.name}: unexpected naturalHeight`);
        assert.ok(
          m.img.visibleH >= m.cam.expected16x9H - 4,
          `${vp.name}: visible image height ${m.img.visibleH}px too small (expected >= ${m.cam.expected16x9H - 4}px)`,
        );
        assert.ok(
          m.img.visibleW >= m.cam.rectW - 4,
          `${vp.name}: visible image width ${m.img.visibleW}px clipped`,
        );

        // Status tag and Atualizar button remain unclipped and hit-testable.
        assert.ok(m.tag && m.tag.clippedH <= 1, `${vp.name}: .cam-tag clipped by ${m.tag?.clippedH}px`);
        assert.ok(m.refreshBtn, `${vp.name}: missing Atualizar button`);
        const minTap = vp.width <= 720 ? 44 : 30;
        assert.ok(
          m.refreshBtn.rectW >= minTap && m.refreshBtn.rectH >= minTap,
          `${vp.name}: Atualizar size ${m.refreshBtn.rectW}x${m.refreshBtn.rectH} below ${minTap}px`,
        );
        assert.ok(
          m.refreshBtn.visibleH >= m.refreshBtn.rectH - 1 && m.refreshBtn.visibleW >= m.refreshBtn.rectW - 1,
          `${vp.name}: Atualizar clipped (${m.refreshBtn.visibleW}x${m.refreshBtn.visibleH} of ${m.refreshBtn.rectW}x${m.refreshBtn.rectH})`,
        );
        assert.equal(
          m.refreshBtn.centerHitSelf,
          true,
          `${vp.name}: Atualizar center blocked by ${m.refreshBtn.centerHitDesc}`,
        );

        // Footer actions stay visible and unobstructed.
        assert.equal(m.footerBtns.length, 2, `${vp.name}: expected 2 footer buttons`);
        for (const btn of m.footerBtns) {
          assert.ok(btn.visibleH >= btn.rectH - 1, `${vp.name}: footer "${btn.text}" clipped`);
        }
        assert.equal(m.footerBtns[0].centerHitSelf, true, `${vp.name}: Fechar button obstructed`);
        assert.equal(m.footerBtns[1].disabled, true, `${vp.name}: Continuar should start disabled`);
        assert.equal(m.checkbox?.disabled, false, `${vp.name}: checkbox should be enabled after load`);

        // When .dlg-b scrolls, scrolling to the bottom makes the checkbox fully reachable.
        if (m.dlgB.canScrollY) {
          await page.evaluate(() => {
            const body = document.querySelector("dialog[open] .dlg-b");
            body.scrollTop = body.scrollHeight;
          });
          const scrolled = await page.evaluate(measureDialogGeometry);
          assert.ok(scrolled.dlgB.scrollTop > 0, `${vp.name}: .dlg-b failed to scroll`);
          assert.ok(
            scrolled.checkbox && scrolled.checkbox.visibleH >= scrolled.checkbox.rectH - 1,
            `${vp.name}: checkbox not visible after scrolling`,
          );
          assert.equal(scrolled.checkbox.centerHitSelf, true, `${vp.name}: checkbox obstructed after scroll`);
          assert.equal(scrolled.footerBtns[0].centerHitSelf, true, `${vp.name}: footer obstructed after scroll`);
        } else {
          assert.equal(m.checkbox?.centerHitSelf, true, `${vp.name}: checkbox obstructed`);
        }

        // Clicking Atualizar on the narrowest viewport actually fetches a fresh snapshot.
        if (vp.name === "320x568-font110") {
          await page.evaluate(() => {
            document.querySelector("dialog[open] .dlg-b").scrollTop = 0;
          });
          const beforeRefresh = cameraRequests;
          const prevSrc = await page.locator("dialog[open] img.cam-img").getAttribute("src");
          await page.locator("dialog[open] .cam-tools button").click();
          await page.waitForFunction(
            ({ oldSrc, w, h }) => {
              const img = document.querySelector("dialog[open] .cam img.cam-img");
              return Boolean(
                img &&
                  !img.hidden &&
                  img.getAttribute("src") !== oldSrc &&
                  img.complete &&
                  img.naturalWidth === w &&
                  img.naturalHeight === h,
              );
            },
            { oldSrc: prevSrc, w: IMG_W, h: IMG_H },
          );
          assert.ok(cameraRequests > beforeRefresh, "Clicking Atualizar did not fetch a new snapshot");
        }
      } finally {
        await context.close();
      }
    }
  });

  it("reaches Atualizar, checkbox (via auto-scroll), and footer via keyboard Tab on 320x568 A+", async () => {
    cameraMode = "ok";
    const { context, page, errors } = await openAuthedPage(VIEWPORTS[0]);
    try {
      await page.getByRole("button", { name: "Confirmar mesa livre" }).click();
      await waitForDialogSettled(page);
      await waitForLoadedCameraImage(page);

      await page.evaluate(() => {
        document.querySelector("dialog[open] .dlg-b").scrollTop = 0;
        document.querySelector("dialog[open] button.x")?.focus();
      });

      const visited = [];
      for (let i = 0; i < 8; i += 1) {
        await page.keyboard.press("Tab");
        visited.push(
          await page.evaluate(() => {
            const el = document.activeElement;
            const dlgB = document.querySelector("dialog[open] .dlg-b");
            const r = el.getBoundingClientRect();
            let top = 0;
            let bottom = window.innerHeight;
            for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
              const ov = getComputedStyle(n).overflowY;
              if (ov !== "visible") {
                const nr = n.getBoundingClientRect();
                top = Math.max(top, nr.top);
                bottom = Math.min(bottom, nr.bottom);
              }
            }
            const visH = Math.max(0, Math.min(r.bottom, bottom) - Math.max(r.top, top));
            return {
              isRefresh: Boolean(el.closest(".cam-tools")),
              isCheckbox: el.tagName === "INPUT" && el.type === "checkbox",
              isFooterClose: Boolean(el.closest(".dlg-f")) && el.textContent.trim() === "Fechar",
              rectH: Number(r.height.toFixed(1)),
              visH: Number(visH.toFixed(1)),
              scrollTop: Math.round(dlgB.scrollTop),
            };
          }),
        );
      }

      const refreshStep = visited.find((s) => s.isRefresh);
      const checkboxStep = visited.find((s) => s.isCheckbox);
      const footerStep = visited.find((s) => s.isFooterClose);
      assert.ok(refreshStep, "Tab walk never reached Atualizar button");
      assert.ok(refreshStep.visH >= refreshStep.rectH - 1, `Atualizar clipped on focus (${refreshStep.visH}/${refreshStep.rectH})`);
      assert.ok(checkboxStep, "Tab walk never reached checkbox");
      assert.ok(checkboxStep.scrollTop > 0, "Tab focus on checkbox did not scroll .dlg-b");
      assert.ok(checkboxStep.visH >= checkboxStep.rectH - 1, `Checkbox clipped on focus (${checkboxStep.visH}/${checkboxStep.rectH})`);
      assert.ok(footerStep, "Tab walk never reached footer Fechar button");
      assert.ok(footerStep.visH >= footerStep.rectH - 1, `Footer Fechar clipped on focus (${footerStep.visH}/${footerStep.rectH})`);
      assert.deepEqual(errors, [], "Tab walk produced console/CSP errors");
    } finally {
      await context.close();
    }
  });

  it("keeps 16:9 error fallback and retry controls reachable on 320x568 A+ and recovers", async () => {
    cameraMode = "error";
    const { context, page, errors } = await openAuthedPage(VIEWPORTS[0], { allowCameraErrors: true });
    try {
      await page.getByRole("button", { name: "Confirmar mesa livre" }).click();
      await waitForDialogSettled(page);
      await page.locator("dialog[open] .cam-fallback").waitFor();
      await page.locator("dialog[open] .alert-box.warn").waitFor();

      const m = await page.evaluate(measureDialogGeometry);
      assertNoOverflowOrErrors(m, errors, "BedConfirmModal error 320x568-font110");
      assert.ok(
        Math.abs(m.cam.rectH - m.cam.expected16x9H) <= 2,
        `Error state .cam collapsed to ${m.cam.rectH}px (expected ${m.cam.expected16x9H}px)`,
      );
      assert.ok(m.cam.visibleH >= m.cam.expected16x9H - 2, `Error state .cam clipped (${m.cam.visibleH}px)`);
      assert.equal(m.tag?.text, "Sem sinal");
      assert.ok(m.tag.clippedH <= 1, "Sem sinal tag clipped");
      assert.ok(m.refreshBtn && m.refreshBtn.visibleH >= 43 && m.refreshBtn.centerHitSelf, "Atualizar button unusable in error state");
      assert.ok(
        m.retryBtn && m.retryBtn.rectH >= 44 && m.retryBtn.visibleH >= 24 && m.retryBtn.centerHitSelf,
        `Tentar novamente button unusable in error state: ${JSON.stringify(m.retryBtn)} (cam=${JSON.stringify(m.cam)})`,
      );
      assert.equal(m.checkbox?.disabled, true, "Checkbox must remain disabled on camera error");

      // Scroll to bottom to verify disabled checkbox and footer remain reachable.
      await page.evaluate(() => {
        const body = document.querySelector("dialog[open] .dlg-b");
        body.scrollTop = body.scrollHeight;
      });
      const scrolled = await page.evaluate(measureDialogGeometry);
      assert.ok(scrolled.checkbox && scrolled.checkbox.visibleH >= scrolled.checkbox.rectH - 1);
      assert.equal(scrolled.footerBtns[0].centerHitSelf, true);

      // Recover camera and retry from the fallback button.
      cameraMode = "ok";
      await page.evaluate(() => {
        document.querySelector("dialog[open] .dlg-b").scrollTop = 0;
      });
      await page.locator("dialog[open] .cam-fallback button").click();
      await waitForLoadedCameraImage(page);
      const recovered = await page.evaluate(measureDialogGeometry);
      assert.equal(recovered.checkbox?.disabled, false, "Checkbox did not re-enable after recovery");
      assert.ok(recovered.img && recovered.img.visibleH >= recovered.cam.expected16x9H - 4);
    } finally {
      cameraMode = "ok";
      await context.close();
    }
  });

  it("preserves 16:9 geometry and Atualizar reachability when photo becomes stale on 320x568 A+", async () => {
    cameraMode = "ok";
    const { context, page, errors } = await openAuthedPage(VIEWPORTS[0], { installClock: true });
    try {
      await page.getByRole("button", { name: "Confirmar mesa livre" }).click();
      await waitForDialogSettled(page);
      // Allow the camera schedule check interval to fire under virtual clock.
      await page.clock.runFor(500);
      await waitForLoadedCameraImage(page);

      // Advance past FRAME_STALE_MS (30s) without waiting in wall-clock time.
      await page.clock.runFor(31_000);
      await page.locator("dialog[open] .cam-tag", { hasText: "Foto antiga" }).waitFor();

      const m = await page.evaluate(measureDialogGeometry);
      assertNoOverflowOrErrors(m, errors, "BedConfirmModal stale 320x568-font110");
      assert.ok(
        Math.abs(m.cam.rectH - m.cam.expected16x9H) <= 2,
        `Stale state .cam collapsed to ${m.cam.rectH}px`,
      );
      assert.ok(m.img && m.img.visibleH >= m.cam.expected16x9H - 4, `Stale image clipped (${m.img?.visibleH}px)`);
      assert.equal(m.tag?.text, "Foto antiga");
      assert.ok(m.tag.clippedH <= 1, "Foto antiga tag clipped");
      assert.ok(m.refreshBtn && m.refreshBtn.visibleH >= 43 && m.refreshBtn.centerHitSelf, "Atualizar unusable in stale state");
      assert.equal(m.checkbox?.disabled, true, "Checkbox must be disabled when photo is stale");

      // Refresh clears stale state and re-enables checkbox.
      const beforeRefresh = cameraRequests;
      await page.locator("dialog[open] .cam-tools button").click();
      await page.clock.runFor(500);
      await page.locator("dialog[open] .cam-tag", { hasText: "Snapshot" }).waitFor();
      await waitForLoadedCameraImage(page);
      assert.ok(cameraRequests > beforeRefresh, "Stale refresh did not fetch a new snapshot");
      const fresh = await page.evaluate(measureDialogGeometry);
      assert.equal(fresh.checkbox?.disabled, false, "Checkbox did not re-enable after stale refresh");
    } finally {
      await context.close();
    }
  });

  it("keeps 16:9 image and controls intact in CameraModal across all viewports and error state", async () => {
    cameraMode = "ok";
    for (const vp of VIEWPORTS) {
      const { context, page, errors } = await openAuthedPage(vp);
      try {
        await page.getByRole("button", { name: `Ampliar câmera de ${PRINTER_NAME}` }).click();
        await waitForDialogSettled(page);
        await waitForLoadedCameraImage(page, "dialog.cam-dlg[open]");

        const m = await page.evaluate(measureDialogGeometry);
        assertNoOverflowOrErrors(m, errors, `CameraModal loaded ${vp.name}`);
        assert.ok(
          Math.abs(m.cam.rectH - m.cam.expected16x9H) <= 2,
          `CameraModal ${vp.name}: .cam height ${m.cam.rectH}px diverged from 16:9 (${m.cam.expected16x9H}px)`,
        );
        assert.ok(m.cam.visibleH >= m.cam.expected16x9H - 2, `CameraModal ${vp.name}: .cam clipped`);
        assert.ok(m.img && m.img.naturalW === IMG_W && m.img.naturalH === IMG_H);
        assert.ok(m.img.visibleH >= m.cam.expected16x9H - 4, `CameraModal ${vp.name}: image clipped`);
        assert.ok(m.tag && m.tag.clippedH <= 1, `CameraModal ${vp.name}: tag clipped`);
        assert.equal(m.closeBtn?.centerHitSelf, true, `CameraModal ${vp.name}: close button obstructed`);

        // Ensure "Atualizar quadro" is reachable (scrolling .dlg-b if needed).
        let meta = m;
        if (m.dlgB.canScrollY && (!m.modalRefreshBtn || !m.modalRefreshBtn.centerHitSelf)) {
          await page.evaluate(() => {
            const body = document.querySelector("dialog[open] .dlg-b");
            body.scrollTop = body.scrollHeight;
          });
          meta = await page.evaluate(measureDialogGeometry);
        }
        assert.ok(
          meta.modalRefreshBtn &&
            meta.modalRefreshBtn.visibleH >= meta.modalRefreshBtn.rectH - 1 &&
            meta.modalRefreshBtn.centerHitSelf,
          `CameraModal ${vp.name}: Atualizar quadro unusable`,
        );
      } finally {
        await context.close();
      }
    }

    // Error state inside CameraModal on 320x568 A+ must also keep 16:9 frame and controls.
    const { context, page, errors } = await openAuthedPage(VIEWPORTS[0], { allowCameraErrors: true });
    try {
      await page.getByRole("button", { name: `Ampliar câmera de ${PRINTER_NAME}` }).click();
      await waitForDialogSettled(page);
      await waitForLoadedCameraImage(page, "dialog.cam-dlg[open]");

      cameraMode = "error";
      await page.getByRole("button", { name: "Atualizar quadro" }).click();
      await page.locator("dialog.cam-dlg[open] .cam-fallback").waitFor();

      const m = await page.evaluate(measureDialogGeometry);
      assertNoOverflowOrErrors(m, errors, "CameraModal error 320x568-font110");
      assert.ok(Math.abs(m.cam.rectH - m.cam.expected16x9H) <= 2, `CameraModal error .cam height ${m.cam.rectH}px`);
      assert.ok(
        m.retryBtn && m.retryBtn.rectH >= 44 && m.retryBtn.visibleH >= 24 && m.retryBtn.centerHitSelf,
        `CameraModal retry button unusable: ${JSON.stringify(m.retryBtn)} (cam=${JSON.stringify(m.cam)})`,
      );
      assert.ok(m.modalRefreshBtn && m.modalRefreshBtn.centerHitSelf, "CameraModal Atualizar quadro unusable");
    } finally {
      cameraMode = "ok";
      await context.close();
    }
  });

  it("never confirms the bed or starts a print job during layout verification", () => {
    const jobs = hub.services.prints.listJobs();
    assert.equal(jobs.length, 0, "Layout test must never start a print job");
    const printer = hub.services.printers.requirePrinter(printerId);
    assert.equal(printer.bedState, "unknown", "Layout test must never mutate bed confirmation state");
  });
});
