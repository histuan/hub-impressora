import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  AppError,
  BulkDeleteQueueSchema,
  EnqueueFromJobSchema,
  EnqueueStagedSchema,
  PatchQueueAdminSchema,
  PatchQueueNoteSchema,
  QueueTargetScopeSchema,
  ReorderQueueSchema,
  StartQueuedItemSchema,
  type EventCursor,
} from "@lapin/shared";
import type { HubEventBus } from "../events/event-bus.js";
import type { QueueService } from "../services/queue.service.js";
import { DEFAULT_UPLOAD_CHUNK_IDLE_TIMEOUT_MS } from "../storage/gcode-store.js";
import { sanitizeFilename, withMultipartPartDeadline } from "./jobs.routes.js";

export interface QueueRoutesDeps {
  queueService: QueueService;
  eventBus: HubEventBus;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  uploadChunkIdleTimeoutMs?: number | undefined;
}

export async function registerQueueRoutes(
  app: FastifyInstance,
  deps: QueueRoutesDeps,
): Promise<void> {
  const userRateLimit = app.rateLimit({
    max: 30,
    timeWindow: "1 minute",
    keyGenerator: (req) =>
      req.sessionUser ? `user:${req.sessionUser.id}` : req.ip,
  });

  app.post<{ Querystring: { replaceStagedId?: string } }>(
    "/api/gcode/analyze",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request, reply) => {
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

      const replaceStagedId =
        nonEmptyString(request.query.replaceStagedId) ??
        readStringField(filePart.fields["replaceStagedId"]);

      const cursorHolder: { value?: EventCursor } = {};
      const result = await deps.queueService.analyzeMultiPrinterUpload(
        request.sessionUser!,
        sanitizeFilename(filePart.filename),
        filePart.file,
        {
          replaceStagedId,
          ...(request.sessionTokenHash
            ? { sessionTokenHash: request.sessionTokenHash }
            : {}),
          onCursor: (cursor) => {
            cursorHolder.value = cursor;
          },
        },
      );
      if (cursorHolder.value) {
        reply
          .header("x-lapin-boot-id", cursorHolder.value.bootId)
          .header("x-lapin-event-seq", String(cursorHolder.value.seq));
      }
      return result;
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/gcode/staged/:id",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request, reply) => {
      await deps.queueService.releaseStagedUpload(
        request.sessionUser!,
        request.params.id,
      );
      return reply.code(204).send();
    },
  );

  app.get(
    "/api/queue",
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const cursor = deps.eventBus.getCursor();
      const snapshot = await deps.queueService.getQueueSnapshot(
        request.sessionUser?.role ?? "member",
      );
      reply
        .header("x-lapin-boot-id", cursor.bootId)
        .header("x-lapin-event-seq", String(cursor.seq));
      return snapshot;
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/queue/:id/thumbnail",
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const png = await deps.queueService.getQueueThumbnail(request.params.id);
      if (!png) {
        return reply.code(404).send({
          error: {
            code: "VALIDATION_ERROR",
            details: { reason: "Thumbnail not found" },
          },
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

  app.post<{
    Querystring: {
      targetScope?: string;
      targetPrinterId?: string;
      copies?: string;
      note?: string;
      confirmWarnings?: string;
    };
  }>(
    "/api/queue",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request, reply) => {
      if (request.isMultipart()) {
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

        const rawScope =
          nonEmptyString(request.query.targetScope) ??
          readStringField(filePart.fields["targetScope"]) ??
          "model";
        const targetScope = QueueTargetScopeSchema.parse(rawScope);
        const targetPrinterId =
          nonEmptyString(request.query.targetPrinterId) ??
          readStringField(filePart.fields["targetPrinterId"]) ??
          null;
        const rawCopies =
          nonEmptyString(request.query.copies) ??
          readStringField(filePart.fields["copies"]);
        const copies = rawCopies !== undefined ? Number(rawCopies) : 1;
        if (!Number.isInteger(copies) || copies < 1 || copies > 10) {
          filePart.file.resume();
          throw new AppError("VALIDATION_ERROR", 400, {
            reason: "copies must be an integer between 1 and 10",
          });
        }
        const rawNote =
          request.query.note ?? readStringField(filePart.fields["note"]);
        if (rawNote !== undefined && rawNote.trim().length > 140) {
          filePart.file.resume();
          throw new AppError("VALIDATION_ERROR", 400, {
            reason: "note must be at most 140 characters",
          });
        }
        const confirmWarnings =
          isTruthyFlag(request.query.confirmWarnings) ||
          isTruthyField(filePart.fields["confirmWarnings"]);

        const items = await deps.queueService.enqueueUploaded(
          request.sessionUser!,
          sanitizeFilename(filePart.filename),
          filePart.file,
          {
            targetScope,
            targetPrinterId,
            copies,
            note: rawNote !== undefined ? rawNote.trim() || null : null,
            confirmWarnings,
            ...(request.sessionTokenHash
              ? { sessionTokenHash: request.sessionTokenHash }
              : {}),
          },
        );
        return reply.code(201).send({ items });
      }

      const input = EnqueueStagedSchema.parse(request.body);
      const items = await deps.queueService.enqueueStaged(
        request.sessionUser!,
        input,
        request.sessionTokenHash,
      );
      return reply.code(201).send({ items });
    },
  );

  app.post<{ Params: { jobId: string } }>(
    "/api/queue/from-job/:jobId",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request, reply) => {
      const input = EnqueueFromJobSchema.parse(request.body ?? {});
      const items = await deps.queueService.enqueueFromJob(
        request.sessionUser!,
        request.params.jobId,
        input,
        request.sessionTokenHash,
      );
      return reply.code(201).send({ items });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/queue/:id/start",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request, reply) => {
      const input = StartQueuedItemSchema.parse(request.body);
      const result = await deps.queueService.startQueuedItem(
        request.sessionUser!,
        request.params.id,
        input,
        request.sessionTokenHash,
      );
      return reply.code(201).send(result);
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/queue/:id/note",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request) => {
      const input = PatchQueueNoteSchema.parse(request.body);
      const item = deps.queueService.updateNote(
        request.sessionUser!,
        request.params.id,
        input.note,
        request.sessionTokenHash,
      );
      return { item };
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { reason?: string } }>(
    "/api/queue/:id",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request) => {
      const reason = nonEmptyString(request.query.reason)?.slice(0, 200);
      const item = deps.queueService.deleteItem(
        request.sessionUser!,
        request.params.id,
        reason,
        request.sessionTokenHash,
      );
      return { item };
    },
  );

  app.post(
    "/api/queue/bulk-delete",
    { preHandler: [deps.requireAuth, userRateLimit] },
    async (request) => {
      const input = BulkDeleteQueueSchema.parse(request.body);
      const removedIds = deps.queueService.bulkDelete(
        request.sessionUser!,
        input.ids,
        input.reason,
        request.sessionTokenHash,
      );
      return { removedIds };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/queue/:id/promote",
    { preHandler: [deps.requireAdmin, userRateLimit] },
    async (request) => {
      const item = deps.queueService.promoteItem(
        request.sessionUser!,
        request.params.id,
        request.sessionTokenHash,
      );
      return { item };
    },
  );

  app.patch(
    "/api/queue/reorder",
    { preHandler: [deps.requireAdmin, userRateLimit] },
    async (request) => {
      const input = ReorderQueueSchema.parse(request.body);
      deps.queueService.reorderModel(
        request.sessionUser!,
        input.targetModel,
        input.orderedIds,
        request.sessionTokenHash,
      );
      return { ok: true };
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/queue/:id",
    { preHandler: [deps.requireAdmin, userRateLimit] },
    async (request) => {
      const patch = PatchQueueAdminSchema.parse(request.body);
      const item = await deps.queueService.updateAdminItem(
        request.sessionUser!,
        request.params.id,
        patch,
        request.sessionTokenHash,
      );
      return { item };
    },
  );
}

function nonEmptyString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringField(field: unknown): string | undefined {
  if (!field || typeof field !== "object") {
    return undefined;
  }
  const value = (field as { value?: unknown }).value;
  return typeof value === "string" ? value : undefined;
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
