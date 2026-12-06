import type { FastifyInstance } from "fastify";
import { WORKSPACE_VERSION } from "@lapin/shared";

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/health", async () => ({
    status: "ok",
    version: WORKSPACE_VERSION,
    timestamp: new Date().toISOString(),
  }));
}
