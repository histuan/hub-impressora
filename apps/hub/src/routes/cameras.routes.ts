import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CameraProxyService } from "../services/camera-proxy.service.js";

export interface CameraRoutesDeps {
  cameraService: CameraProxyService;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

export async function registerCameraRoutes(
  app: FastifyInstance,
  deps: CameraRoutesDeps,
): Promise<void> {
  app.get<{ Params: { id: string } }>(
    "/api/printers/:id/camera/snapshot",
    {
      preHandler: [
        deps.requireAuth,
        app.rateLimit({
          max: 120,
          timeWindow: "1 minute",
          keyGenerator: (req) =>
            req.sessionUser ? `user:${req.sessionUser.id}` : req.ip,
        }),
      ],
    },
    async (request, reply) => {
      const controller = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableEnded) {
          controller.abort();
        }
      };
      request.raw.once("close", onClose);
      try {
        const snapshot = await deps.cameraService.getSnapshot(
          request.params.id,
          controller.signal,
        );
        return reply
          .header("content-type", snapshot.contentType)
          .header("x-content-type-options", "nosniff")
          .header("content-security-policy", "default-src 'none'; sandbox")
          .header("cache-control", "no-store")
          .send(snapshot.body);
      } finally {
        request.raw.off("close", onClose);
      }
    },
  );
}
