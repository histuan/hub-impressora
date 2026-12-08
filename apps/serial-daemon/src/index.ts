import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WORKSPACE_VERSION } from "@lapin/shared";
import { loadSerialDaemonConfig, type SerialDaemonConfig } from "./config.js";
import { SerialDaemonManager } from "./daemon-manager.js";
import {
  startSerialIpcServer,
  type SerialIpcServerHandle,
} from "./ipc-server.js";
import {
  defaultSerialTransportFactory,
  type SerialTransportFactory,
} from "./serial-transport.js";

export const SERIAL_DAEMON_VERSION = WORKSPACE_VERSION;

export {
  assertValidMarlinDevicePath,
  isLoopbackHost,
  loadSerialDaemonConfig,
  MARLIN_DEVICE_PATH_RE,
  normalizeLoopbackBindHost,
  SerialDaemonConfigSchema,
  type SerialDaemonConfig,
} from "./config.js";
export {
  computeMarlinChecksum,
  formatMarlinFrame,
  MARLIN_MAX_CMD_SIZE,
  MARLIN_MAX_FRAME_LINE_BYTES,
  MAX_CLEAN_COMMAND_BYTES,
  MAX_M117_MESSAGE_BYTES,
  parseMarlinResponse,
  parseTemperatures,
  stripAndCleanGcodeLine,
  type MarlinParsedLine,
} from "./protocol.js";
export {
  buildSafeCancelMacro,
  buildSafePauseMacro,
  buildSafeResumeMacro,
  type MotionLimits,
  type SavedMotionState,
} from "./safety-macros.js";
export {
  BoundedLineSplitter,
  defaultSerialTransportFactory,
  RealSerialPortTransport,
  type RealSerialPortTransportOptions,
  type SerialPortLike,
  type SerialTransport,
  type SerialTransportFactory,
} from "./serial-transport.js";
export {
  openAndValidateGcodeFile,
  resolveAndValidateGcodePath,
  StreamingGcodeLineSource,
  type GcodeLineEntry,
  type ValidatedOpenGcodeFile,
} from "./gcode-line-source.js";
export {
  MarlinPrinterSession,
  type MarlinPrinterSnapshot,
  type MarlinSessionCallbacks,
  type StartSerialPrintParams,
  type TerminalJobRecord,
} from "./state-machine.js";
export {
  DaemonHttpError,
  SerialDaemonManager,
  type DaemonEvent,
  type DaemonStatusSummary,
  type EnsurePrinterParams,
} from "./daemon-manager.js";
export {
  startSerialIpcServer,
  type SerialIpcServerHandle,
  type SerialIpcServerOptions,
} from "./ipc-server.js";

export interface RunningSerialDaemon {
  config: SerialDaemonConfig;
  manager: SerialDaemonManager;
  ipc: SerialIpcServerHandle;
  handleShutdownSignal: (signal: string) => Promise<boolean>;
  forceClose: () => Promise<void>;
}

/**
 * Starts the isolated Marlin serial daemon and installs active-job shutdown protection.
 * Graceful SIGTERM/SIGINT signals are REFUSED while any USB print is active (AGENTS.md Rule 3).
 */
export async function startSerialDaemon(
  config: SerialDaemonConfig = loadSerialDaemonConfig(),
  transportFactory: SerialTransportFactory = defaultSerialTransportFactory,
  options?: {
    onExit?: (code: number) => void;
    log?: (msg: string) => void;
  },
): Promise<RunningSerialDaemon> {
  const manager = new SerialDaemonManager(config, transportFactory);
  const log = options?.log ?? ((msg: string) => console.log(msg));

  let shutdownInProgress = false;

  const forceClose = async (): Promise<void> => {
    await ipc.close();
    await manager.disposeAll();
  };

  const handleShutdownSignal = async (signal: string): Promise<boolean> => {
    const decision = manager.tryBeginGracefulShutdown();
    if (!decision.allowed) {
      log(
        `[lapin-serial-daemon] Refusing ${signal} while ${decision.activeJobCount} USB print job(s) are active.`,
      );
      return false;
    }
    if (shutdownInProgress) {
      return true;
    }
    shutdownInProgress = true;
    log(`[lapin-serial-daemon] Shutting down cleanly on ${signal}.`);
    await forceClose();
    options?.onExit?.(0);
    return true;
  };

  const ipc = await startSerialIpcServer(config, manager, {
    onGracefulShutdownApproved: () => {
      void handleShutdownSignal("IPC_SHUTDOWN");
    },
  });

  return {
    config,
    manager,
    ipc,
    handleShutdownSignal,
    forceClose,
  };
}

const isDirectEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    const entryPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? entryPath.toLowerCase() === selfPath.toLowerCase()
      : entryPath === selfPath;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isDirectEntrypoint) {
  startSerialDaemon(loadSerialDaemonConfig(), defaultSerialTransportFactory, {
    onExit: (code) => process.exit(code),
  })
    .then((daemon) => {
      const target =
        "socketPath" in daemon.ipc.address
          ? daemon.ipc.address.socketPath
          : daemon.ipc.address.url;
      console.log(
        `[lapin-serial-daemon] v${SERIAL_DAEMON_VERSION} listening on ${target}`,
      );

      for (const signal of ["SIGTERM", "SIGINT"] as const) {
        process.on(signal, () => {
          void daemon.handleShutdownSignal(signal);
        });
      }
    })
    .catch((err) => {
      console.error("[lapin-serial-daemon] Failed to start:", err);
      process.exit(1);
    });
}
