import { z } from "zod";

// Require first char after `by-path/` or `lapin-` to be alphanumeric/`_`/`+`/`-`
// so `/dev/serial/by-path/.` and traversal sequences are rejected consistently across Hub & serial-daemon.
export const MARLIN_DEVICE_PATH_RE =
  /^\/dev\/(?:serial\/by-path\/[A-Za-z0-9_+-][A-Za-z0-9._:+-]*|lapin-[A-Za-z0-9_+-][A-Za-z0-9._-]*)$/;

function isLoopbackIpOrHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  if (lower === "localhost") {
    return true;
  }
  const bare =
    lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  if (bare === "::1" || bare === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const ipv4Parts = bare.split(".");
  if (ipv4Parts.length === 4 && ipv4Parts[0] === "127") {
    return ipv4Parts.every(
      (part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255,
    );
  }
  return false;
}

export const LoopbackHttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (
          parsed.protocol === "http:" &&
          parsed.hostname.length > 0 &&
          parsed.username === "" &&
          parsed.password === "" &&
          isLoopbackIpOrHost(parsed.hostname)
        );
      } catch {
        return false;
      }
    },
    {
      message:
        "Serial daemon URL must use http:// targeting local loopback (127.0.0.1, localhost, or [::1]) without embedded credentials",
    },
  );

export const HttpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.hostname.length > 0 &&
          parsed.username === "" &&
          parsed.password === ""
        );
      } catch {
        return false;
      }
    },
    {
      message:
        "URL must use http:// or https:// without embedded credentials",
    },
  );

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
  baseUrl: HttpUrlSchema,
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
    .max(256)
    .refine(
      (value) =>
        MARLIN_DEVICE_PATH_RE.test(value) &&
        !value.includes(".."),
      {
        message:
          "USB serial path must use /dev/serial/by-path/<id> or a /dev/lapin-<id> udev symlink without path traversal",
      },
    ),
  baudRate: z.number().int().min(9600).max(1_000_000).default(115200),
  daemonUrl: LoopbackHttpUrlSchema.optional(),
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
  cameraUrl: HttpUrlSchema.nullable(),
  bedState: BedStateSchema,
  bedConfirmedBy: z.string().nullable(),
  bedConfirmedAt: z.string().datetime().nullable(),
  bedConfirmExpiresAt: z.string().datetime().nullable().optional(),
  maintenanceMode: z.boolean(),
  queuePaused: z.boolean().default(false),
  createdAt: z.string().datetime(),
});
export type PrinterProfile = z.infer<typeof PrinterProfileSchema>;

export const CreatePrinterInputSchema = PrinterPhysicalLimitsSchema.extend({
  name: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(80),
  connectionConfig: PrinterConnectionConfigSchema,
  cameraUrl: HttpUrlSchema.nullable().default(null),
  maintenanceMode: z.boolean().default(false),
});
export type CreatePrinterInput = z.infer<typeof CreatePrinterInputSchema>;

export const UpdatePrinterInputSchema = PrinterPhysicalLimitsSchema.partial().extend({
  name: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(80).optional(),
  connectionConfig: PrinterConnectionConfigSchema.optional(),
  cameraUrl: HttpUrlSchema.nullable().optional(),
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
  temperaturesAvailable: z.boolean().optional(),
  temperaturesUpdatedAt: z.string().datetime().nullable().optional(),
  nozzleTempAvailable: z.boolean().optional(),
  bedTempAvailable: z.boolean().optional(),
  nozzleTempUpdatedAt: z.string().datetime().nullable().optional(),
  bedTempUpdatedAt: z.string().datetime().nullable().optional(),
  progress: z.number().min(0).max(1),
  currentFilename: z.string().nullable(),
  printDurationSec: z.number().nonnegative(),
  estimatedTotalSec: z.number().nonnegative().nullable(),
  message: z.string().nullable(),
  updatedAt: z.string().datetime(),
  statusRev: z.number().int().nonnegative().optional(),
});
export type PrinterStatus = z.infer<typeof PrinterStatusSchema>;

export const ConfirmBedInputSchema = z.object({
  mode: z.enum(["local", "remote_camera"]),
  confirmedTwice: z.literal(true),
});
export type ConfirmBedInput = z.infer<typeof ConfirmBedInputSchema>;
