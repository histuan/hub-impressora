import { z } from "zod";

export const AdapterTypeSchema = z.enum(["mock", "moonraker", "marlin-serial"]);
export type AdapterType = z.infer<typeof AdapterTypeSchema>;

export const BedStateSchema = z.enum([
  "unknown",
  "occupied",
  "clear_confirmed",
  "printing",
]);
export type BedState = z.infer<typeof BedStateSchema>;

export const PrinterOperationalStateSchema = z.enum([
  "offline",
  "idle",
  "heating",
  "printing",
  "paused",
  "error",
]);
export type PrinterOperationalState = z.infer<
  typeof PrinterOperationalStateSchema
>;

export const MockConnectionConfigSchema = z.object({
  type: z.literal("mock"),
  preset: z.enum(["k1-max", "ender-3-v2", "custom"]),
  speedMultiplier: z.number().min(1).max(1000).default(60),
});
export type MockConnectionConfig = z.infer<typeof MockConnectionConfigSchema>;

export const MoonrakerConnectionConfigSchema = z.object({
  type: z.literal("moonraker"),
  baseUrl: z.url(),
  apiKey: z.string().min(1).optional(),
  minFreeStorageMb: z.number().int().min(100).default(500),
});
export type MoonrakerConnectionConfig = z.infer<
  typeof MoonrakerConnectionConfigSchema
>;

export const MarlinSerialConnectionConfigSchema = z.object({
  type: z.literal("marlin-serial"),
  devicePath: z
    .string()
    .min(1)
    .refine(
      (value) =>
        value.startsWith("/dev/serial/by-path/") ||
        value.startsWith("/dev/lapam-"),
      {
        message:
          "USB serial path must use /dev/serial/by-path/ or a /dev/lapam- udev symlink",
      },
    ),
  baudRate: z.number().int().positive().default(115200),
  daemonUrl: z.url().optional(),
});
export type MarlinSerialConnectionConfig = z.infer<
  typeof MarlinSerialConnectionConfigSchema
>;

export const PrinterConnectionConfigSchema = z.discriminatedUnion("type", [
  MockConnectionConfigSchema,
  MoonrakerConnectionConfigSchema,
  MarlinSerialConnectionConfigSchema,
]);
export type PrinterConnectionConfig = z.infer<
  typeof PrinterConnectionConfigSchema
>;

export const PrinterPhysicalLimitsSchema = z.object({
  bedX: z.number().positive().max(2000),
  bedY: z.number().positive().max(2000),
  bedZ: z.number().positive().max(2000),
  maxNozzleTemp: z.number().int().min(150).max(500),
  maxBedTemp: z.number().int().min(0).max(200),
});
export type PrinterPhysicalLimits = z.infer<typeof PrinterPhysicalLimitsSchema>;

export const PrinterProfileSchema = PrinterPhysicalLimitsSchema.extend({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(80),
  adapterType: AdapterTypeSchema,
  connectionConfig: PrinterConnectionConfigSchema,
  cameraUrl: z.url().nullable(),
  bedState: BedStateSchema,
  bedConfirmedBy: z.string().nullable(),
  bedConfirmedAt: z.string().datetime().nullable(),
  maintenanceMode: z.boolean(),
  createdAt: z.string().datetime(),
});
export type PrinterProfile = z.infer<typeof PrinterProfileSchema>;

export const CreatePrinterInputSchema = PrinterPhysicalLimitsSchema.extend({
  name: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(80),
  connectionConfig: PrinterConnectionConfigSchema,
  cameraUrl: z.url().nullable().default(null),
  maintenanceMode: z.boolean().default(false),
});
export type CreatePrinterInput = z.infer<typeof CreatePrinterInputSchema>;

export const UpdatePrinterInputSchema = PrinterPhysicalLimitsSchema.partial().extend({
  name: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(80).optional(),
  connectionConfig: PrinterConnectionConfigSchema.optional(),
  cameraUrl: z.url().nullable().optional(),
  maintenanceMode: z.boolean().optional(),
});
export type UpdatePrinterInput = z.infer<typeof UpdatePrinterInputSchema>;

export const PrinterTemperaturesSchema = z.object({
  nozzleCurrent: z.number(),
  nozzleTarget: z.number(),
  bedCurrent: z.number(),
  bedTarget: z.number(),
});
export type PrinterTemperatures = z.infer<typeof PrinterTemperaturesSchema>;

export const PrinterStatusSchema = z.object({
  printerId: z.string().min(1),
  state: PrinterOperationalStateSchema,
  temperatures: PrinterTemperaturesSchema,
  progress: z.number().min(0).max(1),
  currentFilename: z.string().nullable(),
  printDurationSec: z.number().nonnegative(),
  estimatedTotalSec: z.number().nonnegative().nullable(),
  message: z.string().nullable(),
  updatedAt: z.string().datetime(),
});
export type PrinterStatus = z.infer<typeof PrinterStatusSchema>;

export const ConfirmBedInputSchema = z.object({
  mode: z.enum(["local", "remote_camera"]),
  confirmedTwice: z.literal(true),
});
export type ConfirmBedInput = z.infer<typeof ConfirmBedInputSchema>;
