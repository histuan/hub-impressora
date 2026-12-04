import type { FastifyInstance, FastifyRequest } from "fastify";
import type { CameraProxyService } from "../services/camera-proxy.service.js";

export interface CameraRoutesDeps {
  cameraService: CameraProxyService;
  requireAuth: (request: FastifyRequest) => Promise<void>;
}

export async function registerCameraRoutes(
  app: FastifyInstance,
  deps: CameraRoutesDeps,
): Promise<void> {
  app.get<{ Params: { id: string } }>(
    "/api/printers/:id/camera/snapshot",
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const snapshot = await deps.cameraService.getSnapshot(request.params.id);
      return reply
        .header("content-type", snapshot.contentType)
        .header("cache-control", "no-store")
        .send(snapshot.body);
    },
  );
}
