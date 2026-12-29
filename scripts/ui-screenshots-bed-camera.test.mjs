// Real-Chrome geometry regression tests for BedConfirmModal and CameraModal
// with a loopback synthetic camera (no real printer, external network, or
// private image). Fails loudly if playwright-core, Chrome, or camera is missing.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright-core";
import { getBrandProfile } from "../packages/shared/dist/index.js";
import { createHubApp, loadHubConfig } from "../apps/hub/dist/index.js";

const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const TALL_VIEWPORTS = [
  { name: "320x568-font110", width: 320, height: 568, fontScale: "110", ...PHONE },
  { name: "320x568-font100", width: 320, height: 568, fontScale: "100", ...PHONE },
  { name: "390x844", width: 390, height: 844, ...PHONE },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "1440x900", width: 1440, height: 900 },
];
const LANDSCAPE_PHONE = { name: "844x390", width: 844, height: 390, ...PHONE };

const IMG_W = 320;
const IMG_H = 180;
const PRINTER_NAME = "Bancada 02 (Ender-3 V2)";

// Runs inside Chrome; measures real boxes, visible object-fit scene fraction, and overlaps.
function measureDialog() {
  const dlg = document.querySelector("dialog[open]");
  const dlgB = dlg?.querySelector(".dlg-b");
  const cam = dlgB?.querySelector(".cam");
  if (!dlg || !dlgB || !cam) throw new Error("Open dialog is missing .dlg-b or .cam");

  const round = (n) => Number(n.toFixed(2));
  const inter = (a, b) => {
    const left = Math.max(a.left, b.left), top = Math.max(a.top, b.top);
    const right = Math.min(a.right, b.right), bottom = Math.min(a.bottom, b.bottom);
    return { left, top, right, bottom, w: Math.max(0, right - left), h: Math.max(0, bottom - top) };
  };
  const vp = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  const dlgBVis = inter(dlgB.getBoundingClientRect(), vp);
  const camRect = cam.getBoundingClientRect();
  const cs = getComputedStyle(cam);
  const camInnerVis = inter(
    {
      left: camRect.left + parseFloat(cs.borderLeftWidth),
      top: camRect.top + parseFloat(cs.borderTopWidth),
      right: camRect.right - parseFloat(cs.borderRightWidth),
      bottom: camRect.bottom - parseFloat(cs.borderBottomWidth),
    },
    dlgBVis,
  );

  const boxOf = (el, clip) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const v = inter(r, clip);
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      text: (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " "),
      disabled: "disabled" in el ? Boolean(el.disabled) : false,
      w: round(r.width), h: round(r.height), visW: round(v.w), visH: round(v.h),
      clippedW: round(Math.max(0, r.width - v.w)), clippedH: round(Math.max(0, r.height - v.h)),
      hitSelf: Boolean(hit && (el.contains(hit) || hit.contains(el) || el.closest("label")?.contains(hit))),
      hitDesc: hit ? `${hit.tagName.toLowerCase()}.${[...hit.classList].join(".")}` : "null",
    };
  };

  const img = cam.querySelector("img.cam-img");
  let imgInfo = null;
  if (img && !img.hidden) {
    const r = img.getBoundingClientRect();
    const scale = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
    const drawnW = img.naturalWidth * scale, drawnH = img.naturalHeight * scale;
    const vis = inter(
      { left: r.left + (r.width - drawnW) / 2, top: r.top + (r.height - drawnH) / 2, right: r.left + (r.width + drawnW) / 2, bottom: r.top + (r.height + drawnH) / 2 },
      camInnerVis,
    );
    imgInfo = {
      naturalW: img.naturalWidth, naturalH: img.naturalHeight,
      visW: round(vis.w), visH: round(vis.h),
      visibleFraction: drawnW * drawnH > 0 ? Number(((vis.w * vis.h) / (drawnW * drawnH)).toFixed(3)) : 0,
    };
  }

  const overlays = [...cam.querySelectorAll(".cam-tag, .cam-tools button")].map((el) => ({
    el, desc: `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}`, rect: inter(el.getBoundingClientRect(), camInnerVis),
  }));
  const overlaps = [];
  for (const item of cam.querySelectorAll(".cam-fallback .cam-empty-ic, .cam-fallback strong, .cam-fallback span, .cam-fallback button")) {
    const vis = inter(item.getBoundingClientRect(), camInnerVis);
    if (vis.w <= 0 || vis.h <= 0) continue;
    for (const ov of overlays) {
      if (ov.el.contains(item) || item.contains(ov.el)) continue;
      const hit = inter(vis, ov.rect);
      if (hit.w > 1 && hit.h > 1) overlaps.push(`${item.tagName.toLowerCase()} overlaps ${ov.desc} (${round(hit.w)}x${round(hit.h)}px)`);
    }
  }

  const sub = dlg.querySelector(".dlg-sub");
  const subLines = sub
    ? (() => {
        const r = document.createRange();
        r.selectNodeContents(sub);
        const tops = [];
        for (const rect of r.getClientRects()) {
          if (rect.width > 0 && !tops.some((t) => Math.abs(t - rect.top) <= 2)) tops.push(rect.top);
        }
        return tops.length;
      })()
    : 0;

  return {
    title: document.title,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    dlgOverflowX: dlg.scrollWidth - dlg.clientWidth,
    dlgBOverflowX: dlgB.scrollWidth - dlgB.clientWidth,
    subLines,
    dlgB: { clientH: dlgB.clientHeight, scrollH: dlgB.scrollHeight, scrollTop: Math.round(dlgB.scrollTop), canScrollY: dlgB.scrollHeight > dlgB.clientHeight + 1 },
    cam: { w: round(camRect.width), h: round(camRect.height), expected16x9H: round((camRect.width * 9) / 16), visH: round(inter(camRect, dlgBVis).h) },
    img: imgInfo,
    tag: boxOf(cam.querySelector(".cam-tag"), camInnerVis),
    refreshBtn: boxOf(cam.querySelector(".cam-tools button"), camInnerVis),
    retryBtn: boxOf(cam.querySelector(".cam-fallback button"), camInnerVis),
    modalRefreshBtn: boxOf(dlgB.querySelector(".cam-modal-meta button"), dlgBVis),
    fallbackTitle: boxOf(cam.querySelector(".cam-fallback strong"), camInnerVis),
    fallbackHint: boxOf(cam.querySelector(".cam-fallback .cam-empty-copy span"), camInnerVis),
    checkbox: boxOf(dlgB.querySelector('input[type="checkbox"]'), dlgBVis),
    closeBtn: boxOf(dlg.querySelector("button.x"), vp),
    footerBtns: [...dlg.querySelectorAll(".dlg-f button")].map((b) => boxOf(b, vp)),
    overlaps,
  };
}

async function generateTestPng(browser) {
  const page = await browser.newPage();
  try {
    const b64 = await page.evaluate(({ w, h }) => {
      const c = Object.assign(document.createElement("canvas"), { width: w, height: h });
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#3791c3";
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = "#bedcf5";
      ctx.lineWidth = 2;
      for (let x = 0; x <= w; x += 32) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
      for (let y = 0; y <= h; y += 32) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
      ctx.strokeStyle = "#f5a523";
      ctx.lineWidth = 16;
      ctx.strokeRect(8, 8, w - 16, h - 16);
      return c.toDataURL("image/png").split(",")[1];
    }, { w: IMG_W, h: IMG_H });
    return Buffer.from(b64, "base64");
  } finally {
    await page.close();
  }
}

function assertBoxVisible(ctrl, label, { minH = 0, minW = 0, hit = true } = {}) {
  assert.ok(ctrl, `${label}: element missing`);
  assert.ok(ctrl.h >= minH && ctrl.w >= minW, `${label}: size ${ctrl.w}x${ctrl.h}px below ${minW}x${minH}px`);
  assert.ok(ctrl.clippedH <= 1 && ctrl.clippedW <= 1, `${label}: clipped (${ctrl.visW}x${ctrl.visH} of ${ctrl.w}x${ctrl.h})`);
  if (hit) assert.equal(ctrl.hitSelf, true, `${label}: center blocked by ${ctrl.hitDesc}`);
}

describe("Modal camera geometry in real Chrome", () => {
  const gcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bed-cam-layout-"));
  const password = crypto.randomBytes(18).toString("base64url");

  let cameraServer, cameraMode = "ok", cameraRequests = 0;
  let hub, baseURL, browser, sessionCookie, printerId, expectedProductName;

  before(async () => {
    browser = await chromium.launch({ channel: "chrome" });
    const testPng = await generateTestPng(browser);
    cameraServer = http.createServer((_req, res) => {
      cameraRequests += 1;
      if (cameraMode === "error") { res.writeHead(503).end(); return; }
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(testPng);
    });
    await new Promise((resolve, reject) => cameraServer.once("error", reject).listen(0, "127.0.0.1", resolve));

    hub = await createHubApp(loadHubConfig({
      PRINT_HUB_BRAND: process.env.PRINT_HUB_BRAND,
      LAPIN_DB_PATH: ":memory:",
      LAPIN_GCODE_DIR: gcodeDir,
      LAPIN_SEED_MOCK_PRINTERS: "false",
      LAPIN_ADMIN_USERNAME: "admin",
      LAPIN_ADMIN_PASSWORD: password,
    }));
    expectedProductName = getBrandProfile(hub.config.brand).productName;
    const admin = hub.services.auth.listUsers()[0];
    printerId = (await hub.services.printers.createPrinter(admin, {
      name: PRINTER_NAME, model: "Creality Ender-3 V2",
      bedX: 220, bedY: 220, bedZ: 250, maxNozzleTemp: 250, maxBedTemp: 100,
      connectionConfig: { type: "mock", preset: "ender-3-v2", speedMultiplier: 1 },
      cameraUrl: `http://127.0.0.1:${cameraServer.address().port}/snapshot.png`,
      maintenanceMode: false,
    })).id;
    baseURL = await hub.app.listen({ host: "127.0.0.1", port: 0 });

    const authCtx = await browser.newContext({ baseURL });
    try {
      const res = await authCtx.request.post("/api/auth/login", { data: { username: "admin", password }, headers: { origin: baseURL } });
      assert.equal(res.status(), 200, "Admin login failed");
      sessionCookie = (await authCtx.storageState()).cookies.find((c) => c.name === "lapin_session");
      assert.ok(sessionCookie, "Session cookie was not issued");
    } finally {
      await authCtx.close();
    }
  });

  after(async () => {
    let err;
    for (const release of [
      () => browser?.close(),
      () => hub?.close(),
      () => new Promise((r) => (cameraServer ? (cameraServer.closeAllConnections?.(), cameraServer.close(() => r())) : r())),
      () => fs.rmSync(gcodeDir, { recursive: true, force: true }),
    ]) {
      try { await release(); } catch (e) { err ??= e; }
    }
    if (err) throw err;
  });

  async function withDialog(vp, triggerName, fn, { allowCameraErrors = false, installClock = false } = {}) {
    const { fontScale, width, height, ...rest } = vp;
    const context = await browser.newContext({
      baseURL, viewport: { width, height }, locale: "pt-BR", timezoneId: "America/Fortaleza", reducedMotion: "reduce",
      storageState: {
        cookies: [sessionCookie],
        origins: fontScale ? [{ origin: baseURL, localStorage: [{ name: "lapin_font_scale", value: fontScale }] }] : [],
      },
      ...rest,
    });
    await context.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => console.error(`[csp] ${e.effectiveDirective} blocked ${e.blockedURI}`));
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    if (installClock) await page.clock.install();
    const errors = [];
    page.on("pageerror", (e) => errors.push(`uncaught: ${e.message}`));
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const url = msg.location().url ?? "";
      if (url.includes("/api/auth/me") || (allowCameraErrors && url.includes("/camera/snapshot"))) return;
      errors.push(msg.text());
    });
    try {
      await page.goto("/", { waitUntil: "networkidle" });
      await page.getByRole("button", { name: triggerName }).click();
      await page.locator("dialog[open]").waitFor();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.allSettled(document.querySelector("dialog[open]")?.getAnimations().map((a) => a.finished) ?? []);
      });
      await fn(page, errors);
    } finally {
      await context.close();
    }
  }

  const waitImage = (page, { sel = "dialog[open]", notSrc = null } = {}) =>
    page.waitForFunction(
      ({ s, prev, w, h }) => {
        const img = document.querySelector(`${s} .cam img.cam-img`);
        return Boolean(img && !img.hidden && img.complete && img.naturalWidth === w && img.naturalHeight === h && (!prev || img.getAttribute("src") !== prev));
      },
      { s: sel, prev: notSrc, w: IMG_W, h: IMG_H },
    );

  const scrollBody = (page, bottom) =>
    page.evaluate((b) => { const el = document.querySelector("dialog[open] .dlg-b"); el.scrollTop = b ? el.scrollHeight : 0; }, bottom);

  function assertClean(m, errors, label) {
    assert.ok(m.title.includes(expectedProductName), `${label}: unexpected title "${m.title}"`);
    assert.deepEqual(errors, [], `${label}: console/CSP errors`);
    assert.ok(m.overflowX <= 0 && m.dlgOverflowX <= 1 && m.dlgBOverflowX <= 1, `${label}: horizontal overflow (${m.overflowX}/${m.dlgOverflowX}/${m.dlgBOverflowX})`);
    assert.deepEqual(m.overlaps, [], `${label}: overlap inside .cam`);
  }

  function assertLoaded16x9(m, label) {
    assert.ok(Math.abs(m.cam.h - m.cam.expected16x9H) <= 2, `${label}: .cam ${m.cam.h}px != 16:9 (${m.cam.expected16x9H}px)`);
    assert.ok(m.cam.visH >= m.cam.expected16x9H - 2, `${label}: .cam clipped (${m.cam.visH}/${m.cam.expected16x9H}px)`);
    assert.ok(m.img && m.img.naturalW === IMG_W && m.img.naturalH === IMG_H, `${label}: image not decoded`);
    assert.ok(m.img.visibleFraction >= 0.99 && m.img.visH >= m.cam.expected16x9H - 4, `${label}: image clipped (${m.img.visH}px, frac=${m.img.visibleFraction})`);
    assertBoxVisible(m.tag, `${label} .cam-tag`, { hit: false });
  }

  function assertErrorFallback(m, errors, label) {
    assertClean(m, errors, label);
    assert.equal(m.tag?.text, "Sem sinal");
    assertBoxVisible(m.tag, `${label} Sem sinal`, { hit: false });
    assert.equal(m.refreshBtn, null, `${label}: redundant corner refresh button shown on error`);
    assertBoxVisible(m.fallbackTitle, `${label} error title`, { minH: 18, hit: false });
    assertBoxVisible(m.fallbackHint, `${label} error hint`, { minH: 16, hit: false });
    assertBoxVisible(m.retryBtn, `${label} Tentar novamente`, { minH: 44, minW: 44 });
  }

  it("keeps 16:9 photo, Atualizar button, and scrollable checkbox usable in BedConfirmModal across viewports", async () => {
    cameraMode = "ok";
    for (const vp of TALL_VIEWPORTS) {
      const reqsBefore = cameraRequests;
      await withDialog(vp, "Confirmar mesa livre", async (page, errors) => {
        await waitImage(page);
        const m = await page.evaluate(measureDialog);
        assertClean(m, errors, `BedConfirmModal ${vp.name}`);
        assert.ok(cameraRequests > reqsBefore, `${vp.name}: loopback camera not requested`);
        if (vp.name === "320x568-font110") assert.ok(m.subLines >= 2, `Expected 2-line subtitle, got ${m.subLines}`);
        if (vp.name === "1440x900") assert.equal(m.subLines, 1, `Expected 1-line subtitle at 1440px, got ${m.subLines}`);

        assertLoaded16x9(m, `BedConfirmModal ${vp.name}`);
        const tap = vp.width <= 720 ? 44 : 30;
        assertBoxVisible(m.refreshBtn, `${vp.name} Atualizar`, { minH: tap, minW: tap });
        assert.equal(m.footerBtns.length, 2);
        assertBoxVisible(m.footerBtns[0], `${vp.name} Fechar`);
        assertBoxVisible(m.footerBtns[1], `${vp.name} Continuar`, { hit: false });
        assert.equal(m.footerBtns[1].disabled, true);
        assert.equal(m.checkbox?.disabled, false);

        if (m.dlgB.canScrollY) {
          await scrollBody(page, true);
          const scrolled = await page.evaluate(measureDialog);
          assert.ok(scrolled.dlgB.scrollTop > 0, `${vp.name}: .dlg-b did not scroll`);
          assertBoxVisible(scrolled.checkbox, `${vp.name} checkbox after scroll`);
          assertBoxVisible(scrolled.footerBtns[0], `${vp.name} Fechar after scroll`);
        } else {
          assertBoxVisible(m.checkbox, `${vp.name} checkbox`);
        }

        if (vp.name === "320x568-font110") {
          await scrollBody(page, false);
          const prevSrc = await page.locator("dialog[open] img.cam-img").getAttribute("src");
          const beforeRefresh = cameraRequests;
          await page.locator("dialog[open] .cam-tools button").click();
          await waitImage(page, { notSrc: prevSrc });
          assert.ok(cameraRequests > beforeRefresh, "Clicking Atualizar did not fetch a fresh snapshot");
        }
      });
    }
  });

  it("reaches Atualizar, auto-scrolled checkbox, and footer via Tab on 320x568 A+", async () => {
    cameraMode = "ok";
    await withDialog(TALL_VIEWPORTS[0], "Confirmar mesa livre", async (page, errors) => {
      await waitImage(page);
      await scrollBody(page, false);
      await page.locator("dialog[open] button.x").focus();

      const steps = [];
      for (let i = 0; i < 8; i += 1) {
        await page.keyboard.press("Tab");
        steps.push(await page.evaluate(() => {
          const el = document.activeElement, dlgB = document.querySelector("dialog[open] .dlg-b");
          const r = el.getBoundingClientRect();
          let top = 0, bottom = window.innerHeight;
          for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
            if (getComputedStyle(n).overflowY !== "visible") {
              const nr = n.getBoundingClientRect();
              top = Math.max(top, nr.top);
              bottom = Math.min(bottom, nr.bottom);
            }
          }
          return {
            refresh: Boolean(el.closest(".cam-tools")),
            checkbox: el.tagName === "INPUT" && el.type === "checkbox",
            close: Boolean(el.closest(".dlg-f")) && el.textContent.trim() === "Fechar",
            clipped: Math.max(0, r.height - Math.max(0, Math.min(r.bottom, bottom) - Math.max(r.top, top))),
            scrollTop: Math.round(dlgB.scrollTop),
          };
        }));
      }
      const ref = steps.find((s) => s.refresh), chk = steps.find((s) => s.checkbox), close = steps.find((s) => s.close);
      assert.ok(ref && ref.clipped <= 1, `Atualizar focus clipped (${ref?.clipped}px)`);
      assert.ok(chk && chk.scrollTop > 0 && chk.clipped <= 1, `Checkbox focus failed (scroll=${chk?.scrollTop}, clip=${chk?.clipped})`);
      assert.ok(close && close.clipped <= 1, `Footer Fechar focus clipped (${close?.clipped}px)`);
      assert.deepEqual(errors, []);
    });
  });

  it("shows non-overlapping error state with full 44px Tentar novamente on mobile and recovers", async () => {
    for (const vp of TALL_VIEWPORTS.slice(0, 2)) {
      cameraMode = "error";
      await withDialog(vp, "Confirmar mesa livre", async (page, errors) => {
        await page.locator("dialog[open] .cam-fallback").waitFor();
        await page.locator("dialog[open] .alert-box.warn").waitFor();
        const m = await page.evaluate(measureDialog);
        assertErrorFallback(m, errors, `BedConfirmModal error ${vp.name}`);
        assert.ok(m.cam.h >= m.cam.expected16x9H - 2, `${vp.name}: error .cam collapsed (${m.cam.h}px)`);
        assert.equal(m.checkbox?.disabled, true);

        await scrollBody(page, true);
        const scrolled = await page.evaluate(measureDialog);
        assertBoxVisible(scrolled.checkbox, `${vp.name} disabled checkbox after scroll`);
        assertBoxVisible(scrolled.footerBtns[0], `${vp.name} Fechar after scroll`);

        cameraMode = "ok";
        await scrollBody(page, false);
        await page.locator("dialog[open] .cam-fallback button").click();
        await waitImage(page);
        const recovered = await page.evaluate(measureDialog);
        assertLoaded16x9(recovered, `${vp.name} recovered`);
        assert.equal(recovered.checkbox?.disabled, false);
      }, { allowCameraErrors: true });
    }
    cameraMode = "ok";
  });

  it("keeps 16:9 photo and 44px Atualizar when photo turns stale on 320x568 A+ and blocks confirmation", async () => {
    cameraMode = "ok";
    await withDialog(TALL_VIEWPORTS[0], "Confirmar mesa livre", async (page, errors) => {
      await page.clock.runFor(500);
      await waitImage(page);
      const chk = page.locator('dialog[open] input[type="checkbox"]');
      const nextBtn = page.locator("dialog[open]").getByRole("button", { name: "Continuar" });
      await chk.check();
      assert.equal(await nextBtn.isDisabled(), false, "Continuar should enable once fresh photo is checked");
      await scrollBody(page, false);

      await page.clock.runFor(31_000);
      await page.locator("dialog[open] .cam-tag", { hasText: "Foto antiga" }).waitFor();

      const m = await page.evaluate(measureDialog);
      assertClean(m, errors, "BedConfirmModal stale");
      assertLoaded16x9(m, "BedConfirmModal stale");
      assert.equal(m.tag?.text, "Foto antiga");
      assertBoxVisible(m.refreshBtn, "Stale Atualizar", { minH: 44, minW: 44 });
      assert.equal(await chk.isChecked(), false, "Stale photo must uncheck confirmation");
      assert.equal(m.checkbox?.disabled, true);
      assert.equal(await nextBtn.isDisabled(), true, "Stale photo must disable Continuar");

      const prevSrc = await page.locator("dialog[open] img.cam-img").getAttribute("src");
      await page.locator("dialog[open] .cam-tools button").click();
      await page.clock.runFor(500);
      await page.locator("dialog[open] .cam-tag", { hasText: "Snapshot" }).waitFor();
      await waitImage(page, { notSrc: prevSrc });
      assert.equal((await page.evaluate(measureDialog)).checkbox?.disabled, false);
      assert.equal(await nextBtn.isDisabled(), true);
    }, { installClock: true });
  });

  it("preserves contextual keyboard focus across camera error and recovery without stealing focus", async () => {
    const activeLabel = (page) =>
      page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return "BODY";
        return (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().replace(/\s+/g, " ").slice(0, 60);
      });

    // 1. BedConfirmModal: Atualizar -> error moves focus to Tentar novamente -> recovery returns to Atualizar.
    cameraMode = "ok";
    await withDialog(TALL_VIEWPORTS[0], "Confirmar mesa livre", async (page, errors) => {
      await waitImage(page);
      const refreshBtn = page.locator("dialog[open] .cam-tools button");
      await refreshBtn.focus();
      cameraMode = "error";
      await page.keyboard.press("Enter");
      await page.locator("dialog[open] .cam-fallback").waitFor();
      assert.equal(await activeLabel(page), "Tentar novamente", "BedConfirmModal lost focus on camera error");

      cameraMode = "ok";
      await page.keyboard.press("Enter");
      await waitImage(page);
      assert.match(await activeLabel(page), /^Atualizar snapshot/, "BedConfirmModal lost focus on recovery");
      assert.deepEqual(errors, []);
    }, { allowCameraErrors: true });

    // 2. PrinterDetailPage (/printers/:id): automatic error while focused on Atualizar, recovery via Enter, and anti-steal.
    cameraMode = "ok";
    const ctx = await browser.newContext({
      baseURL, viewport: { width: 1024, height: 768 }, locale: "pt-BR", timezoneId: "America/Fortaleza", reducedMotion: "reduce",
      storageState: { cookies: [sessionCookie], origins: [] },
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10_000);
    await page.clock.install();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error" && !m.location().url?.includes("/camera/snapshot") && !m.location().url?.includes("/api/auth/me")) errors.push(m.text());
    });
    try {
      await page.goto(`/printers/${printerId}`, { waitUntil: "networkidle" });
      await page.clock.runFor(500);
      await waitImage(page, { sel: ".detail-cam-card" });

      // Automatic refresh failure while focus sits on Atualizar moves focus to Tentar novamente.
      await page.locator(".detail-cam-card .cam-tools button").focus();
      cameraMode = "error";
      await page.clock.runFor(8_500);
      await page.locator(".detail-cam-card .cam-fallback").waitFor();
      assert.equal(await activeLabel(page), "Tentar novamente", "Detail page lost focus on automatic camera error");

      // Enter on Tentar novamente recovers and returns focus to Atualizar.
      cameraMode = "ok";
      await page.keyboard.press("Enter");
      await page.clock.runFor(500);
      await waitImage(page, { sel: ".detail-cam-card" });
      assert.match(await activeLabel(page), /^Atualizar snapshot/, "Detail page lost focus on recovery");

      // Anti-steal: when focus is on another control, automatic error and recovery never steal focus.
      await page.getByRole("button", { name: "Confirmar mesa livre" }).focus();
      cameraMode = "error";
      await page.clock.runFor(8_500);
      await page.locator(".detail-cam-card .cam-fallback").waitFor();
      assert.equal(await activeLabel(page), "Confirmar mesa livre", "Camera error stole focus from another control");
      cameraMode = "ok";
      await page.clock.runFor(8_500);
      await waitImage(page, { sel: ".detail-cam-card" });
      assert.equal(await activeLabel(page), "Confirmar mesa livre", "Camera recovery stole focus from another control");

      // 3. Dashboard PrinterCard: automatic error while focused on Ampliar (.cam-expand), recovery, and anti-steal.
      await page.goto("/", { waitUntil: "networkidle" });
      await page.clock.runFor(500);
      await waitImage(page, { sel: "article.printer-card" });
      const triggerReturnRefresh = () =>
        page.evaluate(() => {
          Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });

      await page.locator("article.printer-card .cam-expand").focus();
      cameraMode = "error";
      await triggerReturnRefresh();
      await page.clock.runFor(500);
      await page.locator("article.printer-card .cam-fallback").waitFor();
      assert.equal(await activeLabel(page), "Tentar novamente", "Card lost focus from Ampliar on automatic error");

      cameraMode = "ok";
      await page.keyboard.press("Enter");
      await page.clock.runFor(500);
      await waitImage(page, { sel: "article.printer-card" });
      assert.match(await activeLabel(page), /^Ampliar câmera/, "Card lost focus returning to Ampliar");

      // Anti-steal on card when focus is on Confirmar mesa livre.
      await page.getByRole("button", { name: "Confirmar mesa livre" }).focus();
      cameraMode = "error";
      await triggerReturnRefresh();
      await page.clock.runFor(500);
      await page.locator("article.printer-card .cam-fallback").waitFor();
      assert.equal(await activeLabel(page), "Confirmar mesa livre", "Card error stole focus from another button");
      assert.deepEqual(errors, []);
    } finally {
      cameraMode = "ok";
      await ctx.close();
    }
  });

  it("preserves CameraModal on tall viewports, adapts to 844x390 landscape, and keeps error states clean", async () => {
    const trigger = `Ampliar câmera de ${PRINTER_NAME}`;
    cameraMode = "ok";
    for (const vp of [...TALL_VIEWPORTS, LANDSCAPE_PHONE]) {
      await withDialog(vp, trigger, async (page, errors) => {
        await waitImage(page, { sel: "dialog.cam-dlg[open]" });
        const m = await page.evaluate(measureDialog);
        assertClean(m, errors, `CameraModal ${vp.name}`);
        assertBoxVisible(m.closeBtn, `CameraModal ${vp.name} close`);
        assertBoxVisible(m.tag, `CameraModal ${vp.name} tag`, { hit: false });
        assert.ok(m.img && m.img.naturalW === IMG_W && m.img.naturalH === IMG_H);

        if (vp === LANDSCAPE_PHONE) {
          assert.equal(m.dlgB.canScrollY, false, "CameraModal 844x390 should fit without vertical scroll");
          assert.ok(m.img.visibleFraction >= 0.99 && m.img.visH >= 160, `CameraModal 844x390 image clipped (visH=${m.img.visH}, frac=${m.img.visibleFraction})`);
          assertBoxVisible(m.modalRefreshBtn, "CameraModal 844x390 Atualizar quadro", { minH: 44 });
        } else {
          assertLoaded16x9(m, `CameraModal ${vp.name}`);
          assertBoxVisible(m.modalRefreshBtn, `CameraModal ${vp.name} Atualizar quadro`, { minH: vp.width <= 720 ? 44 : 30 });
        }
      });
    }

    for (const vp of [TALL_VIEWPORTS[0], LANDSCAPE_PHONE]) {
      cameraMode = "ok";
      await withDialog(vp, trigger, async (page, errors) => {
        await waitImage(page, { sel: "dialog.cam-dlg[open]" });
        cameraMode = "error";
        await page.getByRole("button", { name: "Atualizar quadro" }).click();
        await page.locator("dialog.cam-dlg[open] .cam-fallback").waitFor();
        const m = await page.evaluate(measureDialog);
        assertErrorFallback(m, errors, `CameraModal error ${vp.name}`);
        assertBoxVisible(m.modalRefreshBtn, `CameraModal error ${vp.name} Atualizar quadro`, { minH: 44 });
        if (vp === LANDSCAPE_PHONE) assert.equal(m.dlgB.canScrollY, false, "CameraModal error 844x390 should fit without scroll");
      }, { allowCameraErrors: true });
    }
    cameraMode = "ok";
  });

  it("never confirms the bed or starts a print job", () => {
    assert.equal(hub.services.prints.listJobs().length, 0);
    assert.equal(hub.services.printers.requirePrinter(printerId).bedState, "unknown");
  });
});
