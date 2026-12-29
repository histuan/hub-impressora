import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import path from "node:path";
import type { HubConfig } from "../config.js";

const STATIC_ASSET_EXT_RE =
  /\.(js|mjs|cjs|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|json|txt|xml|webmanifest)$/i;

export function resolveWebDistDir(config: HubConfig): string {
  if (config.webDistDir) {
    return path.resolve(config.webDistDir);
  }
  return path.resolve(import.meta.dirname, "..", "..", "..", "web", "dist");
}

export async function registerStaticRoutes(
  app: FastifyInstance,
  config: HubConfig,
): Promise<boolean> {
  const staticDir = resolveWebDistDir(config);
  const indexHtmlPath = path.join(staticDir, "index.html");

  if (!existsSync(indexHtmlPath)) {
    app.log.warn(
      { staticDir },
      "Web build not found (index.html missing); serving API routes only",
    );
    return false;
  }

  // @fastify/static reads "*" as gzip, so "gzip;q=0, *" would still get gzip.
  // As identity, a wildcard never picks a compressed copy.
  app.addHook("onRequest", async (request) => {
    const accepted = request.headers["accept-encoding"];
    if (accepted?.includes("*")) {
      request.headers["accept-encoding"] = accepted.replaceAll("*", "identity");
    }
  });

  await app.register(fastifyStatic, {
    root: staticDir,
    prefix: "/",
    wildcard: false,
    dotfiles: "ignore",
    // The web build writes .br and .gz beside each JS and CSS file. They have no URL of their own.
    preCompressed: true,
    globIgnore: ["**/*.{br,gz}"],
    setHeaders(reply, filePath) {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        reply.header("cache-control", "public, max-age=31536000, immutable");
      } else if (path.basename(filePath) === "index.html") {
        reply.header("cache-control", "no-cache");
      }
    },
  });

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = request.url.split("?")[0] ?? "/";
    const isSpaMethod = request.method === "GET" || request.method === "HEAD";
    const isMissingStaticAsset =
      pathname.startsWith("/assets/") ||
      (!pathname.startsWith("/printers/") && STATIC_ASSET_EXT_RE.test(pathname));

    if (
      !isSpaMethod ||
      pathname === "/api" ||
      pathname.startsWith("/api/") ||
      isMissingStaticAsset
    ) {
      return reply.code(404).send({
        error: { code: "VALIDATION_ERROR", details: { reason: "Not found" } },
      });
    }

    return reply
      .header("cache-control", "no-cache")
      .type("text/html; charset=utf-8")
      .sendFile("index.html");
  });

  return true;
}
