import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError, StartStagedPrintSchema } from "@lapin/shared";
import type { HubEventBus } from "../events/event-bus.js";
import type { PrintService } from "../services/print.service.js";
import { DEFAULT_UPLOAD_CHUNK_IDLE_TIMEOUT_MS } from "../storage/gcode-store.js";

export interface JobRoutesDeps {
  printService: PrintService;
  eventBus: HubEventBus;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  uploadChunkIdleTimeoutMs?: number | undefined;
}

interface PrintQuerystring {
  confirmWarnings?: string;
  allowDuplicate?: string;
  overrideQueue?: string;
}

export async function registerJobRoutes(
  app: FastifyInstance,
  deps: JobRoutesDeps,
): Promise<void> {
  app.get<{ Querystring: { printerId?: string; limit?: string } }>(
    "/api/jobs",
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const cursor = deps.eventBus.getCursor();
      const limit = parseIntegerLimit(request.query.limit, 50, 200);
      const jobs = deps.printService.listJobs(limit, request.query.printerId);
      reply
        .header("x-lapin-boot-id", cursor.bootId)
        .header("x-lapin-event-seq", String(cursor.seq));
      return { jobs };
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/jobs/:id/thumbnail",
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const png = await deps.printService.getJobThumbnail(request.params.id);
      if (!png) {
        return reply.code(404).send({
          error: { code: "VALIDATION_ERROR", details: { reason: "Thumbnail not found" } },
        });
      }
      return reply
        .header("content-type", "image/png")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("cache-control", "private, max-age=3600")
        .send(png);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/printers/:id/validate",
    {
      preHandler: [
        deps.requireAuth,
        app.rateLimit({
          max: 30,
          timeWindow: "1 minute",
          keyGenerator: (req) =>
            req.sessionUser ? `user:${req.sessionUser.id}` : req.ip,
        }),
      ],
    },
    async (request) => {
      const partTimeoutMs =
        deps.uploadChunkIdleTimeoutMs ?? DEFAULT_UPLOAD_CHUNK_IDLE_TIMEOUT_MS;
      const filePart = await withMultipartPartDeadline(
        request.file(),
        partTimeoutMs,
      );
      if (!filePart) {
        throw new AppError("VALIDATION_ERROR", 400, {
          reason: "Missing multipart file field",
        });
      }

      const result = await deps.printService.validateUpload(
        request.params.id,
        sanitizeFilename(filePart.filename),
        filePart.file,
      );
      return result;
    },
  );

  app.post<{ Params: { id: string }; Querystring: PrintQuerystring }>(
    "/api/printers/:id/print",
    {
      preHandler: [
        deps.requireAuth,
        app.rateLimit({
          max: 30,
          timeWindow: "1 minute",
          keyGenerator: (req) =>
            req.sessionUser ? `user:${req.sessionUser.id}` : req.ip,
        }),
      ],
    },
    async (request, reply) => {
      if (!request.isMultipart()) {
        const input = StartStagedPrintSchema.parse(request.body);
        const result = await deps.printService.startStagedPrint(
          request.sessionUser!,
          request.params.id,
          input.stagedUploadId,
          {
            confirmWarnings:
              input.confirmWarnings ||
              isTruthyFlag(request.query.confirmWarnings),
            allowDuplicate:
              input.allowDuplicate || isTruthyFlag(request.query.allowDuplicate),
            overrideQueue:
              input.overrideQueue || isTruthyFlag(request.query.overrideQueue),
            ...(request.sessionTokenHash
              ? { sessionTokenHash: request.sessionTokenHash }
              : {}),
          },
        );
        return reply.code(201).send(result);
      }

      const partTimeoutMs =
        deps.uploadChunkIdleTimeoutMs ?? DEFAULT_UPLOAD_CHUNK_IDLE_TIMEOUT_MS;
      const filePart = await withMultipartPartDeadline(
        request.file(),
        partTimeoutMs,
      );
      if (!filePart) {
        throw new AppError("VALIDATION_ERROR", 400, {
          reason: "Missing multipart file field",
        });
      }

      const confirmWarnings =
        isTruthyFlag(request.query.confirmWarnings) ||
        isTruthyField(filePart.fields["confirmWarnings"]);
      const allowDuplicate =
        isTruthyFlag(request.query.allowDuplicate) ||
        isTruthyField(filePart.fields["allowDuplicate"]);
      const overrideQueue =
        isTruthyFlag(request.query.overrideQueue) ||
        isTruthyField(filePart.fields["overrideQueue"]);

      const result = await deps.printService.startUploadedPrint(
        request.sessionUser!,
        request.params.id,
        sanitizeFilename(filePart.filename),
        filePart.file,
        {
          confirmWarnings,
          allowDuplicate,
          overrideQueue,
          ...(request.sessionTokenHash
            ? { sessionTokenHash: request.sessionTokenHash }
            : {}),
        },
      );

      return reply.code(201).send(result);
    },
  );
}

export function sanitizeFilename(raw: string | undefined): string {
  const base = (raw ?? "upload.gcode").split(/[\\/]/).pop() ?? "upload.gcode";
  const cleaned = base.replace(/[^\w.\-() ]+/g, "_").trim();
  if (
    cleaned.length === 0 ||
    cleaned === "." ||
    cleaned === ".." ||
    cleaned.startsWith(".")
  ) {
    return "upload.gcode";
  }
  return cleaned.slice(0, 120);
}

function parseIntegerLimit(
  raw: string | undefined,
  fallback: number,
  max: number,
): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.min(max, Math.max(1, Math.trunc(parsed)));
}

function isTruthyFlag(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

function isTruthyField(field: unknown): boolean {
  if (!field || typeof field !== "object") {
    return false;
  }
  const value = (field as { value?: unknown }).value;
  return value === "true" || value === "1";
}

export async function withMultipartPartDeadline<T>(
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
            reason: "Upload stream timed out due to inactivity",
            idleTimeoutMs: timeoutMs,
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
