import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AppError,
  ChangeMyPasswordInputSchema,
  CreateUserInputSchema,
  LoginInputSchema,
  UpdateMyProfileInputSchema,
  UpdateUserInputSchema,
} from "@lapin/shared";
import {
  clearSessionCookie,
  hashSessionToken,
  isSecureCookieContext,
  SESSION_COOKIE_NAME,
  setSessionCookie,
} from "../auth/session.js";
import type { HubConfig } from "../config.js";
import { MAX_AVATAR_BYTES } from "../core/avatar-image.js";
import type { AuthService } from "../services/auth.service.js";

export const DEFAULT_AVATAR_UPLOAD_TIMEOUT_MS = 15_000;

export interface AuthRoutesDeps {
  authService: AuthService;
  config: HubConfig;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireMasterAdmin: (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<void>;
  avatarUploadTimeoutMs?: number | undefined;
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
      const rawPrevToken = request.cookies[SESSION_COOKIE_NAME];
      const previousTokenHash =
        rawPrevToken && rawPrevToken.length >= 32
          ? hashSessionToken(rawPrevToken)
          : undefined;
      const { user, token, maxAgeSec, notifyReplacedSockets } =
        await deps.authService.login(input, previousTokenHash);
      setSessionCookie(reply, token, {
        maxAgeSec,
        secure: isSecureCookieContext(request, deps.config),
      });
      // Close any WebSockets bound to the replaced browser session cookie with 4401
      notifyReplacedSockets();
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

  app.patch(
    "/api/auth/me",
    { preHandler: deps.requireAuth },
    async (request) => {
      const input = UpdateMyProfileInputSchema.parse(request.body);
      const user = deps.authService.updateMyProfile(request.sessionUser!, input);
      return { user };
    },
  );

  app.post(
    "/api/auth/me/password",
    {
      preHandler: [
        deps.requireAuth,
        app.rateLimit({
          max: deps.config.loginRateLimitMax,
          timeWindow: "1 minute",
          keyGenerator: (req) =>
            req.sessionUser ? `user:${req.sessionUser.id}` : req.ip,
        }),
      ],
    },
    async (request, reply) => {
      const input = ChangeMyPasswordInputSchema.parse(request.body);
      const { user, token, maxAgeSec, notifyRotatedSockets } =
        await deps.authService.changeMyPassword(
          request.sessionUser!,
          request.sessionTokenHash,
          input,
        );
      setSessionCookie(reply, token, {
        maxAgeSec,
        secure: isSecureCookieContext(request, deps.config),
      });
      // Close sockets bound to the old token with 4402 right after cookie header is attached
      notifyRotatedSockets();
      return { user };
    },
  );

  app.put(
    "/api/auth/me/avatar",
    {
      preHandler: [
        deps.requireAuth,
        app.rateLimit({
          max: 20,
          timeWindow: "1 minute",
          keyGenerator: (req) =>
            req.sessionUser ? `user:${req.sessionUser.id}` : req.ip,
        }),
      ],
    },
    async (request) => {
      if (!request.sessionTokenHash) {
        throw new AppError("UNAUTHORIZED", 401);
      }
      if (!request.isMultipart()) {
        throw new AppError("VALIDATION_ERROR", 400, {
          reason: "Expected multipart/form-data upload",
        });
      }
      const uploadTimeoutMs =
        deps.avatarUploadTimeoutMs ?? DEFAULT_AVATAR_UPLOAD_TIMEOUT_MS;
      const deadlineMs = Date.now() + uploadTimeoutMs;
      let bytes: Buffer;
      try {
        const filePart = await withAvatarDeadline(
          request.file({
            limits: {
              fileSize: MAX_AVATAR_BYTES,
              files: 1,
              fields: 0,
            },
          }),
          uploadTimeoutMs,
        );
        if (!filePart) {
          throw new AppError("VALIDATION_ERROR", 400, {
            reason: "Missing multipart file field",
          });
        }
        const remainingMs = Math.max(1, deadlineMs - Date.now());
        bytes = await readBoundedAvatarStream(filePart.file, remainingMs);
      } catch (err) {
        const fastifyErr = err as { code?: string };
        if (fastifyErr.code === "FST_REQ_FILE_TOO_LARGE") {
          throw new AppError("AVATAR_TOO_LARGE", 413, {
            maxBytes: MAX_AVATAR_BYTES,
          });
        }
        throw err;
      }

      const user = deps.authService.uploadMyAvatar(
        request.sessionUser!,
        bytes,
        request.sessionTokenHash,
      );
      return { user };
    },
  );

  app.delete(
    "/api/auth/me/avatar",
    { preHandler: deps.requireAuth },
    async (request) => {
      const user = deps.authService.deleteMyAvatar(request.sessionUser!);
      return { user };
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/users/:id/avatar",
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const avatar = deps.authService.getUserAvatar(
        request.sessionUser!,
        request.params.id,
      );
      const etag = `"${avatar.updatedAt}"`;
      reply
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("cache-control", "private, no-cache")
        .header("etag", etag);
      if (request.headers["if-none-match"] === etag) {
        return reply.code(304).send();
      }
      return reply
        .header("content-type", avatar.mimeType)
        .send(Buffer.from(avatar.data));
    },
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
      if (!request.sessionTokenHash) {
        throw new AppError("UNAUTHORIZED", 401);
      }
      const input = CreateUserInputSchema.parse(request.body);
      const user = await deps.authService.createUser(
        request.sessionUser!,
        input,
        request.sessionTokenHash,
      );
      return reply.code(201).send({ user });
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/users/:id",
    { preHandler: deps.requireAdmin },
    async (request) => {
      if (!request.sessionTokenHash) {
        throw new AppError("UNAUTHORIZED", 401);
      }
      const input = UpdateUserInputSchema.parse(request.body);
      const user = await deps.authService.updateUser(
        request.sessionUser!,
        request.params.id,
        input,
        request.sessionTokenHash,
      );
      return { user };
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/users/:id",
    { preHandler: deps.requireMasterAdmin },
    async (request, reply) => {
      deps.authService.deleteUser(request.sessionUser!, request.params.id);
      return reply.code(204).send();
    },
  );
}

async function withAvatarDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }
  // Prevent unhandledRejection if the underlying multipart parse rejects after timeout teardown.
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new AppError("VALIDATION_ERROR", 408, {
            reason: "Avatar upload timed out",
            timeoutMs,
          }),
        );
      }, timeoutMs);
      timer.unref();

      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        },
      );
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function readBoundedAvatarStream(
  stream: NodeJS.ReadableStream & {
    truncated?: boolean;
    resume?: () => void;
    destroy?: (err?: Error) => void;
  },
  timeoutMs = DEFAULT_AVATAR_UPLOAD_TIMEOUT_MS,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new AppError("VALIDATION_ERROR", 408, {
        reason: "Avatar upload timed out",
        timeoutMs,
      });
      stream.destroy?.(err);
    }, timeoutMs);
    timer.unref();
  }

  try {
    for await (const rawChunk of stream) {
      if (timedOut) {
        throw new AppError("VALIDATION_ERROR", 408, {
          reason: "Avatar upload timed out",
          timeoutMs,
        });
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      total += chunk.byteLength;
      if (total > MAX_AVATAR_BYTES) {
        stream.resume?.();
        throw new AppError("AVATAR_TOO_LARGE", 413, {
          maxBytes: MAX_AVATAR_BYTES,
        });
      }
      chunks.push(chunk);
    }

    if (timedOut) {
      throw new AppError("VALIDATION_ERROR", 408, {
        reason: "Avatar upload timed out",
        timeoutMs,
      });
    }

    if (stream.truncated) {
      throw new AppError("AVATAR_TOO_LARGE", 413, {
        maxBytes: MAX_AVATAR_BYTES,
      });
    }

    return Buffer.concat(chunks, total);
  } catch (err) {
    if (timedOut) {
      throw new AppError("VALIDATION_ERROR", 408, {
        reason: "Avatar upload timed out",
        timeoutMs,
      });
    }
    throw err;
  } finally {
    clearTimer();
  }
}
