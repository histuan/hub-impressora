import type { DatabaseSync } from "node:sqlite";
import type { SessionUser } from "@lapin/shared";
import { AdapterRegistry } from "./adapters/registry.js";
import type { HubConfig } from "./config.js";
import { AuditRepository } from "./db/audit.repo.js";
import { JobsRepository } from "./db/jobs.repo.js";
import { PrintersRepository } from "./db/printers.repo.js";
import { QueueRepository } from "./db/queue.repo.js";
import { SessionsRepository } from "./db/sessions.repo.js";
import { UsersRepository } from "./db/users.repo.js";
import { HubEventBus } from "./events/event-bus.js";
import {
  AuthService,
  type SessionRevocationScope,
} from "./services/auth.service.js";
import { CameraProxyService } from "./services/camera-proxy.service.js";
import { PrintService } from "./services/print.service.js";
import { PrinterEventDelivery } from "./services/printer-event-delivery.js";
import { PrinterService } from "./services/printer.service.js";
import { QueueService } from "./services/queue.service.js";
import { GcodeStore } from "./storage/gcode-store.js";
import { StagedUploadStore } from "./storage/staged-upload.store.js";

export interface HubServicesOptions {
  /** Required: without it, a revoked session would keep its live connections open. */
  onSessionsRevoked: (scope: SessionRevocationScope) => void;
  uploadChunkIdleTimeoutMs?: number | undefined;
}

export interface HubServices {
  registry: AdapterRegistry;
  eventBus: HubEventBus;
  usersRepo: UsersRepository;
  sessionsRepo: SessionsRepository;
  stagedUploadStore: StagedUploadStore;
  authService: AuthService;
  printerService: PrinterService;
  printService: PrintService;
  queueService: QueueService;
  cameraService: CameraProxyService;
  bootstrappedAdmin: SessionUser | null;
  /**
   * Disposes the printer adapters and tries once more to save what they reported. The
   * database stays open for its owner to close.
   */
  dispose: () => Promise<void>;
}

/**
 * Wires the Hub services and runs their start-up steps, with no HTTP server. Resolves
 * only after interrupted jobs are reconciled, so callers never hold unready services.
 * A failed start disposes the printer adapters before rejecting. The caller owns `db` and
 * closes it after `dispose()` or a rejection.
 */
export async function createHubServices(
  config: HubConfig,
  db: DatabaseSync,
  options: HubServicesOptions,
): Promise<HubServices> {
  const usersRepo = new UsersRepository(db);
  const sessionsRepo = new SessionsRepository(db);
  const printersRepo = new PrintersRepository(db);
  const jobsRepo = new JobsRepository(db);
  const queueRepo = new QueueRepository(db);
  const auditRepo = new AuditRepository(db);

  const eventBus = new HubEventBus();
  const printerLocks = new Set<string>();
  const printerEvents = new PrinterEventDelivery();
  const gcodeStore = new GcodeStore(
    config.gcodeStorageDir,
    config.maxUploadBytes,
    options.uploadChunkIdleTimeoutMs,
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
        printerEvents.attempt(() => printService.handleAdapterJobPaused(printerId, jobId));
      },
      onJobResumed: (printerId, jobId) => {
        printerEvents.attempt(() => printService.handleAdapterJobResumed(printerId, jobId));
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
    options.onSessionsRevoked,
  );
  // Must be the first bus subscriber: later ones rely on an offline printer's bed
  // confirmation being revoked before they hear about it.
  printerService = new PrinterService(
    db,
    printersRepo,
    jobsRepo,
    auditRepo,
    registry,
    eventBus,
    printerLocks,
    usersRepo,
    printerEvents,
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
    printerEvents,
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

  // The printers go first, so the last try covers what they report while disconnecting.
  const dispose = async (): Promise<void> => {
    try {
      await registry.disposeAll();
    } finally {
      printerEvents.dispose();
    }
  };

  let bootstrappedAdmin: SessionUser | null;
  try {
    await gcodeStore.cleanupStaleTempFiles();
    bootstrappedAdmin = await authService.bootstrapInitialAdminIfNeeded();
    if (config.seedMockPrinters) {
      printerService.seedDefaultMockPrintersIfEmpty();
    }
    await printService.reconcileInterruptedJobsOnStartup();
  } catch (err) {
    // Recovery connects printers, and the caller never gets a handle to disconnect them.
    await dispose().catch(() => undefined);
    throw err;
  }

  return {
    registry,
    eventBus,
    usersRepo,
    sessionsRepo,
    stagedUploadStore,
    authService,
    printerService,
    printService,
    queueService,
    cameraService,
    bootstrappedAdmin,
    dispose,
  };
}
