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
  dbPath: z.string().min(1).default("./data/lapin-hub.db"),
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
  bootstrapAdminDisplayName: z.string().trim().min(1).max(80).default("Administrador LAPIN"),
  webDistDir: z.string().min(1).optional(),
  serialDaemonIpcPath: z.string().trim().min(1).optional(),
  serialDaemonUrl: z.string().trim().min(1).optional(),
  serialDaemonToken: z.string().min(1).optional(),
});

export type HubConfig = z.infer<typeof HubConfigSchema>;

export function loadHubConfig(
  env: Record<string, string | undefined> = process.env,
): HubConfig {
  return HubConfigSchema.parse({
    port: env["LAPIN_HUB_PORT"],
    host: env["LAPIN_HUB_HOST"],
    dbPath: env["LAPIN_DB_PATH"],
    gcodeStorageDir: env["LAPIN_GCODE_DIR"],
    sessionTtlHours: env["LAPIN_SESSION_TTL_HOURS"],
    bedConfirmTtlHours: env["LAPIN_BED_CONFIRM_TTL_HOURS"],
    maxUploadBytes: env["LAPIN_MAX_UPLOAD_BYTES"],
    cookieSecure: env["LAPIN_COOKIE_SECURE"],
    loginRateLimitMax: env["LAPIN_LOGIN_RATE_LIMIT_MAX"],
    dedupWindowSec: env["LAPIN_DEDUP_WINDOW_SEC"],
    seedMockPrinters: env["LAPIN_SEED_MOCK_PRINTERS"],
    telemetryIntervalMs: env["LAPIN_TELEMETRY_INTERVAL_MS"],
    maxCameraStreamsPerPrinter: env["LAPIN_MAX_CAMERA_STREAMS"],
    bootstrapAdminUsername: env["LAPIN_ADMIN_USERNAME"] || undefined,
    bootstrapAdminPassword: env["LAPIN_ADMIN_PASSWORD"] || undefined,
    bootstrapAdminDisplayName: env["LAPIN_ADMIN_DISPLAY_NAME"] || undefined,
    webDistDir: env["LAPIN_WEB_DIST_DIR"] || undefined,
    serialDaemonIpcPath: env["LAPIN_SERIAL_IPC_PATH"] || undefined,
    serialDaemonUrl: env["LAPIN_SERIAL_DAEMON_URL"] || undefined,
    serialDaemonToken: env["LAPIN_SERIAL_IPC_TOKEN"] || undefined,
  });
}
