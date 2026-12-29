import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build as viteBuild } from "vite";
import react from "@vitejs/plugin-react";
import {
  AUTHOR_CREDIT,
  getPublicBrandProfile,
} from "@lapin/shared";
import { getBrandUiCopy } from "../src/strings/brand-copy.js";
import { createStrings } from "../src/strings/pt-br.js";
import {
  createBrandProfilePlugin,
  parseEnvFile,
  resolveBrandAssetPaths,
  resolveBrandForBuild,
  transformBrandHtml,
} from "../brand-profile.plugin.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT =
  path.basename(path.dirname(TEST_DIR)) === "dist-test"
    ? path.resolve(TEST_DIR, "../..")
    : path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");
const VITE_BIN = path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js");
const LAPIN_REFERENCE_PNG = path.join(
  REPO_ROOT,
  "docs",
  "design",
  "lapin-logo.png",
);

const SEAL_FORBIDDEN_TEXT_PATTERNS = [
  /LAPIN Print Hub/i,
  /TEC Unifor/i,
  /Universidade de Fortaleza/i,
  /Laboratório de Pesquisa/i,
  /Logo oficial do LAPIN/i,
  /administrador do LAPIN/i,
  /Usuários do LAPIN/i,
  /Servidor do laboratório/i,
  /ordem do laboratório/i,
  /peça do TCC/i,
  /administrador do laboratório/i,
  /LAPIN K1 Max/i,
  /LAPIN Ender-3/i,
  /Administrador LAPIN/i,
] as const;

function sha256File(filePath: string): string {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

function collectFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results.sort();
}

function snapshotDirHashes(dir: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const full of collectFilesRecursively(dir)) {
    const rel = path.relative(dir, full).replace(/\\/g, "/");
    map.set(rel, sha256File(full));
  }
  return map;
}

function readBundleText(dir: string): string {
  const parts: string[] = [];
  for (const file of collectFilesRecursively(dir)) {
    if (/\.(html|js|mjs|css|svg)$/i.test(file)) {
      parts.push(fs.readFileSync(file, "utf8"));
    }
  }
  return parts.join("\n");
}

/** Every JS and CSS file, and nothing else, has a .br and a .gz copy with the same content. */
function assertCompressedCopies(dir: string): void {
  const files = collectFilesRecursively(dir);
  const sources = files.filter((file) => /\.(js|css)$/.test(file));
  assert.ok(sources.some((file) => file.endsWith(".js")));
  assert.ok(sources.some((file) => file.endsWith(".css")));
  assert.deepEqual(
    files.filter((file) => /\.(br|gz)$/.test(file)),
    sources.flatMap((file) => [`${file}.br`, `${file}.gz`]).sort(),
  );
  for (const file of sources) {
    const source = fs.readFileSync(file);
    assert.deepEqual(brotliDecompressSync(fs.readFileSync(`${file}.br`)), source);
    assert.deepEqual(gunzipSync(fs.readFileSync(`${file}.gz`)), source);
  }
}

function runViteCliBuild(
  outDir: string,
  envOverrides: Record<string, string | undefined>,
): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["PRINT_HUB_BRAND"];
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  const res = spawnSync(
    process.execPath,
    [VITE_BIN, "build", "--outDir", outDir, "--emptyOutDir"],
    {
      cwd: WEB_ROOT,
      env,
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("installation brand profile Vite plugin & build isolation", () => {
  it("parses .env files safely and enforces process.env > .env > seal default precedence", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-hub-env-"));
    try {
      const lapinEnv = path.join(tmpDir, "lapin.env");
      fs.writeFileSync(
        lapinEnv,
        "\uFEFF# Comment\nPRINT_HUB_BRAND = lapin # lab install\n",
        "utf8",
      );
      assert.equal(parseEnvFile(lapinEnv)["PRINT_HUB_BRAND"], "lapin");

      // Missing env file and unset process env -> seal
      assert.deepEqual(
        resolveBrandForBuild({
          env: {},
          envFilePath: path.join(tmpDir, "missing.env"),
        }),
        { brand: "seal", source: "default" },
      );

      // .env sets lapin, process env unset -> lapin
      assert.deepEqual(
        resolveBrandForBuild({
          env: {},
          envFilePath: lapinEnv,
        }),
        { brand: "lapin", source: lapinEnv },
      );

      // process.env overrides .env
      assert.deepEqual(
        resolveBrandForBuild({
          env: { PRINT_HUB_BRAND: "seal" },
          envFilePath: lapinEnv,
        }),
        { brand: "seal", source: "process.env" },
      );

      // Empty process.env fails even when .env is valid
      assert.throws(
        () =>
          resolveBrandForBuild({
            env: { PRINT_HUB_BRAND: "" },
            envFilePath: lapinEnv,
          }),
        /PRINT_HUB_BRAND/,
      );

      // Empty .env fails when process.env is unset
      const emptyEnv = path.join(tmpDir, "empty.env");
      fs.writeFileSync(emptyEnv, "PRINT_HUB_BRAND=\n", "utf8");
      assert.throws(
        () => resolveBrandForBuild({ env: {}, envFilePath: emptyEnv }),
        /PRINT_HUB_BRAND/,
      );

      // Unknown .env fails when process.env is unset
      const badEnv = path.join(tmpDir, "bad.env");
      fs.writeFileSync(badEnv, "PRINT_HUB_BRAND=desconhecido\n", "utf8");
      assert.throws(
        () => resolveBrandForBuild({ env: {}, envFilePath: badEnv }),
        /PRINT_HUB_BRAND/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles missing optional Seal assets gracefully while failing closed when lapin-logo.png is missing", async () => {
    const emptyAssetsDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "print-hub-empty-assets-"),
    );
    const outDir = path.join(emptyAssetsDir, "dist");
    try {
      const sealAssets = resolveBrandAssetPaths("seal", emptyAssetsDir);
      assert.equal(sealAssets.logoPath, null);
      assert.equal(sealAssets.wordmarkPath, null);
      assert.equal(sealAssets.faviconPath, null);

      const baseHtml = fs.readFileSync(path.join(WEB_ROOT, "index.html"), "utf8");
      const transformed = transformBrandHtml(
        baseHtml,
        getPublicBrandProfile("seal"),
        sealAssets,
      );
      assert.match(transformed, /<html[^>]+data-brand="seal"/);
      assert.match(
        transformed,
        /<title>Seal Print Hub · Painel de Impressoras 3D<\/title>/,
      );
      assert.equal(
        /<link[^>]+rel="icon"/i.test(transformed),
        false,
        "Missing favicon asset should omit broken <link rel=icon>",
      );

      // LAPIN institutional logo is mandatory and must fail closed before Vite clears outDir
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, "index.html"),
        "<!doctype html><title>Existing good build</title>",
        "utf8",
      );
      const beforeSnapshot = snapshotDirHashes(outDir);

      assert.throws(
        () => resolveBrandAssetPaths("lapin", emptyAssetsDir),
        /PRINT_HUB_BRAND=lapin requires .*lapin-logo\.png/i,
      );

      await assert.rejects(
        async () =>
          viteBuild({
            configFile: false,
            root: WEB_ROOT,
            publicDir: false,
            logLevel: "silent",
            plugins: [
              createBrandProfilePlugin({
                env: { PRINT_HUB_BRAND: "lapin" },
                assetsRootDir: emptyAssetsDir,
              }),
              react(),
            ],
            build: {
              outDir,
              emptyOutDir: true,
            },
          }),
        /PRINT_HUB_BRAND=lapin requires .*lapin-logo\.png/i,
      );
      assert.deepEqual(snapshotDirHashes(outDir), beforeSnapshot);
    } finally {
      fs.rmSync(emptyAssetsDir, { recursive: true, force: true });
    }
  });

  it("refuses direct loading of src/brand-runtime.ts fallback inside Vite builds", () => {
    const plugin = createBrandProfilePlugin({
      env: { PRINT_HUB_BRAND: "lapin" },
    });
    const loadHook = plugin.load;
    assert.equal(typeof loadHook, "function");

    const runtimePath = path.resolve(WEB_ROOT, "src", "brand-runtime.ts");
    const callLoad = (id: string): { result: unknown; errorMsg: string | null } => {
      let errorMsg: string | null = null;
      const ctx = {
        error(message: string) {
          errorMsg = message;
          throw new Error(message);
        },
      };
      try {
        const result = (loadHook as (this: typeof ctx, id: string) => unknown).call(
          ctx,
          id,
        );
        return { result, errorMsg };
      } catch {
        return { result: null, errorMsg };
      }
    };

    const direct = callLoad(runtimePath);
    assert.match(
      direct.errorMsg ?? "",
      /brand-runtime\.ts was loaded directly/i,
    );

    const withQuery = callLoad(`${runtimePath}?import`);
    assert.match(
      withQuery.errorMsg ?? "",
      /brand-runtime\.ts was loaded directly/i,
    );

    const unrelated = callLoad(path.resolve(WEB_ROOT, "src", "main.tsx"));
    assert.equal(unrelated.errorMsg, null);
    assert.equal(unrelated.result, null);
  });

  it("builds Seal -> LAPIN and LAPIN -> Seal in the same outDir with zero cross-brand residues and preserves dist on invalid brand", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-hub-switch-"));
    const outDir = path.join(tmpDir, "dist");
    const lapinPngSha = sha256File(LAPIN_REFERENCE_PNG);
    const leakedSecret = "SUPER_SECRET_PASSWORD_DO_NOT_BUNDLE_987654";

    try {
      // 1. Build Seal first
      const sealRes1 = runViteCliBuild(outDir, {
        PRINT_HUB_BRAND: "seal",
        LAPIN_ADMIN_PASSWORD: leakedSecret,
      });
      assert.equal(
        sealRes1.status,
        0,
        `Seal build failed:\n${sealRes1.stdout}\n${sealRes1.stderr}`,
      );

      const sealHtml1 = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      assert.match(sealHtml1, /<html[^>]+data-brand="seal"/);
      assert.match(sealHtml1, /Seal Print Hub/);
      assert.match(sealHtml1, /href="\/favicon\.svg"/);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.svg")), true);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.png")), false);

      const sealFiles1 = collectFilesRecursively(outDir);
      for (const file of sealFiles1) {
        assert.notEqual(
          sha256File(file),
          lapinPngSha,
          `Institutional LAPIN PNG leaked into Seal build: ${file}`,
        );
        assert.equal(
          /lapin-logo|favicon\.png/i.test(path.basename(file)),
          false,
          `Institutional asset filename leaked into Seal build: ${file}`,
        );
      }

      assertCompressedCopies(outDir);
      const sealBundleText1 = readBundleText(outDir);
      assert.equal(
        sealBundleText1.includes(leakedSecret),
        false,
        "Server secret must never be bundled into client output",
      );
      assert.equal(sealBundleText1.includes(AUTHOR_CREDIT.label), true);
      assert.equal(sealBundleText1.includes(AUTHOR_CREDIT.url), true);
      for (const forbidden of SEAL_FORBIDDEN_TEXT_PATTERNS) {
        assert.equal(
          forbidden.test(sealBundleText1),
          false,
          `Seal bundle leaked institutional text matching ${forbidden}`,
        );
      }

      // 2. Build LAPIN into the SAME outDir (Seal -> LAPIN)
      const lapinRes = runViteCliBuild(outDir, {
        PRINT_HUB_BRAND: "lapin",
      });
      assert.equal(
        lapinRes.status,
        0,
        `LAPIN build failed:\n${lapinRes.stdout}\n${lapinRes.stderr}`,
      );

      const lapinHtml = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      assert.match(lapinHtml, /<html[^>]+data-brand="lapin"/);
      assert.match(lapinHtml, /LAPIN Print Hub/);
      assert.match(lapinHtml, /TEC Unifor/);
      assert.match(lapinHtml, /href="\/favicon\.png"/);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.png")), true);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.svg")), false);
      assert.equal(sha256File(path.join(outDir, "favicon.png")), lapinPngSha);

      const lapinFiles = collectFilesRecursively(outDir);
      for (const file of lapinFiles) {
        assert.equal(
          /simbolo|nome\.svg|favicon\.svg/i.test(path.basename(file)),
          false,
          `Seal residue remained in LAPIN build: ${file}`,
        );
      }
      assertCompressedCopies(outDir);
      const lapinBundleText = readBundleText(outDir);
      assert.equal(lapinBundleText.includes("LAPIN Print Hub"), true);
      assert.equal(lapinBundleText.includes("Universidade de Fortaleza"), true);
      assert.equal(lapinBundleText.includes("Seal Print Hub"), false);
      assert.equal(lapinBundleText.includes(AUTHOR_CREDIT.label), true);
      assert.equal(lapinBundleText.includes(AUTHOR_CREDIT.url), true);

      // Snapshot LAPIN dist before error tests
      const lapinSnapshotBeforeError = snapshotDirHashes(outDir);

      // 3. Invalid PRINT_HUB_BRAND must fail and preserve previous valid dist byte-for-byte
      const invalidRes = runViteCliBuild(outDir, {
        PRINT_HUB_BRAND: "marca-invalida",
      });
      assert.notEqual(invalidRes.status, 0);
      assert.match(
        `${invalidRes.stdout}\n${invalidRes.stderr}`,
        /PRINT_HUB_BRAND/,
      );
      assert.deepEqual(snapshotDirHashes(outDir), lapinSnapshotBeforeError);

      // 4. Empty PRINT_HUB_BRAND must fail and preserve previous valid dist byte-for-byte
      const emptyRes = runViteCliBuild(outDir, {
        PRINT_HUB_BRAND: "",
      });
      assert.notEqual(emptyRes.status, 0);
      assert.match(`${emptyRes.stdout}\n${emptyRes.stderr}`, /PRINT_HUB_BRAND/);
      assert.deepEqual(snapshotDirHashes(outDir), lapinSnapshotBeforeError);

      // 5. Build Seal into the SAME outDir (LAPIN -> Seal) with zero LAPIN residues
      const sealRes2 = runViteCliBuild(outDir, {
        PRINT_HUB_BRAND: "seal",
      });
      assert.equal(
        sealRes2.status,
        0,
        `Second Seal build failed:\n${sealRes2.stdout}\n${sealRes2.stderr}`,
      );
      assert.equal(fs.existsSync(path.join(outDir, "favicon.svg")), true);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.png")), false);

      const sealFiles2 = collectFilesRecursively(outDir);
      for (const file of sealFiles2) {
        assert.notEqual(sha256File(file), lapinPngSha);
        assert.equal(/lapin-logo|favicon\.png/i.test(path.basename(file)), false);
      }
      assertCompressedCopies(outDir);
      const sealBundleText2 = readBundleText(outDir);
      for (const forbidden of SEAL_FORBIDDEN_TEXT_PATTERNS) {
        assert.equal(
          forbidden.test(sealBundleText2),
          false,
          `LAPIN residue remained after LAPIN -> Seal build (${forbidden})`,
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("compiles Seal cleanly even when institutional LAPIN PNGs do not exist on disk", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-hub-no-lapin-"));
    const sealOnlyAssetsDir = path.join(tmpDir, "assets");
    const sealAssetSubdir = path.join(sealOnlyAssetsDir, "brand", "seal");
    const outDir = path.join(tmpDir, "dist");

    try {
      fs.mkdirSync(sealAssetSubdir, { recursive: true });
      const srcSealDir = path.join(WEB_ROOT, "src", "assets", "brand", "seal");
      for (const name of ["simbolo.svg", "nome.svg", "favicon.svg"]) {
        fs.copyFileSync(
          path.join(srcSealDir, name),
          path.join(sealAssetSubdir, name),
        );
      }

      // Sanity: confirm zero LAPIN PNGs exist in this isolated assets root
      assert.equal(
        fs.existsSync(path.join(sealOnlyAssetsDir, "lapin-logo.png")),
        false,
      );

      await viteBuild({
        configFile: false,
        root: WEB_ROOT,
        publicDir: false,
        logLevel: "silent",
        plugins: [
          createBrandProfilePlugin({
            env: { PRINT_HUB_BRAND: "seal" },
            assetsRootDir: sealOnlyAssetsDir,
          }),
          react(),
        ],
        build: {
          outDir,
          emptyOutDir: true,
          assetsInlineLimit: 0,
        },
      });

      assert.equal(fs.existsSync(path.join(outDir, "index.html")), true);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.svg")), true);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.png")), false);

      const bundleText = readBundleText(outDir);
      assert.equal(bundleText.includes("Seal Print Hub"), true);
      assert.equal(bundleText.includes(AUTHOR_CREDIT.label), true);
      for (const forbidden of SEAL_FORBIDDEN_TEXT_PATTERNS) {
        assert.equal(forbidden.test(bundleText), false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("compiles Seal cleanly even when the provisional Seal symbol SVG is absent (fallback to wordmark/name)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-hub-no-symbol-"));
    const assetsDir = path.join(tmpDir, "assets");
    const sealAssetSubdir = path.join(assetsDir, "brand", "seal");
    const outDir = path.join(tmpDir, "dist");

    try {
      fs.mkdirSync(sealAssetSubdir, { recursive: true });
      const srcSealDir = path.join(WEB_ROOT, "src", "assets", "brand", "seal");
      fs.copyFileSync(
        path.join(srcSealDir, "nome.svg"),
        path.join(sealAssetSubdir, "nome.svg"),
      );

      await viteBuild({
        configFile: false,
        root: WEB_ROOT,
        publicDir: false,
        logLevel: "silent",
        plugins: [
          createBrandProfilePlugin({
            env: { PRINT_HUB_BRAND: "seal" },
            assetsRootDir: assetsDir,
          }),
          react(),
        ],
        build: {
          outDir,
          emptyOutDir: true,
          assetsInlineLimit: 0,
        },
      });

      const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      assert.match(html, /Seal Print Hub/);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.svg")), false);
      assert.equal(fs.existsSync(path.join(outDir, "favicon.png")), false);
      const bundleText = readBundleText(outDir);
      assert.equal(bundleText.includes("Seal Print Hub"), true);
      assert.equal(bundleText.includes(AUTHOR_CREDIT.label), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("produces clean pt-BR strings per profile, preserves identical author credit, and avoids direct lapin-logo imports in src/", () => {
    const sealStrings = createStrings(
      getPublicBrandProfile("seal"),
      getBrandUiCopy("seal"),
    );
    const lapinStrings = createStrings(
      getPublicBrandProfile("lapin"),
      getBrandUiCopy("lapin"),
    );

    assert.equal(sealStrings.developerCredit, AUTHOR_CREDIT.label);
    assert.equal(lapinStrings.developerCredit, AUTHOR_CREDIT.label);
    assert.equal(sealStrings.developerUrl, AUTHOR_CREDIT.url);
    assert.equal(lapinStrings.developerUrl, AUTHOR_CREDIT.url);

    assert.equal(sealStrings.brand.fullTitle, "Seal Print Hub");
    assert.equal(sealStrings.brand.orgSuffix, null);
    assert.equal(sealStrings.brand.institution, null);
    assert.equal(sealStrings.titles.dashboard, "Impressoras · Seal Print Hub");
    assert.equal(sealStrings.titles.printerDetail("K1"), "K1 · Seal Print Hub");
    assert.equal(sealStrings.hubPopover.title, "Servidor do Hub");
    assert.equal(sealStrings.admin.usersTitle, "Usuários cadastrados");
    assert.equal(
      /\/dev\/lapin-/i.test(sealStrings.admin.fields.marlinDevicePathHint),
      false,
    );

    for (const text of [
      sealStrings.brand.fullTitle,
      sealStrings.brand.subtitle,
      sealStrings.brand.homeAria,
      sealStrings.brand.logoAlt,
      sealStrings.titles.login,
      sealStrings.titles.dashboard,
      sealStrings.titles.upload,
      sealStrings.titles.history,
      sealStrings.titles.profile,
      sealStrings.titles.admin,
      sealStrings.hubPopover.title,
      sealStrings.login.heading,
      sealStrings.login.footerNote,
      sealStrings.upload.notePlaceholder,
      sealStrings.upload.verdictQueuedAheadDesc,
      sealStrings.admin.subtitle,
      sealStrings.admin.usersTitle,
      sealStrings.admin.fields.marlinDevicePathHint,
      sealStrings.profile.usernameHint,
    ]) {
      for (const forbidden of SEAL_FORBIDDEN_TEXT_PATTERNS) {
        assert.equal(
          forbidden.test(text),
          false,
          `Seal UI string leaked institutional copy: "${text}"`,
        );
      }
    }

    assert.equal(lapinStrings.brand.fullTitle, "LAPIN Print Hub");
    assert.equal(lapinStrings.brand.orgSuffix, "TEC Unifor");
    assert.equal(lapinStrings.brand.institution, "Universidade de Fortaleza");
    assert.equal(lapinStrings.titles.dashboard, "Impressoras · LAPIN Print Hub");
    assert.equal(lapinStrings.admin.usersTitle, "Usuários do LAPIN");

    // Ensure pt-br.ts only consumes type-only BrandUiCopy (runtime copy comes via brand-runtime virtual module)
    // and login wordmark keeps the full login heading accessible name.
    const ptBrSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "strings", "pt-br.ts"),
      "utf8",
    );
    assert.equal(
      /from\s+["']\.\/brand-copy\.js["']/.test(ptBrSource),
      true,
    );
    assert.equal(
      /import\s+(?!type\b)[^;]*brand-copy\.js/.test(ptBrSource),
      false,
      "pt-br.ts must not runtime-import brand-copy.ts (would pull inactive brand prose into the bundle)",
    );

    const brandMarkSource = fs.readFileSync(
      path.join(WEB_ROOT, "src", "components", "BrandMark.tsx"),
      "utf8",
    );
    assert.match(
      brandMarkSource,
      /className="login-wordmark"[\s\S]*?alt=\{STRINGS\.login\.heading\}/,
    );

    // Ensure zero source files under apps/web/src/ statically import lapin-logo.png
    // and apps/web/public/ does not hold a duplicate institutional favicon.png.
    assert.equal(
      fs.existsSync(path.join(WEB_ROOT, "public", "favicon.png")),
      false,
    );
    for (const file of collectFilesRecursively(path.join(WEB_ROOT, "src"))) {
      if (/\.(ts|tsx|js|jsx|css)$/i.test(file)) {
        const content = fs.readFileSync(file, "utf8");
        assert.equal(
          /lapin-logo\.png/i.test(content),
          false,
          `Direct static reference to lapin-logo.png found in ${file}`,
        );
      }
    }
  });

  it("serves only the active profile favicon in Vite dev middleware and 404s the inactive profile favicon", () => {
    for (const [brand, activeUrl, inactiveUrl, expectedMime] of [
      ["seal", "/favicon.svg", "/favicon.png", "image/svg+xml"],
      ["lapin", "/favicon.png", "/favicon.svg", "image/png"],
    ] as const) {
      const plugin = createBrandProfilePlugin({
        env: { PRINT_HUB_BRAND: brand },
      });
      type MiddlewareFn = (
        req: { url?: string },
        res: {
          statusCode: number;
          headers: Record<string, string>;
          body: Buffer | string | null;
          setHeader: (k: string, v: string) => void;
          end: (chunk?: Buffer | string) => void;
        },
        next: () => void,
      ) => void;
      let middleware: MiddlewareFn | null = null;
      const hook = plugin.configureServer;
      assert.equal(typeof hook, "function");
      if (typeof hook === "function") {
        hook.call({} as never, {
          middlewares: {
            use(fn: MiddlewareFn) {
              middleware = fn;
            },
          },
        } as never);
      }
      assert.ok(middleware, `Expected dev middleware for ${brand}`);

      const runReq = (url: string) => {
        let nextCalled = false;
        const res = {
          statusCode: 0,
          headers: {} as Record<string, string>,
          body: null as Buffer | string | null,
          setHeader(k: string, v: string) {
            this.headers[k.toLowerCase()] = v;
          },
          end(chunk?: Buffer | string) {
            this.body = chunk ?? "";
          },
        };
        middleware!({ url }, res, () => {
          nextCalled = true;
        });
        return { res, nextCalled };
      };

      const active = runReq(activeUrl);
      assert.equal(active.nextCalled, false);
      assert.equal(active.res.statusCode, 200);
      assert.equal(active.res.headers["content-type"], expectedMime);
      assert.ok(Buffer.isBuffer(active.res.body) && active.res.body.length > 0);

      const inactive = runReq(inactiveUrl);
      assert.equal(inactive.nextCalled, false);
      assert.equal(inactive.res.statusCode, 404);

      const other = runReq("/index.html");
      assert.equal(other.nextCalled, true);
    }
  });
});
