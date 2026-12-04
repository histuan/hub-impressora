import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  ConfirmBedInputSchema,
  CreatePrinterInputSchema,
  UpdatePrinterInputSchema,
} from "@lapam/shared";
import type { PrintService } from "../services/print.service.js";
import type { PrinterService } from "../services/printer.service.js";

export interface PrinterRoutesDeps {
  printerService: PrinterService;
  printService: PrintService;
  requireAuth: (request: FastifyRequest) => Promise<void>;
  requireAdmin: (request: FastifyRequest) => Promise<void>;
}

export async function registerPrinterRoutes(
  app: FastifyInstance,
  deps: PrinterRoutesDeps,
): Promise<void> {
  app.get(
    "/api/printers",
    { preHandler: deps.requireAuth },
    async () => ({
      printers: await deps.printerService.listPrintersWithStatus(),
    }),
  );

  app.get<{ Params: { id: string } }>(
    "/api/printers/:id",
    { preHandler: deps.requireAuth },
    async (request) => ({
      printer: await deps.printerService.getPrinterWithStatus(request.params.id),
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
    { preHandler: deps.requireAdmin },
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

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/api/printers/:id/audit",
    { preHandler: deps.requireAuth },
    async (request) => {
      const limit = Math.min(200, Math.max(1, Number(request.query.limit) || 50));
      return {
        entries: deps.printerService.getAuditLog(request.params.id, limit),
      };
    },
  );
}
