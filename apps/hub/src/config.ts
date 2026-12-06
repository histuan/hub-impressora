import { z } from "zod";

const BooleanEnvSchema = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === "boolean") return value;
    return value === "1" || value.toLowerCase() === "true";
  });

export const HubConfigSchema = z.object({
  port: z.coerce.number().int().min(0).max(65535).default(3000),
  host: z.string().min(1).default("0.0.0.0"),
  dbPath: z.string().min(1).default("./data/lapam-hub.db"),
  gcodeStorageDir: z.string().min(1).default("./data/gcodes"),
  sessionTtlHours: z.coerce.number().positive().default(168),
  bedConfirmTtlHours: z.coerce.number().positive().default(24),
  maxUploadBytes: z.coerce.number().int().positive().default(200 * 1024 * 1024),
  cookieSecure: BooleanEnvSchema.default(false),
  loginRateLimitMax: z.coerce.number().int().positive().default(10),
  dedupWindowSec: z.coerce.number().int().nonnegative().default(300),
  seedMockPrinters: BooleanEnvSchema.default(true),
  telemetryIntervalMs: z.coerce.number().int().min(100).default(1500),
  maxCameraStreamsPerPrinter: z.coerce.number().int().positive().default(4),
  bootstrapAdminUsername: z.string().trim().min(3).max(32).optional(),
  bootstrapAdminPassword: z.string().min(8).max(128).optional(),
  bootstrapAdminDisplayName: z.string().trim().min(1).max(80).default("Administrador LAPAM"),
  webDistDir: z.string().min(1).optional(),
});

export type HubConfig = z.infer<typeof HubConfigSchema>;

export function loadHubConfig(
  env: Record<string, string | undefined> = process.env,
): HubConfig {
  return HubConfigSchema.parse({
    port: env["LAPAM_HUB_PORT"],
    host: env["LAPAM_HUB_HOST"],
    dbPath: env["LAPAM_DB_PATH"],
    gcodeStorageDir: env["LAPAM_GCODE_DIR"],
    sessionTtlHours: env["LAPAM_SESSION_TTL_HOURS"],
    bedConfirmTtlHours: env["LAPAM_BED_CONFIRM_TTL_HOURS"],
    maxUploadBytes: env["LAPAM_MAX_UPLOAD_BYTES"],
    cookieSecure: env["LAPAM_COOKIE_SECURE"],
    loginRateLimitMax: env["LAPAM_LOGIN_RATE_LIMIT_MAX"],
    dedupWindowSec: env["LAPAM_DEDUP_WINDOW_SEC"],
    seedMockPrinters: env["LAPAM_SEED_MOCK_PRINTERS"],
    telemetryIntervalMs: env["LAPAM_TELEMETRY_INTERVAL_MS"],
    maxCameraStreamsPerPrinter: env["LAPAM_MAX_CAMERA_STREAMS"],
    bootstrapAdminUsername: env["LAPAM_ADMIN_USERNAME"] || undefined,
    bootstrapAdminPassword: env["LAPAM_ADMIN_PASSWORD"] || undefined,
    bootstrapAdminDisplayName: env["LAPAM_ADMIN_DISPLAY_NAME"] || undefined,
    webDistDir: env["LAPAM_WEB_DIST_DIR"] || undefined,
  });
}
