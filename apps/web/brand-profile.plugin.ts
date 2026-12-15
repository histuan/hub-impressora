import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import type { Plugin } from "vite";
import {
  BRAND_ENV_KEY,
  getPublicBrandProfile,
  resolveBrandFromSources,
  type BrandId,
  type BrandResolutionResult,
  type PublicBrandProfile,
} from "@lapin/shared";
import { getBrandUiCopy, type BrandUiCopy } from "./src/strings/brand-copy.js";

export const BRAND_VIRTUAL_SPECIFIER = "virtual:print-hub-brand";
const BRAND_VIRTUAL_RESOLVED_ID = "\0print-hub-brand-runtime";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WEB_ROOT_DIR =
  path.basename(PLUGIN_DIR) === "dist-test"
    ? path.resolve(PLUGIN_DIR, "..")
    : PLUGIN_DIR;
export const REPO_ROOT_DIR = path.resolve(WEB_ROOT_DIR, "../..");
export const DEFAULT_BRAND_ASSETS_DIR = path.join(
  WEB_ROOT_DIR,
  "src",
  "assets",
);

const BRAND_RUNTIME_SRC_PATH = path.resolve(
  WEB_ROOT_DIR,
  "src",
  "brand-runtime.ts",
);

function normalizeFsPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const NORMALIZED_BRAND_RUNTIME = normalizeFsPath(BRAND_RUNTIME_SRC_PATH);

function toViteImportPath(absPath: string): string {
  return absPath.replace(/\\/g, "/");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeJsonForModule(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const parsed = parseEnv(raw);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export interface ResolveBrandForBuildOptions {
  env?: Record<string, string | undefined> | undefined;
  envFilePath?: string | undefined;
  repoRoot?: string | undefined;
}

export function resolveBrandForBuild(
  options: ResolveBrandForBuildOptions = {},
): BrandResolutionResult {
  const env = options.env ?? process.env;
  if (Object.hasOwn(env, BRAND_ENV_KEY) && env[BRAND_ENV_KEY] !== undefined) {
    return resolveBrandFromSources(env, undefined);
  }
  const repoRoot = options.repoRoot ?? REPO_ROOT_DIR;
  const envFilePath = options.envFilePath ?? path.join(repoRoot, ".env");
  const envFileValues = parseEnvFile(envFilePath);
  return resolveBrandFromSources(env, envFileValues, envFilePath);
}

export interface ResolvedBrandAssets {
  readonly logoPath: string | null;
  readonly wordmarkPath: string | null;
  readonly faviconPath: string | null;
  readonly faviconFileName: "favicon.svg" | "favicon.png";
  readonly faviconMimeType: "image/svg+xml" | "image/png";
  readonly inactiveFaviconFileName: "favicon.png" | "favicon.svg";
}

function existingFileOrNull(candidate: string): string | null {
  return fs.existsSync(candidate) ? candidate : null;
}

export function resolveBrandAssetPaths(
  brand: BrandId,
  assetsRootDir: string = DEFAULT_BRAND_ASSETS_DIR,
): ResolvedBrandAssets {
  if (brand === "lapin") {
    const lapinLogoPath = path.join(assetsRootDir, "lapin-logo.png");
    if (!fs.existsSync(lapinLogoPath)) {
      throw new Error(
        `${BRAND_ENV_KEY}=lapin requires ${lapinLogoPath}, but the file is missing.`,
      );
    }
    return {
      logoPath: lapinLogoPath,
      wordmarkPath: null,
      faviconPath: lapinLogoPath,
      faviconFileName: "favicon.png",
      faviconMimeType: "image/png",
      inactiveFaviconFileName: "favicon.svg",
    };
  }

  const sealDir = path.join(assetsRootDir, "brand", "seal");
  return {
    logoPath: existingFileOrNull(path.join(sealDir, "simbolo.svg")),
    wordmarkPath: existingFileOrNull(path.join(sealDir, "nome.svg")),
    faviconPath: existingFileOrNull(path.join(sealDir, "favicon.svg")),
    faviconFileName: "favicon.svg",
    faviconMimeType: "image/svg+xml",
    inactiveFaviconFileName: "favicon.png",
  };
}

export function buildBrandVirtualModuleCode(
  profile: PublicBrandProfile,
  uiCopy: BrandUiCopy,
  assets: ResolvedBrandAssets,
): string {
  const lines: string[] = [];
  if (assets.logoPath) {
    lines.push(
      `import logoSrc from ${JSON.stringify(toViteImportPath(assets.logoPath))};`,
    );
  } else {
    lines.push("const logoSrc = null;");
  }

  if (assets.wordmarkPath) {
    lines.push(
      `import wordmarkSrc from ${JSON.stringify(toViteImportPath(assets.wordmarkPath))};`,
    );
  } else {
    lines.push("const wordmarkSrc = null;");
  }

  lines.push(`export const ACTIVE_BRAND = ${escapeJsonForModule(profile)};`);
  lines.push(`export const ACTIVE_BRAND_COPY = ${escapeJsonForModule(uiCopy)};`);
  lines.push(
    `export const ACTIVE_BRAND_ASSETS = {`,
    `  logoSrc,`,
    `  wordmarkSrc,`,
    `  faviconHref: ${JSON.stringify(assets.faviconPath ? `/${assets.faviconFileName}` : null)},`,
    `  faviconType: ${JSON.stringify(assets.faviconPath ? assets.faviconMimeType : null)},`,
    `};`,
  );

  return `${lines.join("\n")}\n`;
}

export function transformBrandHtml(
  html: string,
  profile: PublicBrandProfile,
  assets: ResolvedBrandAssets,
): string {
  let out = html;

  if (/<html\b[^>]*\bdata-brand="[^"]*"/i.test(out)) {
    out = out.replace(
      /(<html\b[^>]*\bdata-brand=")[^"]*(")/i,
      `$1${escapeHtml(profile.id)}$2`,
    );
  } else {
    out = out.replace(
      /<html\b/i,
      `<html data-brand="${escapeHtml(profile.id)}"`,
    );
  }

  out = out.replace(
    /<title>[\s\S]*?<\/title>/i,
    `<title>${escapeHtml(profile.htmlTitle)}</title>`,
  );

  out = out.replace(
    /<meta\b[^>]*\bname="description"[^>]*\/?>/i,
    `<meta name="description" content="${escapeHtml(profile.htmlDescription)}" />`,
  );

  const faviconTag = assets.faviconPath
    ? `<link rel="icon" type="${assets.faviconMimeType}" href="/${assets.faviconFileName}" />`
    : "";

  if (out.includes("<!--__PRINT_HUB_FAVICON__-->")) {
    out = out.replace("<!--__PRINT_HUB_FAVICON__-->", faviconTag);
  } else if (/<link\b[^>]*\brel="icon"[^>]*\/?>/i.test(out)) {
    out = out.replace(/<link\b[^>]*\brel="icon"[^>]*\/?>/i, faviconTag);
  } else if (faviconTag) {
    out = out.replace(/<\/head>/i, `    ${faviconTag}\n  </head>`);
  }

  return out;
}

export interface BrandProfilePluginOptions extends ResolveBrandForBuildOptions {
  assetsRootDir?: string | undefined;
}

export function createBrandProfilePlugin(
  options: BrandProfilePluginOptions = {},
): Plugin {
  // Resolve and validate synchronously at config time so invalid/empty
  // PRINT_HUB_BRAND fails before Vite clears outDir.
  const resolution = resolveBrandForBuild(options);
  const profile = getPublicBrandProfile(resolution.brand);
  const uiCopy = getBrandUiCopy(resolution.brand);
  const assets = resolveBrandAssetPaths(
    resolution.brand,
    options.assetsRootDir,
  );
  const virtualModuleCode = buildBrandVirtualModuleCode(
    profile,
    uiCopy,
    assets,
  );

  return {
    name: "print-hub-brand-profile",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === BRAND_VIRTUAL_SPECIFIER) {
        return BRAND_VIRTUAL_RESOLVED_ID;
      }
      if (!importer || !source.startsWith(".")) {
        return null;
      }
      const cleanSource = source.split(/[?#]/, 1)[0] ?? source;
      const cleanImporter = importer.split(/[?#]/, 1)[0] ?? importer;
      const candidate = path.resolve(path.dirname(cleanImporter), cleanSource);
      const tsCandidate = candidate.endsWith(".js")
        ? `${candidate.slice(0, -3)}.ts`
        : candidate.endsWith(".ts")
          ? candidate
          : `${candidate}.ts`;

      if (normalizeFsPath(tsCandidate) === NORMALIZED_BRAND_RUNTIME) {
        return BRAND_VIRTUAL_RESOLVED_ID;
      }
      return null;
    },
    load(id) {
      if (id === BRAND_VIRTUAL_RESOLVED_ID) {
        return virtualModuleCode;
      }
      const cleanId = id.split(/[?#]/, 1)[0] ?? id;
      if (normalizeFsPath(cleanId) === NORMALIZED_BRAND_RUNTIME) {
        this.error(
          "src/brand-runtime.ts was loaded directly instead of the brand virtual module. Import it with a relative path.",
        );
      }
      return null;
    },
    transformIndexHtml(html) {
      return transformBrandHtml(html, profile, assets);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "/").split("?", 1)[0] ?? "/";
        if (pathname === `/${assets.faviconFileName}` && assets.faviconPath) {
          res.statusCode = 200;
          res.setHeader("Content-Type", assets.faviconMimeType);
          res.setHeader("Cache-Control", "no-cache");
          res.end(fs.readFileSync(assets.faviconPath));
          return;
        }
        if (pathname === `/${assets.inactiveFaviconFileName}`) {
          res.statusCode = 404;
          res.end("Not found");
          return;
        }
        next();
      });
    },
    generateBundle() {
      if (assets.faviconPath) {
        this.emitFile({
          type: "asset",
          fileName: assets.faviconFileName,
          source: fs.readFileSync(assets.faviconPath),
        });
      }
    },
  };
}
