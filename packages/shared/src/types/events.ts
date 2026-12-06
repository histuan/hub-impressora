import { z } from "zod";
import { PrintJobSchema } from "./job.js";
import { BedStateSchema, PrinterStatusSchema } from "./printer.js";

export const HubEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hub.hello"),
    serverTime: z.string().datetime(),
  }),
  z.object({
    type: z.literal("printer.status"),
    status: PrinterStatusSchema,
  }),
  z.object({
    type: z.literal("printer.bed_state"),
    printerId: z.string().min(1),
    bedState: BedStateSchema,
    bedConfirmedBy: z.string().nullable(),
    bedConfirmedAt: z.string().datetime().nullable(),
  }),
  z.object({
    type: z.literal("job.updated"),
    job: PrintJobSchema,
  }),
  z.object({
    type: z.literal("printer.changed"),
    printerId: z.string().min(1),
    action: z.enum(["created", "updated", "deleted"]),
  }),
]);
export type HubEvent = z.infer<typeof HubEventSchema>;
