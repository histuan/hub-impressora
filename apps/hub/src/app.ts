import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import fastifyRateLimit from "@fastify/rate-limit";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { ZodError } from "zod";
import { AppError } from "@lapin/shared";
import { AdapterRegistry } from "./adapters/registry.js";
import {
  applySecurityHeaders,
  assertSameOriginRequest,
  shouldCheckCsrf,
} from "./auth/security-guards.js";
import { createAuthHooks } from "./auth/session.js";
import type { HubConfig } from "./config.js";
import { AuditRepository } from "./db/audit.repo.js";
import { openDatabase } from "./db/database.js";
import { JobsRepository } from "./db/jobs.repo.js";
import { PrintersRepository } from "./db/printers.repo.js";
import { QueueRepository } from "./db/queue.repo.js";
import { SessionsRepository } from "./db/sessions.repo.js";
import { UsersRepository } from "./db/users.repo.js";
import { HubEventBus } from "./events/event-bus.js";
import { registerAuthRoutes } from "./routes/auth.routes.js";
import { registerCameraRoutes } from "./routes/cameras.routes.js";
import { registerHealthRoutes } from "./routes/health.routes.js";
import { registerJobRoutes } from "./routes/jobs.routes.js";
import { registerPrinterRoutes } from "./routes/printers.routes.js";
import { registerQueueRoutes } from "./routes/queue.routes.js";
import { registerStaticRoutes } from "./routes/static.routes.js";
import { registerWsRoutes, WsSessionRegistry } from "./routes/ws.routes.js";
import { AuthService } from "./services/auth.service.js";
import { CameraProxyService } from "./services/camera-proxy.service.js";
import { PrintService } from "./services/print.service.js";
import { PrinterService } from "./services/printer.service.js";
import { QueueService } from "./services/queue.service.js";
import { GcodeStore } from "./storage/gcode-store.js";
import { StagedUploadStore } from "./storage/staged-upload.store.js";

export interface HubAppContext {
  app: FastifyInstance;
  db: DatabaseSync;
  config: HubConfig;
  registry: AdapterRegistry;
  eventBus: HubEventBus;
  services: {
    auth: AuthService;
    printers: PrinterService;
    prints: PrintService;
    queue: QueueService;
    cameras: CameraProxyService;
  };
  stagedUploads: StagedUploadStore;
  close: () => Promise<void>;
}

export interface CreateHubAppOptions {
  logger?: boolean;
  uploadChunkIdleTimeoutMs?: number;
  avatarUploadTimeoutMs?: number;
}

export async function createHubApp(
  config: HubConfig,
  options?: CreateHubAppOptions,
): Promise<HubAppContext> {
  const db = openDatabase(config.dbPath);

  const usersRepo = new UsersRepository(db);
  const sessionsRepo = new SessionsRepository(db);
  const printersRepo = new PrintersRepository(db);
  const jobsRepo = new JobsRepository(db);
  const queueRepo = new QueueRepository(db);
  const auditRepo = new AuditRepository(db);

  const eventBus = new HubEventBus();
  const wsRegistry = new WsSessionRegistry();
  const printerLocks = new Set<string>();
  const gcodeStore = new GcodeStore(
    config.gcodeStorageDir,
    config.maxUploadBytes,
    options?.uploadChunkIdleTimeoutMs,
  );
  const stagedUploadStore = new StagedUploadStore(
    gcodeStore,
    {
      ttlMs: config.stagedUploadTtlSec * 1000,
      maxPerUser: config.stagedUploadMaxPerUser,
      maxGlobalEntries: config.stagedUploadMaxGlobalEntries,
      maxTotalBytes: config.stagedUploadMaxTotalMb * 1024 * 1024,
    },
    (sha) => jobsRepo.countBySha256(sha) > 0 || queueRepo.hasActiveSha256(sha),
  );

  let printerService!: PrinterService;
  let printService!: PrintService;

  const registry = new AdapterRegistry(
    {
      onStatusChange: (status) => {
        eventBus.emit({ type: "printer.status", status });
      },
      onJobPaused: (printerId, jobId) => {
        printService.handleAdapterJobPaused(printerId, jobId);
      },
      onJobResumed: (printerId, jobId) => {
        printService.handleAdapterJobResumed(printerId, jobId);
      },
      onJobCompleted: (printerId, jobId) => {
        printService.handleAdapterJobCompleted(printerId, jobId);
      },
      onJobFailed: (printerId, jobId, reason) => {
        printService.handleAdapterJobFailed(printerId, jobId, reason);
      },
      onJobCanceled: (printerId, jobId) => {
        printService.handleAdapterJobCanceled(printerId, jobId);
      },
      onExternalPrintDetected: (printerId, filename) => {
        printerService.handleExternalPrintDetected(printerId, filename);
      },
      stampObservedStatus: (status) => eventBus.stampObservedStatus(status),
      cloneTrustedStatus: (status) => eventBus.cloneTrustedStatus(status),
    },
    {
      resolveLiveProfile: (printerId) => printersRepo.findById(printerId),
      serialDaemon: {
        ...(config.serialDaemonIpcPath
          ? { ipcPath: config.serialDaemonIpcPath }
          : {}),
        ...(config.serialDaemonUrl
          ? { daemonUrl: config.serialDaemonUrl }
          : {}),
        ...(config.serialDaemonToken
          ? { ipcToken: config.serialDaemonToken }
          : {}),
      },
    },
  );

  const authService = new AuthService(
    db,
    usersRepo,
    sessionsRepo,
    auditRepo,
    config,
    (scope) => wsRegistry.revoke(scope),
  );
  printerService = new PrinterService(
    db,
    printersRepo,
    jobsRepo,
    auditRepo,
    registry,
    eventBus,
    printerLocks,
    usersRepo,
    config.bedConfirmTtlHours,
    config.brand,
  );
  printService = new PrintService(
    db,
    printersRepo,
    jobsRepo,
    auditRepo,
    printerService,
    registry,
    gcodeStore,
    eventBus,
    config,
    printerLocks,
    usersRepo,
    sessionsRepo,
    queueRepo,
    stagedUploadStore,
  );
  const queueService = new QueueService(
    db,
    printersRepo,
    jobsRepo,
    queueRepo,
    auditRepo,
    printerService,
    printService,
    gcodeStore,
    stagedUploadStore,
    eventBus,
    config,
    usersRepo,
    sessionsRepo,
  );
  const cameraService = new CameraProxyService(printerService, registry, config);

  await gcodeStore.cleanupStaleTempFiles();
  const bootstrappedAdmin = await authService.bootstrapInitialAdminIfNeeded();
  if (config.seedMockPrinters) {
    printerService.seedDefaultMockPrintersIfEmpty();
  }
  await printService.reconcileInterruptedJobsOnStartup();

  const app = Fastify({
    logger: options?.logger ?? false,
    bodyLimit: 1024 * 1024,
    // Defensive HTTP server timeouts compatible with 150-200 MB Pi Wi-Fi/Tailscale uploads
    // and long-running POST /print (up to 300 s Moonraker upload) / POST /resume (up to 600 s
    // Marlin reheat) responses. Keep connectionTimeout at 0 so idle response waits are never
    // destroyed mid-print; stalled request streams are bounded by headersTimeout, requestTimeout,
    // and per-chunk/multipart idle timeouts.
    keepAliveTimeout: 15_000,
    requestTimeout: 10 * 60 * 1000,
    // Trust X-Forwarded-For / X-Forwarded-Proto / X-Forwarded-Host only from local loopback
    // (Tailscale Serve/Funnel or local reverse proxy).
    trustProxy: ["127.0.0.1", "::1"],
  });
  app.server.headersTimeout = 30_000;

  if (bootstrappedAdmin) {
    app.log.info(
      { username: bootstrappedAdmin.username },
      "Initial master_admin account created. Remove LAPIN_ADMIN_PASSWORD from .env after verifying login.",
    );
  } else if (usersRepo.count() === 0) {
    app.log.warn(
      "No user accounts exist in SQLite. Set LAPIN_ADMIN_USERNAME and LAPIN_ADMIN_PASSWORD in .env and restart lapin-hub to bootstrap the initial master_admin.",
    );
  }

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, {
    global: false,
    errorResponseBuilder: () => new AppError("RATE_LIMITED", 429),
  });
  await app.register(fastifyMultipart, {
    limits: {
      files: 1,
      fields: 10,
      fieldSize: 4096,
      parts: 12,
      fileSize: config.maxUploadBytes,
    },
  });
  await app.register(fastifyWebsocket, {
    options: {
      maxPayload: 4096,
    },
  });

  // Global CSRF / Fetch-Metadata / Origin check on all mutating /api/* routes
  app.addHook("onRequest", async (request) => {
    if (shouldCheckCsrf(request)) {
      assertSameOriginRequest(request);
    }
  });

  // Global HTTP security headers and private API no-store policy
  app.addHook("onSend", async (request, reply, payload) => {
    applySecurityHeaders(request, reply);
    return payload;
  });

  app.setErrorHandler((err, request, reply) => {
    const closeIfIncompleteOrTimeout = (statusCode: number) => {
      if (statusCode === 408 || !request.raw.complete) {
        reply.header("connection", "close");
        reply.raw.once("finish", () => {
          if (!request.raw.destroyed) {
            request.raw.destroy();
          }
        });
      }
    };

    if (err instanceof AppError) {
      closeIfIncompleteOrTimeout(err.statusCode);
      return reply.code(err.statusCode).send(err.toApiBody());
    }
    if (err instanceof ZodError) {
      closeIfIncompleteOrTimeout(400);
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          details: { issues: err.issues },
        },
      });
    }
    const fastifyErr = err as { statusCode?: number; code?: string };
    if (
      fastifyErr.code === "FST_REQ_FILE_TOO_LARGE" ||
      fastifyErr.code === "FST_ERR_CTP_BODY_TOO_LARGE"
    ) {
      const pathname = request.url.split("?")[0] ?? "/";
      const code =
        pathname === "/api/auth/me/avatar"
          ? "AVATAR_TOO_LARGE"
          : fastifyErr.code === "FST_ERR_CTP_BODY_TOO_LARGE"
            ? "VALIDATION_ERROR"
            : "GCODE_UPLOAD_TOO_LARGE";
      closeIfIncompleteOrTimeout(413);
      return reply.code(413).send({
        error: { code },
      });
    }
    if (fastifyErr.statusCode === 429) {
      closeIfIncompleteOrTimeout(429);
      return reply.code(429).send({
        error: { code: "RATE_LIMITED" },
      });
    }
    if (
      typeof fastifyErr.statusCode === "number" &&
      fastifyErr.statusCode >= 400 &&
      fastifyErr.statusCode < 500
    ) {
      closeIfIncompleteOrTimeout(fastifyErr.statusCode);
      return reply.code(fastifyErr.statusCode).send({
        error: {
          code:
            fastifyErr.statusCode === 401
              ? "UNAUTHORIZED"
              : fastifyErr.statusCode === 403
                ? "FORBIDDEN"
                : "VALIDATION_ERROR",
        },
      });
    }
    app.log.error(err);
    closeIfIncompleteOrTimeout(500);
    return reply.code(500).send({
      error: { code: "INTERNAL_ERROR" },
    });
  });

  const { requireAuth, requireAdmin, requireMasterAdmin } = createAuthHooks(
    sessionsRepo,
    config,
  );

  await registerHealthRoutes(app, config);
  await registerAuthRoutes(app, {
    authService,
    config,
    requireAuth,
    requireAdmin,
    requireMasterAdmin,
    avatarUploadTimeoutMs: options?.avatarUploadTimeoutMs,
  });
  await registerPrinterRoutes(app, {
    printerService,
    printService,
    eventBus,
    requireAuth,
    requireAdmin,
    requireMasterAdmin,
  });
  await registerJobRoutes(app, {
    printService,
    eventBus,
    requireAuth,
    uploadChunkIdleTimeoutMs: options?.uploadChunkIdleTimeoutMs,
  });
  await registerQueueRoutes(app, {
    queueService,
    eventBus,
    requireAuth,
    requireAdmin,
    uploadChunkIdleTimeoutMs: options?.uploadChunkIdleTimeoutMs,
  });
  await registerCameraRoutes(app, { cameraService, requireAuth });
  await registerWsRoutes(app, {
    eventBus,
    wsRegistry,
    sessionsRepo,
    requireAuth,
  });
  await registerStaticRoutes(app, config);

  const stagedSweepTimer = setInterval(() => {
    void stagedUploadStore.sweepExpired().catch(() => undefined);
  }, 60_000);
  stagedSweepTimer.unref();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(stagedSweepTimer);
    try {
      wsRegistry.dispose();
      await app.close();
    } finally {
      try {
        await registry.disposeAll();
      } finally {
        db.close();
      }
    }
  };

  return {
    app,
    db,
    config,
    registry,
    eventBus,
    services: {
      auth: authService,
      printers: printerService,
      prints: printService,
      queue: queueService,
      cameras: cameraService,
    },
    stagedUploads: stagedUploadStore,
    close,
  };
}
