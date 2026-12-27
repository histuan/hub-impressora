// Walks the compiled web UI against an in-memory Hub with mock printers and saves
// one screenshot per screen and viewport, plus a report of measurable layout problems.
//
// Local use (needs Google Chrome; the package is not added to package.json):
//   npm run build
//   npm install --no-save playwright-core@1.66.0
//   node scripts/ui-screenshots.mjs [output-dir]
//
// The output directory must not exist yet. Without an argument, a new one is created under out/.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOutputDir, resolveOutputDir } from "./ui-screenshots-output.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURES = path.join(REPO_ROOT, "packages", "gcode", "test", "fixtures");

const K1 = "mock-k1-max";
const ENDER = "mock-ender-3-v2";
const PHONE = { isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const VIEWPORTS = [
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "390x844", width: 390, height: 844, ...PHONE },
  { name: "320x568-font110", width: 320, height: 568, fontScale: "110", ...PHONE },
];

// Runs inside the page. Keep it self-contained.
function inspectPage() {
  const root = document.documentElement;
  const scope = document.querySelector("dialog[open]") ?? document.body;
  const describe = (el) => {
    const text = (el.innerText || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
    return `${el.tagName.toLowerCase()}${[...el.classList].map((c) => `.${c}`).join("")} "${text.slice(0, 40)}"`;
  };
  // 2px also skips the 1px screen-reader-only elements.
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 2 && box.height > 2 && el.checkVisibility({ visibilityProperty: true });
  };
  // The skip link stays off screen until it receives keyboard focus.
  const controls = [
    ...scope.querySelectorAll("a[href]:not(.skip-link), button, input, select, textarea"),
  ].filter(visible);

  const clipped = [...scope.querySelectorAll("*")].filter((el) => {
    const { overflowX, textOverflow } = getComputedStyle(el);
    return (
      (overflowX === "hidden" || overflowX === "clip") &&
      textOverflow !== "ellipsis" &&
      el.scrollWidth > el.clientWidth + 1 &&
      visible(el)
    );
  });

  // Text drawn behind a button or link it does not belong to. Inputs are left out
  // because icons and hints sit over them on purpose, and so are fixed and sticky
  // bars because content is meant to scroll under them.
  const inFloatingBar = (el) => {
    for (let n = el; n && n !== scope; n = n.parentElement) {
      if (["fixed", "sticky"].includes(getComputedStyle(n).position)) return true;
    }
    return false;
  };
  const clipToAncestors = (box, el) => {
    const area = { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (getComputedStyle(n).overflow === "visible") continue;
      const clip = n.getBoundingClientRect();
      area.left = Math.max(area.left, clip.left);
      area.top = Math.max(area.top, clip.top);
      area.right = Math.min(area.right, clip.right);
      area.bottom = Math.min(area.bottom, clip.bottom);
    }
    return area;
  };
  const controlAreas = controls
    .filter((el) => el.matches("a, button") && !inFloatingBar(el))
    .map((el) => ({ el, area: clipToAncestors(el.getBoundingClientRect(), el) }));
  const overlapped = new Set();
  const texts = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const owner = texts.currentNode.parentElement;
    if (!texts.currentNode.data.trim() || !visible(owner) || inFloatingBar(owner)) continue;
    const range = document.createRange();
    range.selectNodeContents(texts.currentNode);
    for (const line of range.getClientRects()) {
      const text = clipToAncestors(line, owner);
      for (const { el, area } of controlAreas) {
        if (el.contains(owner) || owner.contains(el)) continue;
        const width = Math.min(text.right, area.right) - Math.max(text.left, area.left);
        const height = Math.min(text.bottom, area.bottom) - Math.max(text.top, area.top);
        if (width > 3 && height > 3) overlapped.add(`${describe(owner)} behind ${describe(el)}`);
      }
    }
  }

  const scrollTop = window.scrollY;
  const covered = [];
  for (const el of controls) {
    el.scrollIntoView({ block: "center", behavior: "instant" });
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    if (!hit || (!el.contains(hit) && !hit.contains(el) && !el.closest("label")?.contains(hit))) {
      covered.push(`${describe(el)} under ${hit ? describe(hit) : "nothing (outside the viewport)"}`);
    }
  }
  window.scrollTo({ top: scrollTop, behavior: "instant" });

  return {
    overflowX: root.scrollWidth - root.clientWidth,
    clipped: clipped.map(describe),
    overlapped: [...overlapped],
    covered,
  };
}

async function saveScreenshot(page, file, options = {}) {
  const png = await page.screenshot({ type: "png", ...options });
  fs.writeFileSync(file, png, { flag: "wx" });
}

async function shoot(view, name) {
  const { page, size, errors, outDir, report } = view;
  const file = path.join(outDir, size, name);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await saveScreenshot(page, `${file}.png`, { animations: "disabled" });
  const continuesBelow = await page.evaluate(() => {
    const { scrollHeight, clientHeight } = document.documentElement;
    return !document.querySelector("dialog[open]") && scrollHeight > clientHeight + 1;
  });
  if (continuesBelow) {
    await saveScreenshot(page, `${file}-full.png`, {
      animations: "disabled",
      fullPage: true,
      // The fixed bottom bar would be drawn over the middle of the long image.
      style: ".bnav { display: none !important; }",
    });
  }
  // Last, because it scrolls the page.
  const findings = await page.evaluate(inspectPage);
  report.push({ size, screen: name, ...findings, errors: errors.splice(0) });
}

async function shootAll(views, name, prepare) {
  for (const view of views) {
    await prepare(view.page);
    await shoot(view, name);
  }
}

const open = (url) => (page) => page.goto(url, { waitUntil: "networkidle" });

async function pickFile(page, fixture) {
  await page.setInputFiles(".drop input[type=file]", path.join(FIXTURES, fixture));
  await page.locator(".picked-file").waitFor();
  await page.getByText("Validando arquivo no servidor…").waitFor({ state: "hidden" });
}

async function openBedModal(page) {
  await page.locator(".report-card").getByRole("button", { name: "Confirmar mesa livre" }).click();
  await page.locator("dialog[open] .chk").waitFor();
}

async function goToBedStep2(page) {
  await page.locator("dialog[open] .chk").click();
  await page.locator("dialog[open]").getByRole("button", { name: "Continuar" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Voltar" }).waitFor();
}

async function openView(browser, baseURL, { name, fontScale, width, height, ...options }) {
  const context = await browser.newContext({
    baseURL,
    viewport: { width, height },
    locale: "pt-BR",
    timezoneId: "America/Fortaleza",
    reducedMotion: "reduce",
    ...(fontScale
      ? {
          storageState: {
            cookies: [],
            origins: [{ origin: baseURL, localStorage: [{ name: "lapin_font_scale", value: fontScale }] }],
          },
        }
      : {}),
    ...options,
  });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      console.error(`[csp] ${e.effectiveDirective} blocked ${e.blockedURI} at ${e.sourceFile.split("/").pop()}:${e.lineNumber}`);
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(`uncaught: ${err.message}`));
  page.on("console", (msg) => {
    // The session probe before login always answers 401.
    if (msg.type() === "error" && !msg.location().url.includes("/api/auth/me")) {
      errors.push(msg.text());
    }
  });
  return { page, size: name, errors };
}

export async function call(request, method, url, options) {
  const res = await request.fetch(url, { method, ...options });
  if (!res.ok()) throw new Error(`${method} ${url.split("?")[0]} answered ${res.status()}`);
  try {
    return await res.json();
  } catch {
    throw new Error(`${method} ${url.split("?")[0]} returned invalid JSON`);
  }
}

const gcodePart = (fixture) => ({
  multipart: {
    file: {
      name: path.basename(fixture),
      mimeType: "text/plain",
      buffer: fs.readFileSync(path.join(FIXTURES, fixture)),
    },
  },
});

async function waitUntil(description, check) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting until ${description}`);
}

async function walk({ browser, hub, baseURL, password, views, outDir, report }) {
  for (const viewport of VIEWPORTS) {
    fs.mkdirSync(path.join(outDir, viewport.name));
    views.push({ ...(await openView(browser, baseURL, viewport)), outDir, report });
  }

  // 1. Fresh installation, both beds unconfirmed.
  await shootAll(views, "01-login", open("/"));
  await shootAll(views, "02-dashboard-idle", async (page) => {
    await page.fill("#login-username", "admin");
    await page.fill("#login-password", password);
    await page.click(".login-form button[type=submit]");
    await page.locator(".kpi-strip").waitFor();
    await page.waitForLoadState("networkidle");
  });
  await shootAll(views, "03-upload-empty", open("/upload"));
  await shootAll(views, "04-upload-approved", (page) => pickFile(page, "real/k1-max-orcaslicer-pla.gcode"));
  await shootAll(views, "05-bed-confirm-step1", openBedModal);
  await shootAll(views, "06-bed-confirm-step2", goToBedStep2);
  await shootAll(views, "07-upload-rejected", async (page) => {
    await open("/upload")(page);
    await pickFile(page, "truncated.gcode");
  });

  // 2. K1 Max printing slowly (about two minutes), Ender finished, four items queued.
  const { page } = views[0];
  const admin = page.request;
  await call(admin, "PATCH", `/api/printers/${K1}`, {
    data: { connectionConfig: { type: "mock", preset: "k1-max", speedMultiplier: 1 } },
  });
  await call(admin, "POST", "/api/users", {
    data: { username: "john.doe", displayName: "John Doe", password, role: "member" },
  });
  const memberContext = await browser.newContext({ baseURL });
  const member = memberContext.request;
  await call(member, "POST", "/api/auth/login", { data: { username: "john.doe", password } });

  await call(member, "POST", `/api/printers/${ENDER}/bed/confirm`, {
    data: { mode: "local", confirmedTwice: true },
  });
  await call(member, "POST", `/api/printers/${ENDER}/print?confirmWarnings=true`, gcodePart("real/ender3v2-cura-petg.gcode"));
  await waitUntil("the Ender print finishes", async () => {
    const { printer } = await call(member, "GET", `/api/printers/${ENDER}`);
    return printer.profile.bedState === "occupied";
  });

  await open("/upload")(page);
  await pickFile(page, "real/k1-max-orcaslicer-pla.gcode");
  await openBedModal(page);
  await goToBedStep2(page);
  await page.locator("dialog[open] .chk").click();
  await page.locator("dialog[open]").getByRole("button", { name: "Confirmar mesa livre" }).click();
  await page.getByRole("button", { name: "Iniciar impressão" }).click();
  await page.waitForURL(`**/printers/${K1}`);

  const enqueue = (request, query, fixture) =>
    call(request, "POST", `/api/queue?targetScope=model&confirmWarnings=true&${query}`, gcodePart(fixture));
  await enqueue(admin, "copies=2&note=ABS%20preto%2C%20porta%20fechada", "real/k1-max-creality-print-abs.gcode");
  await enqueue(member, "copies=1", "k1-max-orca.gcode");
  await enqueue(member, "copies=1", "real/ender3v2-orcaslicer-pla.gcode");

  await waitUntil("the K1 Max leaves the heating phase", async () => {
    const { printer } = await call(admin, "GET", `/api/printers/${K1}`);
    return printer.status.state === "printing";
  });
  await shootAll(views, "08-dashboard-printing", open("/"));
  await shootAll(views, "09-queue-drawer", async (page) => {
    await page.locator(".ph-head-acts button").click();
    await page.locator("#queue-drawer[open] [data-qid]").first().waitFor();
  });
  await shootAll(views, "10-printer-detail", open(`/printers/${K1}`));

  // 3. The running print fails.
  hub.registry.getMockAdapter(K1).injectFault("Thermal runaway detected on extruder");
  await shootAll(views, "11-dashboard-fault", open("/"));
  await shootAll(views, "12-history", open("/history"));
  await shootAll(views, "13-profile", open("/profile"));
  await shootAll(views, "14-admin", open("/admin"));
}

function summarize(report, brand) {
  const screensByProblem = new Map();
  for (const { size, screen, overflowX, clipped, overlapped, covered, errors } of report) {
    const problems = new Set([
      ...(overflowX > 0 ? [`horizontal overflow of ${overflowX}px`] : []),
      ...clipped.map((c) => `clipped: ${c}`),
      ...overlapped.map((o) => `overlap: ${o}`),
      ...covered.map((c) => `covered: ${c}`),
      ...errors.map((e) => `console: ${e}`),
    ]);
    for (const problem of problems) {
      const text = problem.replace(/[|\n]/g, " ").slice(0, 300);
      screensByProblem.set(text, [...(screensByProblem.get(text) ?? []), `${screen} at ${size}`]);
    }
  }
  const rows = [...screensByProblem].map(([problem, screens]) => {
    const where = screens.length > 8 ? `${screens.length} of ${report.length} screens` : screens.join("<br>");
    return `| ${problem} | ${where} |`;
  });
  return `## UI screenshots (${brand})

${report.length} screens captured. Problems measured (they do not fail the run): ${rows.length}

| Problem | Where |
| :--- | :--- |
${rows.join("\n")}
`;
}

const loadRuntime = async () => ({
  ...(await import("playwright-core")),
  ...(await import("../apps/hub/dist/index.js")),
});

export async function run({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  repoRoot = REPO_ROOT,
  brand = process.env.PRINT_HUB_BRAND,
  load = loadRuntime,
  capture = walk,
} = {}) {
  // Refused before the Hub, Chrome or any directory is touched.
  const outDir = resolveOutputDir(argv, { repoRoot, cwd });
  const { chromium, createHubApp, loadHubConfig } = await load();
  createOutputDir(outDir, { repoRoot });
  console.log(`Saving screenshots to ${outDir}`);

  const gcodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-screenshots-"));
  const password = crypto.randomBytes(18).toString("base64url");
  // Playwright quotes typed values and request headers in its errors. These two are the
  // only credentials of the run.
  const redact = (text) =>
    text.replaceAll(password, "[REDACTED]").replace(/(lapin_session=)[^;\s"'\\]+/g, "$1[REDACTED]");

  const report = [];
  const views = [];
  let hub;
  let browser;
  let failure;
  try {
    // Only these values reach the Hub, so a local .env or a real printer is never used.
    hub = await createHubApp(
      loadHubConfig({
        PRINT_HUB_BRAND: brand,
        LAPIN_DB_PATH: ":memory:",
        LAPIN_GCODE_DIR: gcodeDir,
        LAPIN_SEED_MOCK_PRINTERS: "true",
        LAPIN_ADMIN_USERNAME: "admin",
        LAPIN_ADMIN_PASSWORD: password,
      }),
    );
    const baseURL = await hub.app.listen({ host: "127.0.0.1", port: 0 });
    browser = await chromium.launch({ channel: "chrome" });
    await capture({ browser, hub, baseURL, password, views, outDir, report });
  } catch (err) {
    failure = err;
    for (const { page, size } of views) {
      await saveScreenshot(page, path.join(outDir, `error-${size}.png`)).catch(() => undefined);
    }
  }
  // Every step runs, and the first failure is the one reported.
  for (const release of [
    () => browser?.close(),
    () => hub?.close(),
    () => fs.rmSync(gcodeDir, { recursive: true, force: true }),
  ]) {
    try {
      await release();
    } catch (err) {
      failure ??= err;
    }
  }

  const reportJson = redact(JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, "report.json"), reportJson, { flag: "wx" });
  const summary = summarize(JSON.parse(reportJson), brand ?? "seal");
  fs.writeFileSync(path.join(outDir, "summary.md"), summary, { flag: "wx" });
  console.log(summary);

  if (failure) {
    failure.message = redact(failure.message);
    failure.stack = redact(failure.stack);
    throw failure;
  }
  console.log(`Saved ${report.length} screens to ${outDir}`);
}

if (import.meta.main) await run();
