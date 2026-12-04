import type { FastifyInstance, FastifyRequest } from "fastify";
import type { HubEventBus } from "../events/event-bus.js";

export interface WsRoutesDeps {
  eventBus: HubEventBus;
  requireAuth: (request: FastifyRequest) => Promise<void>;
}

export async function registerWsRoutes(
  app: FastifyInstance,
  deps: WsRoutesDeps,
): Promise<void> {
  app.get(
    "/api/ws",
    {
      websocket: true,
      preHandler: deps.requireAuth,
    },
    (socket) => {
      socket.send(
        JSON.stringify({
          type: "hub.hello",
          serverTime: new Date().toISOString(),
        }),
      );

      const unsubscribe = deps.eventBus.subscribe((event) => {
        if (socket.readyState === 1) {
          socket.send(JSON.stringify(event));
        }
      });

      socket.on("close", () => {
        unsubscribe();
      });
      socket.on("error", () => {
        unsubscribe();
      });
    },
  );
}
