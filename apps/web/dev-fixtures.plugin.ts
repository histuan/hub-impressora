import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

export const DEV_FIXTURES_VIRTUAL_URL = "/@lapin-dev-fixtures/client.js";
const DEV_FIXTURES_RESOLVED_ID = "\0lapin-dev-fixtures-client";

export interface DevFixtureSpec {
  readonly id: string;
  readonly label: string;
  readonly filename: string;
  readonly relativePath: string;
}

export interface LoadedDevFixture {
  readonly id: string;
  readonly label: string;
  readonly filename: string;
  readonly content: string;
}

export const DEV_FIXTURE_SPECS: readonly DevFixtureSpec[] = [
  {
    id: "k1-max",
    label: "K1 Max (PLA)",
    filename: "k1-max-orcaslicer-pla.gcode",
    relativePath: "real/k1-max-orcaslicer-pla.gcode",
  },
  {
    id: "ender3v2",
    label: "Ender-3 V2 (PLA)",
    filename: "ender3v2-orcaslicer-pla.gcode",
    relativePath: "real/ender3v2-orcaslicer-pla.gcode",
  },
  {
    id: "k1-max-abs",
    label: "K1 Max ABS (260 C)",
    filename: "k1-max-creality-print-abs.gcode",
    relativePath: "real/k1-max-creality-print-abs.gcode",
  },
  {
    id: "no-metadata",
    label: "Sem metadados",
    filename: "no-metadata-valid.gcode",
    relativePath: "no-metadata-valid.gcode",
  },
  {
    id: "truncated",
    label: "Truncado",
    filename: "truncated.gcode",
    relativePath: "truncated.gcode",
  },
] as const;

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DIR =
  path.basename(PLUGIN_DIR) === "dist-test"
    ? path.resolve(PLUGIN_DIR, "../../..")
    : path.resolve(PLUGIN_DIR, "../..");
export const DEFAULT_FIXTURES_DIR = path.join(
  REPO_ROOT_DIR,
  "packages",
  "gcode",
  "test",
  "fixtures",
);

export function isDevFixturesEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env["LAPIN_DEV_FIXTURES"] === "1";
}

export function resolveDevApiTarget(
  rawTarget: string | undefined,
  fallback = "http://127.0.0.1:3000",
): string {
  const candidate = rawTarget?.trim();
  if (!candidate) {
    return fallback;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid LAPIN_DEV_API_TARGET URL: ${candidate}`);
  }
  const allowedHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
  if (parsed.protocol !== "http:" || !allowedHosts.has(parsed.hostname)) {
    throw new Error(
      `LAPIN_DEV_API_TARGET must use http:// on loopback (got ${candidate})`,
    );
  }
  return parsed.origin;
}

export function loadDevFixtures(
  fixturesDir: string = DEFAULT_FIXTURES_DIR,
): LoadedDevFixture[] {
  return DEV_FIXTURE_SPECS.map((spec) => {
    const fullPath = path.resolve(fixturesDir, spec.relativePath);
    if (!fs.existsSync(fullPath)) {
      throw new Error(
        `Missing dev upload fixture "${spec.id}" at ${fullPath}`,
      );
    }
    const content = fs.readFileSync(fullPath, "utf8");
    return {
      id: spec.id,
      label: spec.label,
      filename: spec.filename,
      content,
    };
  });
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function buildDevFixturesClientModule(
  fixtures: readonly LoadedDevFixture[],
): string {
  const serialized = escapeJsonForScript(fixtures);
  return `
const GUARD_KEY = Symbol.for("lapin.devFixtures.installed");
if (!window[GUARD_KEY]) {
  window[GUARD_KEY] = true;
  const FIXTURES = ${serialized};
  const HOST_ID = "lapin-dev-fixtures-host";
  let lastStatus = "";
  let syncQueued = false;

  function isUploadRoute() {
    return window.location.pathname.replace(/\\/+$/, "") === "/upload";
  }

  function findDropTarget() {
    const label = document.querySelector("label.drop");
    if (!label) return null;
    const input = label.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) return null;
    return { label, input };
  }

  function dispatchFixture(fixture, statusEl) {
    const target = findDropTarget();
    if (!target || target.input.disabled) {
      lastStatus = "Área de upload indisponível.";
      if (statusEl) statusEl.textContent = lastStatus;
      return;
    }

    const dt = new DataTransfer();
    const file = new File([fixture.content], fixture.filename, {
      type: "text/plain",
    });
    dt.items.add(file);

    const dropEvent = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
    });
    target.label.dispatchEvent(dropEvent);

    lastStatus = "Enviado: " + fixture.filename;
    if (statusEl) statusEl.textContent = lastStatus;
  }

  function createBar() {
    const host = document.createElement("div");
    host.id = HOST_ID;
    host.setAttribute("data-lapin-dev-fixtures", "true");
    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = [
      ":host { position: fixed; right: 16px; bottom: 16px; z-index: 9999; max-width: calc(100vw - 32px); font-family: system-ui, -apple-system, sans-serif; }",
      ".bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 10px 12px; border-radius: 10px; background: #141922; color: #f8fafc; border: 2px solid #ffcc3d; box-shadow: 0 8px 24px rgba(20, 25, 34, 0.28); }",
      ".title { font-size: 12px; font-weight: 700; letter-spacing: 0.02em; color: #ffcc3d; margin-right: 4px; }",
      "button { appearance: none; border: 1px solid rgba(255, 255, 255, 0.24); background: #232b38; color: #f8fafc; font-size: 12px; font-weight: 600; padding: 6px 10px; border-radius: 6px; cursor: pointer; }",
      "button:hover { background: #2f3a4d; border-color: #ffcc3d; }",
      "button:focus-visible { outline: 2px solid #ffcc3d; outline-offset: 2px; }",
      ".status { width: 100%; font-size: 11px; color: #cbd5e1; }",
    ].join("\\n");
    shadow.appendChild(style);

    const bar = document.createElement("aside");
    bar.className = "bar";
    bar.setAttribute("aria-label", "Arquivos de teste de G-code");

    const title = document.createElement("span");
    title.className = "title";
    title.textContent = "Arquivos de teste (DEV)";
    bar.appendChild(title);

    const statusEl = document.createElement("div");
    statusEl.className = "status";
    statusEl.textContent = lastStatus;

    for (const fixture of FIXTURES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = fixture.label;
      btn.setAttribute("data-dev-fixture", fixture.id);
      btn.addEventListener("click", () => dispatchFixture(fixture, statusEl));
      bar.appendChild(btn);
    }

    bar.appendChild(statusEl);
    shadow.appendChild(bar);
    return host;
  }

  function syncMount() {
    syncQueued = false;
    const shouldShow = isUploadRoute() && Boolean(findDropTarget());
    const existing = document.getElementById(HOST_ID);
    if (shouldShow && !existing) {
      document.body.appendChild(createBar());
    } else if (!shouldShow && existing) {
      existing.remove();
    }
  }

  function scheduleSync() {
    if (syncQueued) return;
    syncQueued = true;
    queueMicrotask(syncMount);
  }

  const origPushState = window.history.pushState.bind(window.history);
  window.history.pushState = function patchedPushState(...args) {
    const result = origPushState(...args);
    scheduleSync();
    return result;
  };

  const origReplaceState = window.history.replaceState.bind(window.history);
  window.history.replaceState = function patchedReplaceState(...args) {
    const result = origReplaceState(...args);
    scheduleSync();
    return result;
  };

  window.addEventListener("popstate", scheduleSync);

  function startObserver() {
    const root = document.getElementById("root") ?? document.body;
    const observer = new MutationObserver(scheduleSync);
    observer.observe(root, { childList: true, subtree: true });
    scheduleSync();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startObserver, { once: true });
  } else {
    startObserver();
  }
}
`;
}

export interface DevFixturesPluginOptions {
  enabled?: boolean | undefined;
  fixturesDir?: string | undefined;
}

export function createDevFixturesPlugin(
  options: DevFixturesPluginOptions = {},
): Plugin | null {
  const enabled = options.enabled ?? isDevFixturesEnabled();
  if (!enabled) {
    return null;
  }

  const fixtures = loadDevFixtures(options.fixturesDir);
  const clientCode = buildDevFixturesClientModule(fixtures);

  return {
    name: "lapin-dev-upload-fixtures",
    apply: "serve",
    resolveId(id) {
      if (id === DEV_FIXTURES_VIRTUAL_URL) {
        return DEV_FIXTURES_RESOLVED_ID;
      }
      return null;
    },
    load(id) {
      if (id === DEV_FIXTURES_RESOLVED_ID) {
        return clientCode;
      }
      return null;
    },
    transformIndexHtml() {
      return [
        {
          tag: "script",
          attrs: { type: "module", src: DEV_FIXTURES_VIRTUAL_URL },
          injectTo: "body",
        },
      ];
    },
  };
}
