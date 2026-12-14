import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  buildDevFixturesClientModule,
  createDevFixturesPlugin,
  DEFAULT_FIXTURES_DIR,
  DEV_FIXTURE_SPECS,
  DEV_FIXTURES_VIRTUAL_URL,
  isDevFixturesEnabled,
  loadDevFixtures,
  resolveDevApiTarget,
} from "../dev-fixtures.plugin.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
// Works whether executed from source or compiled dist-test/test/
const WEB_ROOT = path.basename(path.dirname(TEST_DIR)) === "dist-test"
  ? path.resolve(TEST_DIR, "../..")
  : path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const WEB_DIST_DIR = path.join(WEB_ROOT, "dist");
const DEV_UPLOAD_SCRIPT = path.join(REPO_ROOT, "scripts", "dev-upload.mjs");

function collectFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

describe("dev-fixtures Vite plugin", () => {
  it("stays disabled unless LAPIN_DEV_FIXTURES is explicitly '1'", () => {
    assert.equal(isDevFixturesEnabled({}), false);
    assert.equal(isDevFixturesEnabled({ LAPIN_DEV_FIXTURES: "0" }), false);
    assert.equal(isDevFixturesEnabled({ LAPIN_DEV_FIXTURES: "true" }), false);
    assert.equal(isDevFixturesEnabled({ LAPIN_DEV_FIXTURES: "" }), false);
    assert.equal(isDevFixturesEnabled({ LAPIN_DEV_FIXTURES: "1" }), true);
    assert.equal(createDevFixturesPlugin({ enabled: false }), null);
  });

  it("loads all configured G-code fixtures from packages/gcode/test/fixtures", () => {
    const loaded = loadDevFixtures(DEFAULT_FIXTURES_DIR);
    assert.equal(loaded.length, DEV_FIXTURE_SPECS.length);
    for (const fixture of loaded) {
      assert.ok(fixture.id.length > 0);
      assert.ok(fixture.filename.endsWith(".gcode"));
      assert.ok(fixture.content.length > 50, `Expected non-empty content for ${fixture.id}`);
    }
  });

  it("throws a clear error when a fixture directory is missing required files", () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-missing-fixtures-"));
    try {
      assert.throws(
        () => loadDevFixtures(emptyDir),
        /Missing dev upload fixture/,
      );
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("validates LAPIN_DEV_API_TARGET strictly to loopback http:// URLs", () => {
    assert.equal(resolveDevApiTarget(undefined), "http://127.0.0.1:3000");
    assert.equal(resolveDevApiTarget("  "), "http://127.0.0.1:3000");
    assert.equal(resolveDevApiTarget("http://127.0.0.1:41234"), "http://127.0.0.1:41234");
    assert.equal(resolveDevApiTarget("http://localhost:3099/ignored"), "http://localhost:3099");
    assert.equal(resolveDevApiTarget("http://[::1]:3000"), "http://[::1]:3000");

    for (const badTarget of [
      "https://127.0.0.1:3000",
      "http://192.168.1.50:3000",
      "http://relay.tail1234.ts.net:3000",
      "file:///etc/passwd",
      "not-a-url",
    ]) {
      assert.throws(() => resolveDevApiTarget(badTarget), /LAPIN_DEV_API_TARGET/);
    }
  });

  it("creates a serve-only Vite plugin with fixed virtual module resolution and embedded fixtures", () => {
    const plugin = createDevFixturesPlugin({ enabled: true });
    assert.ok(plugin, "Expected plugin instance when enabled");
    assert.equal(plugin.apply, "serve");

    const resolveId =
      typeof plugin.resolveId === "function"
        ? plugin.resolveId
        : plugin.resolveId?.handler;
    const load =
      typeof plugin.load === "function" ? plugin.load : plugin.load?.handler;
    const transformIndexHtml =
      typeof plugin.transformIndexHtml === "function"
        ? plugin.transformIndexHtml
        : plugin.transformIndexHtml && "handler" in plugin.transformIndexHtml
          ? plugin.transformIndexHtml.handler
          : plugin.transformIndexHtml?.transform;

    assert.ok(resolveId && load && transformIndexHtml);

    const resolved = resolveId.call(
      {} as never,
      DEV_FIXTURES_VIRTUAL_URL,
      undefined,
      { attributes: {}, isEntry: false },
    );
    assert.equal(typeof resolved, "string");
    assert.notEqual(resolved, null);

    // Reject arbitrary paths / traversal attempts (no filesystem lookup)
    assert.equal(
      resolveId.call(
        {} as never,
        "/@lapin-dev-fixtures/../../.env",
        undefined,
        { attributes: {}, isEntry: false },
      ),
      null,
    );

    const moduleCode = load.call({} as never, resolved as string);
    assert.equal(typeof moduleCode, "string");
    assert.ok((moduleCode as string).includes("k1-max-orcaslicer-pla.gcode"));
    assert.ok((moduleCode as string).includes("truncated.gcode"));
    assert.ok((moduleCode as string).includes("window.history.pushState"));

    const injected = transformIndexHtml.call({} as never, "<html></html>", {
      path: "/index.html",
      filename: "index.html",
    });
    assert.ok(Array.isArray(injected));
    assert.equal(injected.length, 1);
    assert.equal(injected[0]?.tag, "script");
    assert.equal(injected[0]?.attrs?.["src"], DEV_FIXTURES_VIRTUAL_URL);
  });

  it("escapes HTML-significant characters when serializing fixture payloads into JS", () => {
    const code = buildDevFixturesClientModule([
      {
        id: "xss-test",
        label: "Test",
        filename: "test.gcode",
        content: "; </script><img src=x>",
      },
    ]);
    assert.equal(code.includes("</script>"), false);
    assert.ok(code.includes("\\u003c/script\\u003e"));
  });

  it("emits syntactically valid JavaScript for the virtual client module", () => {
    const fixtures = loadDevFixtures(DEFAULT_FIXTURES_DIR);
    const code = buildDevFixturesClientModule(fixtures);
    assert.doesNotThrow(
      () => new vm.Script(code, { filename: DEV_FIXTURES_VIRTUAL_URL }),
      "Virtual dev-fixtures client module must parse as valid JavaScript",
    );
    assert.ok(
      code.includes("/\\/+$/"),
      "Route matcher regex must escape trailing slash inside generated JS",
    );
  });

  it("never leaks dev fixtures client or markers into production apps/web/dist", () => {
    assert.ok(
      fs.existsSync(WEB_DIST_DIR),
      `Expected production build output at ${WEB_DIST_DIR}`,
    );
    const files = collectFilesRecursively(WEB_DIST_DIR);
    assert.ok(files.length > 0, "Expected built files in apps/web/dist");

    for (const file of files) {
      if (!/\.(html|js|mjs|css)$/i.test(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      assert.equal(
        content.includes(DEV_FIXTURES_VIRTUAL_URL),
        false,
        `Production artifact ${file} must not reference ${DEV_FIXTURES_VIRTUAL_URL}`,
      );
      assert.equal(
        content.includes("lapin-dev-fixtures-host"),
        false,
        `Production artifact ${file} must not include dev fixtures host`,
      );
      assert.equal(
        content.includes("Arquivos de teste (DEV)"),
        false,
        `Production artifact ${file} must not include dev fixtures bar`,
      );
    }
  });
});

describe("scripts/dev-upload.mjs fail-closed startup", () => {
  it("fails cleanly without creating local data/ when LAPIN_ADMIN_PASSWORD is missing", () => {
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv["LAPIN_ADMIN_PASSWORD"];

    const res = spawnSync(process.execPath, [DEV_UPLOAD_SCRIPT], {
      cwd: REPO_ROOT,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 10_000,
    });

    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /LAPIN_ADMIN_PASSWORD/);
  });
});
