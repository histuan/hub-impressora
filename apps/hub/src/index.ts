import { pathToFileURL } from "node:url";
import { createHubApp } from "./app.js";
import { loadHubConfig } from "./config.js";

export { createHubApp } from "./app.js";
export { loadHubConfig, type HubConfig } from "./config.js";

async function main(): Promise<void> {
  const config = loadHubConfig();
  const ctx = await createHubApp(config, { logger: true });

  const shutdown = async (signal: string): Promise<void> => {
    ctx.app.log.info({ signal }, "Shutting down lapam-hub gracefully");
    await ctx.close();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await ctx.app.listen({ host: config.host, port: config.port });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error("Failed to start lapam-hub:", err);
    process.exit(1);
  });
}
