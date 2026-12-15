import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND_ENV_KEY, resolveBrandId } from "@lapin/shared";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const HUB_ENTRY = path.join(REPO_ROOT, "apps", "hub", "dist", "index.js");
const WEB_DIR = path.join(REPO_ROOT, "apps", "web");
const VITE_BIN = path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js");
const VITE_PORT = 5173;

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate loopback port")));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForHealth(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) return;
    } catch {
      // Hub still starting up.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for isolated Hub health at ${url}`);
}

function validatePrerequisites() {
  const brand = resolveBrandId(
    process.env[BRAND_ENV_KEY],
    "environment/.env",
  );
  if (!fs.existsSync(HUB_ENTRY)) {
    throw new Error(
      `Compiled Hub entry not found at ${HUB_ENTRY}. Run "npm run build" first.`,
    );
  }
  if (!fs.existsSync(VITE_BIN)) {
    throw new Error(
      `Vite binary not found at ${VITE_BIN}. Run "npm install" first.`,
    );
  }
  const password = process.env["LAPIN_ADMIN_PASSWORD"] ?? "";
  if (password.length < 8) {
    throw new Error(
      "LAPIN_ADMIN_PASSWORD (min 8 chars) is required in .env or environment to start dev:upload.",
    );
  }
  return brand;
}

async function main() {
  const brand = validatePrerequisites();

  const hubPort = await allocateLoopbackPort();
  const tempGcodeDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "lapin-dev-upload-"),
  );
  const apiTarget = `http://127.0.0.1:${hubPort}`;

  const hubEnv = {
    ...process.env,
    [BRAND_ENV_KEY]: brand,
    NODE_ENV: "development",
    LAPIN_DB_PATH: ":memory:",
    LAPIN_SEED_MOCK_PRINTERS: "true",
    LAPIN_GCODE_DIR: tempGcodeDir,
    LAPIN_HUB_HOST: "127.0.0.1",
    LAPIN_HUB_PORT: String(hubPort),
    LAPIN_COOKIE_SECURE: "false",
    LAPIN_ADMIN_USERNAME: process.env["LAPIN_ADMIN_USERNAME"] || "admin",
  };
  delete hubEnv["LAPIN_SERIAL_IPC_PATH"];
  delete hubEnv["LAPIN_SERIAL_DAEMON_URL"];
  delete hubEnv["LAPIN_SERIAL_IPC_TOKEN"];

  const viteEnv = {
    ...process.env,
    [BRAND_ENV_KEY]: brand,
    LAPIN_DEV_FIXTURES: "1",
    LAPIN_DEV_API_TARGET: apiTarget,
  };

  let hubProc = null;
  let viteProc = null;
  let shuttingDown = false;

  const cleanup = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;

    for (const child of [viteProc, hubProc]) {
      if (child && child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Best-effort child teardown.
        }
      }
    }

    try {
      fs.rmSync(tempGcodeDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }

    process.exit(exitCode);
  };

  process.once("SIGINT", () => cleanup(0));
  process.once("SIGTERM", () => cleanup(0));

  console.log(
    `[dev:upload] Starting isolated mock Hub (:memory:, brand=${brand}) on ${apiTarget}...`,
  );
  hubProc = spawn(process.execPath, [HUB_ENTRY], {
    cwd: REPO_ROOT,
    env: hubEnv,
    stdio: "inherit",
  });

  hubProc.once("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(
        `[dev:upload] Isolated Hub exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
      );
      cleanup(code && code !== 0 ? code : 1);
    }
  });

  await waitForHealth(`${apiTarget}/api/health`);
  console.log(
    `[dev:upload] Mock Hub healthy. Starting Vite dev server with fixtures on http://127.0.0.1:${VITE_PORT}...`,
  );

  viteProc = spawn(process.execPath, [VITE_BIN, "--host", "127.0.0.1", "--port", String(VITE_PORT), "--strictPort"], {
    cwd: WEB_DIR,
    env: viteEnv,
    stdio: "inherit",
  });

  viteProc.once("exit", (code, signal) => {
    if (!shuttingDown) {
      console.error(
        `[dev:upload] Vite exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}).`,
      );
      cleanup(code && code !== 0 ? code : 1);
    }
  });
}

main().catch((err) => {
  console.error("[dev:upload] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
