import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  ConfirmBedInputSchema,
  CreatePrinterInputSchema,
  UpdatePrinterInputSchema,
} from "@lapin/shared";
import type { PrintService } from "../services/print.service.js";
import type { PrinterService } from "../services/printer.service.js";

export interface PrinterRoutesDeps {
  printerService: PrinterService;
  printService: PrintService;
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireMasterAdmin: (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<void>;
}

export async function registerPrinterRoutes(
  app: FastifyInstance,
  deps: PrinterRoutesDeps,
): Promise<void> {
  app.get(
    "/api/printers",
    { preHandler: deps.requireAuth },
    async (request) => ({
      printers: await deps.printerService.listPrintersWithStatus(
        request.sessionUser?.role ?? "member",
      ),
    }),
  );

  app.get<{ Params: { id: string } }>(
    "/api/printers/:id",
    { preHandler: deps.requireAuth },
    async (request) => ({
      printer: await deps.printerService.getPrinterWithStatus(
        request.params.id,
        request.sessionUser?.role ?? "member",
      ),
    }),
  );

  app.post(
    "/api/printers",
    { preHandler: deps.requireAdmin },
    async (request, reply) => {
      const input = CreatePrinterInputSchema.parse(request.body);
      const profile = await deps.printerService.createPrinter(
        request.sessionUser!,
        input,
      );
      return reply.code(201).send({ printer: profile });
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/printers/:id",
    { preHandler: deps.requireAdmin },
    async (request) => {
      const patch = UpdatePrinterInputSchema.parse(request.body);
      const profile = await deps.printerService.updatePrinter(
        request.sessionUser!,
        request.params.id,
        patch,
      );
      return { printer: profile };
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/printers/:id",
    { preHandler: deps.requireMasterAdmin },
    async (request, reply) => {
      await deps.printerService.deletePrinter(
        request.sessionUser!,
        request.params.id,
      );
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/printers/:id/bed/confirm",
    { preHandler: deps.requireAuth },
    async (request) => {
      const input = ConfirmBedInputSchema.parse(request.body);
      const profile = await deps.printerService.confirmBedClear(
        request.sessionUser!,
        request.params.id,
        input,
      );
      return { printer: profile };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/printers/:id/pause",
    { preHandler: deps.requireAuth },
    async (request) => {
      await deps.printService.pausePrint(
        request.sessionUser!,
        request.params.id,
      );
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/printers/:id/resume",
    { preHandler: deps.requireAuth },
    async (request) => {
      await deps.printService.resumePrint(
        request.sessionUser!,
        request.params.id,
      );
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/printers/:id/cancel",
    { preHandler: deps.requireAuth },
    async (request) => {
      await deps.printService.cancelPrint(
        request.sessionUser!,
        request.params.id,
      );
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/printers/:id/reset",
    { preHandler: deps.requireAuth },
    async (request) => {
      const printer = await deps.printerService.resetPrinterError(
        request.sessionUser!,
        request.params.id,
      );
      return { printer };
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/printers/:id/audit",
    { preHandler: deps.requireAuth },
    async (request) => {
      const parsed = Number(request.query.limit);
      const limit =
        Number.isFinite(parsed) && parsed >= 1
          ? Math.min(200, Math.trunc(parsed))
          : 50;
      return {
        entries: deps.printerService.getAuditLog(
          request.params.id,
          limit,
          request.sessionUser?.role ?? "member",
        ),
      };
    },
  );
}
