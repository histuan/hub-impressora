import type { FastifyInstance, FastifyRequest } from "fastify";
import { AppError } from "@lapam/shared";
import type { PrintService } from "../services/print.service.js";

export interface JobRoutesDeps {
  printService: PrintService;
  requireAuth: (request: FastifyRequest) => Promise<void>;
}

interface PrintQuerystring {
  confirmWarnings?: string;
  allowDuplicate?: string;
}

export async function registerJobRoutes(
  app: FastifyInstance,
  deps: JobRoutesDeps,
): Promise<void> {
  app.get<{ Querystring: { printerId?: string; limit?: string } }>(
    "/api/jobs",
    { preHandler: deps.requireAuth },
    async (request) => {
      const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 50));
      return {
        jobs: deps.printService.listJobs(limit, request.query.printerId),
      };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/printers/:id/validate",
    { preHandler: deps.requireAuth },
    async (request) => {
      const filePart = await request.file();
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
    { preHandler: deps.requireAuth },
    async (request, reply) => {
      const filePart = await request.file();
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

      const result = await deps.printService.startUploadedPrint(
        request.sessionUser!,
        request.params.id,
        sanitizeFilename(filePart.filename),
        filePart.file,
        { confirmWarnings, allowDuplicate },
      );

      return reply.code(201).send(result);
    },
  );
}

function sanitizeFilename(raw: string | undefined): string {
  const base = (raw ?? "upload.gcode").split(/[\\/]/).pop() ?? "upload.gcode";
  const cleaned = base.replace(/[^\w.\-() ]+/g, "_").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 120) : "upload.gcode";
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
