import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  CreateUserInputSchema,
  LoginInputSchema,
  UpdateUserInputSchema,
} from "@lapam/shared";
import {
  clearSessionCookie,
  isSecureCookieContext,
  setSessionCookie,
} from "../auth/session.js";
import type { HubConfig } from "../config.js";
import type { AuthService } from "../services/auth.service.js";

export interface AuthRoutesDeps {
  authService: AuthService;
  config: HubConfig;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  deps: AuthRoutesDeps,
): Promise<void> {
  app.post(
    "/api/auth/login",
    {
      config: {
        rateLimit: {
          max: deps.config.loginRateLimitMax,
          timeWindow: "1 minute",
        },
      },
    },
    async (request, reply) => {
      const input = LoginInputSchema.parse(request.body);
      const { user, token, maxAgeSec } = await deps.authService.login(input);
      setSessionCookie(reply, token, {
        maxAgeSec,
        secure: isSecureCookieContext(request, deps.config),
      });
      return { user };
    },
  );

  app.post(
    "/api/auth/logout",
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      deps.authService.logout(
        request.sessionTokenHash,
        request.sessionUser?.id,
      );
      clearSessionCookie(reply, isSecureCookieContext(request, deps.config));
      return { ok: true };
    },
  );

  app.get(
    "/api/auth/me",
    { preHandler: deps.requireAuth },
    async (request) => ({ user: request.sessionUser }),
  );

  app.get(
    "/api/users",
    { preHandler: deps.requireAdmin },
    async () => ({ users: deps.authService.listUsers() }),
  );

  app.post(
    "/api/users",
    { preHandler: deps.requireAdmin },
    async (request, reply) => {
      const input = CreateUserInputSchema.parse(request.body);
      const user = await deps.authService.createUser(
        request.sessionUser!,
        input,
      );
      return reply.code(201).send({ user });
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/users/:id",
    { preHandler: deps.requireAdmin },
    async (request) => {
      const input = UpdateUserInputSchema.parse(request.body);
      const user = await deps.authService.updateUser(
        request.sessionUser!,
        request.params.id,
        input,
      );
      return { user };
    },
  );
}
