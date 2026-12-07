import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHubApp } from "./app.js";
import { loadHubConfig } from "./config.js";

export { createHubApp } from "./app.js";
export { loadHubConfig, type HubConfig } from "./config.js";

async function main(): Promise<void> {
  const config = loadHubConfig();
  const ctx = await createHubApp(config, { logger: true });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    ctx.app.log.info({ signal }, "Shutting down lapin-hub gracefully");
    const forceExitTimer = setTimeout(() => {
      process.exit(1);
    }, 15_000);
    forceExitTimer.unref();
    try {
      await ctx.close();
      process.exit(0);
    } catch (err) {
      ctx.app.log.error(err, "Error during graceful shutdown");
      process.exit(1);
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  await ctx.app.listen({ host: config.host, port: config.port });
}

const isDirectEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    const entryPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? entryPath.toLowerCase() === selfPath.toLowerCase()
      : entryPath === selfPath;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isDirectEntrypoint) {
  main().catch((err) => {
    console.error("Failed to start lapin-hub:", err);
    process.exit(1);
  });
}
