import net from "node:net";
import { MARLIN_DEVICE_PATH_RE } from "@lapin/shared";
import { z } from "zod";

export { MARLIN_DEVICE_PATH_RE };

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost") {
    return true;
  }
  const bare =
    normalized.startsWith("[") && normalized.endsWith("]")
      ? normalized.slice(1, -1)
      : normalized;
  if (bare === "::1" || bare === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (net.isIPv4(bare)) {
    return bare.startsWith("127.");
  }
  return false;
}

export function normalizeLoopbackBindHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (normalized === "localhost") {
    return "127.0.0.1";
  }
  return normalized.startsWith("[") && normalized.endsWith("]")
    ? normalized.slice(1, -1)
    : normalized;
}

export function assertValidMarlinDevicePath(devicePath: string): void {
  if (
    typeof devicePath !== "string" ||
    devicePath.length === 0 ||
    devicePath.length > 256 ||
    devicePath.includes("\0") ||
    devicePath.includes("..") ||
    !MARLIN_DEVICE_PATH_RE.test(devicePath)
  ) {
    throw new Error(
      "Invalid USB serial devicePath: must match /dev/serial/by-path/<id> or /dev/lapin-<id> without traversal",
    );
  }
}

export const SerialDaemonConfigSchema = z
  .object({
    ipcPath: z.string().trim().min(1).optional(),
    ipcHost: z
      .string()
      .trim()
      .min(1)
      .default("127.0.0.1")
      .refine((host) => isLoopbackHost(host), {
        message:
          "Serial daemon TCP host must be loopback only (127.0.0.1, ::1, or localhost)",
      }),
    ipcPort: z.coerce.number().int().min(0).max(65535).default(3001),
    ipcToken: z.string().min(16).max(256).optional(),
    gcodeBaseDir: z.string().trim().min(1).default("./data/gcodes"),
    dtrSettleMs: z.coerce.number().int().min(0).max(30_000).default(3000),
    commandTimeoutMs: z.coerce
      .number()
      .int()
      .min(50)
      .max(300_000)
      .default(30_000),
    longCommandTimeoutMs: z.coerce
      .number()
      .int()
      .min(50)
      .max(600_000)
      .optional(),
    busyTimeoutMs: z.coerce
      .number()
      .int()
      .min(50)
      .max(300_000)
      .default(30_000),
    tempPollIntervalMs: z.coerce
      .number()
      .int()
      .min(0)
      .max(60_000)
      .default(5_000),
    maxResendRetriesPerLine: z.coerce.number().int().min(1).max(50).default(8),
    historyBufferSize: z.coerce.number().int().min(16).max(1024).default(128),
    cancelMacroTimeoutMs: z.coerce
      .number()
      .int()
      .min(100)
      .max(120_000)
      .default(15_000),
    resendFlushGraceMs: z.coerce.number().int().min(10).max(5000).default(150),
    statusEmitThrottleMs: z.coerce.number().int().min(0).max(5000).default(250),
  })
  .superRefine((cfg, ctx) => {
    // Require token on TCP loopback always, and also on Windows named pipes (no chmod 0600).
    const requiresToken = !cfg.ipcPath || process.platform === "win32";
    if (requiresToken && !cfg.ipcToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ipcToken"],
        message:
          "LAPIN_SERIAL_IPC_TOKEN (min 16 chars) is mandatory when using TCP loopback or Windows IPC",
      });
    }
  });

export type SerialDaemonConfig = z.infer<typeof SerialDaemonConfigSchema>;

export function loadSerialDaemonConfig(
  env: Record<string, string | undefined> = process.env,
): SerialDaemonConfig {
  return SerialDaemonConfigSchema.parse({
    ipcPath: env["LAPIN_SERIAL_IPC_PATH"] || undefined,
    ipcHost: env["LAPIN_SERIAL_IPC_HOST"] || undefined,
    ipcPort: env["LAPIN_SERIAL_IPC_PORT"] || undefined,
    ipcToken: env["LAPIN_SERIAL_IPC_TOKEN"] || undefined,
    gcodeBaseDir: env["LAPIN_GCODE_DIR"] || undefined,
    dtrSettleMs: env["LAPIN_SERIAL_DTR_SETTLE_MS"] || undefined,
    commandTimeoutMs: env["LAPIN_SERIAL_CMD_TIMEOUT_MS"] || undefined,
    longCommandTimeoutMs: env["LAPIN_SERIAL_LONG_CMD_TIMEOUT_MS"] || undefined,
    busyTimeoutMs: env["LAPIN_SERIAL_BUSY_TIMEOUT_MS"] || undefined,
    tempPollIntervalMs: env["LAPIN_SERIAL_TEMP_POLL_MS"] || undefined,
    maxResendRetriesPerLine: env["LAPIN_SERIAL_MAX_RESENDS"] || undefined,
    historyBufferSize: env["LAPIN_SERIAL_HISTORY_SIZE"] || undefined,
    cancelMacroTimeoutMs: env["LAPIN_SERIAL_CANCEL_TIMEOUT_MS"] || undefined,
    resendFlushGraceMs: env["LAPIN_SERIAL_RESEND_GRACE_MS"] || undefined,
    statusEmitThrottleMs: env["LAPIN_SERIAL_STATUS_THROTTLE_MS"] || undefined,
  });
}
