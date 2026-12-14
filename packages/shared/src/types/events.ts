import { z } from "zod";
import { PrintJobSchema } from "./job.js";
import { BedStateSchema, PrinterStatusSchema } from "./printer.js";

export interface EventCursor {
  bootId: string;
  seq: number;
}

const EventCursorFields = {
  bootId: z.string().min(1).optional(),
  seq: z.number().int().nonnegative().optional(),
};

export const HubEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hub.hello"),
    serverTime: z.string().datetime(),
    ...EventCursorFields,
  }),
  z.object({
    type: z.literal("printer.status"),
    status: PrinterStatusSchema,
    ...EventCursorFields,
  }),
  z.object({
    type: z.literal("printer.bed_state"),
    printerId: z.string().min(1),
    bedState: BedStateSchema,
    bedConfirmedBy: z.string().nullable(),
    bedConfirmedAt: z.string().datetime().nullable(),
    bedConfirmExpiresAt: z.string().datetime().nullable().optional(),
    ...EventCursorFields,
  }),
  z.object({
    type: z.literal("job.updated"),
    job: PrintJobSchema,
    ...EventCursorFields,
  }),
  z.object({
    type: z.literal("printer.changed"),
    printerId: z.string().min(1),
    action: z.enum(["created", "updated", "deleted"]),
    ...EventCursorFields,
  }),
  z.object({
    type: z.literal("queue.updated"),
    action: z
      .enum([
        "enqueued",
        "dispatched",
        "updated",
        "reordered",
        "removed",
        "expired",
        "pause_changed",
      ])
      .optional(),
    itemId: z.string().min(1).optional(),
    printerId: z.string().min(1).optional(),
    ...EventCursorFields,
  }),
]);
export type HubEvent = z.infer<typeof HubEventSchema>;
