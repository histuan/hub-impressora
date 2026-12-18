import type { FastifyInstance } from "fastify";
import { WORKSPACE_VERSION } from "@lapin/shared";
import type { HubConfig } from "../config.js";

export async function registerHealthRoutes(
  app: FastifyInstance,
  config: HubConfig,
): Promise<void> {
  app.get("/api/health", async () => ({
    status: "ok",
    brand: config.brand,
    version: WORKSPACE_VERSION,
    timestamp: new Date().toISOString(),
  }));
}
