import {
  BRAND_ENV_KEY,
  BrandIdSchema,
  DEFAULT_BRAND_ID,
  getBrandProfile,
  resolveBrandId,
  UsernameSchema,
} from "@lapin/shared";
import { z } from "zod";

const BooleanEnvSchema = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === "boolean") return value;
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true";
  });

function nonEmptyEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const HubConfigSchema = z.object({
  brand: BrandIdSchema.default(DEFAULT_BRAND_ID),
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
  queueExpireDays: z.coerce.number().int().min(0).max(365).default(14),
  queueMaxStorageMb: z.coerce.number().int().min(0).max(100_000).default(0),
  stagedUploadTtlSec: z.coerce.number().int().min(30).max(3600).default(900),
  stagedUploadMaxPerUser: z.coerce.number().int().min(1).max(10).default(3),
  stagedUploadMaxGlobalEntries: z.coerce.number().int().min(1).max(100).default(16),
  stagedUploadMaxTotalMb: z.coerce.number().int().min(1).max(10_000).default(512),
  seedMockPrinters: BooleanEnvSchema.default(true),
  telemetryIntervalMs: z.coerce.number().int().min(100).default(1500),
  maxCameraStreamsPerPrinter: z.coerce.number().int().positive().default(4),
  bootstrapAdminUsername: UsernameSchema.optional(),
  bootstrapAdminPassword: z.string().min(8).max(128).optional(),
  bootstrapAdminDisplayName: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .default(getBrandProfile(DEFAULT_BRAND_ID).defaults.adminDisplayName),
  webDistDir: z.string().min(1).optional(),
  serialDaemonIpcPath: z.string().trim().min(1).optional(),
  serialDaemonUrl: z.string().trim().min(1).optional(),
  serialDaemonToken: z.string().min(1).optional(),
});

export type HubConfig = z.infer<typeof HubConfigSchema>;

export function loadHubConfig(
  env: Record<string, string | undefined> = process.env,
): HubConfig {
  const brand = resolveBrandId(env[BRAND_ENV_KEY], "process environment");
  const brandDefaults = getBrandProfile(brand).defaults;
  const isProduction =
    nonEmptyEnv(env["NODE_ENV"])?.toLowerCase() === "production";
  const rawSeedMockPrinters = nonEmptyEnv(env["LAPIN_SEED_MOCK_PRINTERS"]);

  return HubConfigSchema.parse({
    brand,
    port: nonEmptyEnv(env["LAPIN_HUB_PORT"]),
    host: nonEmptyEnv(env["LAPIN_HUB_HOST"]),
    dbPath: nonEmptyEnv(env["LAPIN_DB_PATH"]),
    gcodeStorageDir: nonEmptyEnv(env["LAPIN_GCODE_DIR"]),
    sessionTtlHours: nonEmptyEnv(env["LAPIN_SESSION_TTL_HOURS"]),
    bedConfirmTtlHours: nonEmptyEnv(env["LAPIN_BED_CONFIRM_TTL_HOURS"]),
    maxUploadBytes: nonEmptyEnv(env["LAPIN_MAX_UPLOAD_BYTES"]),
    cookieSecure: nonEmptyEnv(env["LAPIN_COOKIE_SECURE"]),
    loginRateLimitMax: nonEmptyEnv(env["LAPIN_LOGIN_RATE_LIMIT_MAX"]),
    dedupWindowSec: nonEmptyEnv(env["LAPIN_DEDUP_WINDOW_SEC"]),
    queueExpireDays: nonEmptyEnv(env["LAPIN_QUEUE_EXPIRE_DAYS"]),
    queueMaxStorageMb: nonEmptyEnv(env["LAPIN_QUEUE_MAX_STORAGE_MB"]),
    stagedUploadTtlSec: nonEmptyEnv(env["LAPIN_STAGED_UPLOAD_TTL_SEC"]),
    stagedUploadMaxPerUser: nonEmptyEnv(env["LAPIN_STAGED_MAX_PER_USER"]),
    stagedUploadMaxGlobalEntries: nonEmptyEnv(env["LAPIN_STAGED_MAX_GLOBAL_ENTRIES"]),
    stagedUploadMaxTotalMb: nonEmptyEnv(env["LAPIN_STAGED_MAX_TOTAL_MB"]),
    seedMockPrinters:
      rawSeedMockPrinters !== undefined ? rawSeedMockPrinters : !isProduction,
    telemetryIntervalMs: nonEmptyEnv(env["LAPIN_TELEMETRY_INTERVAL_MS"]),
    maxCameraStreamsPerPrinter: nonEmptyEnv(env["LAPIN_MAX_CAMERA_STREAMS"]),
    bootstrapAdminUsername: nonEmptyEnv(env["LAPIN_ADMIN_USERNAME"]),
    bootstrapAdminPassword: env["LAPIN_ADMIN_PASSWORD"] || undefined,
    bootstrapAdminDisplayName:
      nonEmptyEnv(env["LAPIN_ADMIN_DISPLAY_NAME"]) ??
      brandDefaults.adminDisplayName,
    webDistDir: nonEmptyEnv(env["LAPIN_WEB_DIST_DIR"]),
    serialDaemonIpcPath: nonEmptyEnv(env["LAPIN_SERIAL_IPC_PATH"]),
    serialDaemonUrl: nonEmptyEnv(env["LAPIN_SERIAL_DAEMON_URL"]),
    serialDaemonToken: env["LAPIN_SERIAL_IPC_TOKEN"] || undefined,
  });
}
