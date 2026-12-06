import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");

const DEPLOY_FILES = [
  "deploy/systemd/lapin-hub.service",
  "deploy/systemd/lapin-serial-daemon.service",
  "deploy/systemd/lapin-ustreamer@.service",
  "deploy/udev/99-lapin-printers.rules.example",
  "scripts/deploy-pi.sh",
  "docs/ops/lab-bench-checklist.md",
] as const;

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function findBashExecutable(): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\bin\\bash.exe",
          "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
          "bash",
        ]
      : ["bash", "/bin/bash", "/usr/bin/bash"];

  for (const candidate of candidates) {
    const res = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (res.status === 0) {
      return candidate;
    }
  }
  return null;
}

function runBashAsync(
  bashExe: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bashExe, args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

describe("Raspberry Pi production deploy artifacts", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("enforces LF line endings (no CRLF) across all deploy, systemd, udev, script, and checklist files", () => {
    for (const relPath of DEPLOY_FILES) {
      const raw = fs.readFileSync(path.join(REPO_ROOT, relPath));
      assert.equal(
        raw.includes(0x0d),
        false,
        `File ${relPath} must use LF line endings only (found CR byte)`,
      );
    }
  });

  it("hardens lapin-hub.service and keeps it decoupled from lapin-serial-daemon.service lifecycle", () => {
    const unit = readRepoFile("deploy/systemd/lapin-hub.service");

    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
    assert.match(unit, /^PrivateTmp=yes$/m);
    assert.match(unit, /^PrivateDevices=yes$/m);
    assert.match(unit, /^ReadWritePaths=.*\/opt\/lapin-print-hub\/data/m);
    assert.match(unit, /^EnvironmentFile=\/opt\/lapin-print-hub\/\.env$/m);
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(
      unit,
      /^ExecStart=\/usr\/bin\/node \/opt\/lapin-print-hub\/apps\/hub\/dist\/index\.js$/m,
    );

    // Must never hard-bind restart/stop lifecycle to lapin-serial-daemon
    assert.doesNotMatch(unit, /^(Requires|BindsTo|PartOf)=.*lapin-serial-daemon/m);
  });

  it("hardens lapin-serial-daemon.service as an independent dialout service with restricted runtime socket", () => {
    const unit = readRepoFile("deploy/systemd/lapin-serial-daemon.service");

    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
    assert.match(unit, /^PrivateTmp=yes$/m);
    assert.match(unit, /^SupplementaryGroups=dialout$/m);
    assert.match(unit, /^RuntimeDirectory=lapin-serial-daemon$/m);
    assert.match(unit, /^RuntimeDirectoryMode=0750$/m);
    assert.match(unit, /^RuntimeDirectoryPreserve=yes$/m);
    assert.match(
      unit,
      /^Environment=LAPIN_SERIAL_IPC_PATH=\/run\/lapin-serial-daemon\/ipc\.sock$/m,
    );
    assert.match(unit, /^UMask=0077$/m);
    assert.doesNotMatch(unit, /^ReadWritePaths=.*\/opt\/lapin-print-hub\/data/m);
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(
      unit,
      /^ExecStart=\/usr\/bin\/node \/opt\/lapin-print-hub\/apps\/serial-daemon\/dist\/index\.js$/m,
    );

    // Must never be coupled to lapin-hub.service restarts
    assert.doesNotMatch(unit, /^(Requires|BindsTo|PartOf)=.*lapin-hub/m);
  });

  it("binds lapin-ustreamer@.service strictly to 127.0.0.1 and never exposes 0.0.0.0", () => {
    const unit = readRepoFile("deploy/systemd/lapin-ustreamer@.service");

    const execLine = unit
      .split("\n")
      .find((line) => line.startsWith("ExecStart="));
    assert.ok(execLine, "ExecStart directive must exist");
    assert.match(execLine, /--host=127\.0\.0\.1\b/);
    assert.doesNotMatch(execLine, /0\.0\.0\.0/);
    assert.doesNotMatch(execLine, /\$\{?USTREAMER_HOST/);

    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
    assert.match(unit, /^PrivateTmp=yes$/m);
    assert.match(unit, /^SupplementaryGroups=video$/m);
    assert.match(unit, /^RestrictAddressFamilies=/m);
  });

  it("validates scripts/deploy-pi.sh syntax, safe .env parsing, and fail-closed IPC checks via bash", async () => {
    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const scriptContent = readRepoFile("scripts/deploy-pi.sh");

    assert.match(scriptContent, /^#!\/usr\/bin\/env bash$/m);
    assert.match(scriptContent, /^set -euo pipefail$/m);
    const nonCommentLines = scriptContent
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    assert.doesNotMatch(nonCommentLines, /^\s*(source|\.)\s+/m);
    assert.doesNotMatch(nonCommentLines, /\beval\b/);
    assert.match(scriptContent, /\/v1\/status/);
    assert.match(scriptContent, /X-Lapin-Ipc-Token/);
    assert.match(scriptContent, /hasActiveJobs !== false/);

    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available for syntax and runtime checks");

    const syntaxCheck = spawnSync(bashExe, ["-n", scriptPath], {
      encoding: "utf8",
    });
    assert.equal(
      syntaxCheck.status,
      0,
      `bash -n failed: ${syntaxCheck.stderr}`,
    );

    // Local mock server implementing the shared Phase 4 IPC contract: GET /v1/status
    let responseStatus = 200;
    let responseBody = JSON.stringify({
      ok: true,
      hasActiveJobs: false,
      activeJobCount: 0,
      printers: [],
    });
    const requiredToken = "ipc-test-secret-token-42";
    let lastReceivedToken: string | undefined;

    const server = http.createServer((req, res) => {
      if (req.url !== "/v1/status" || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      lastReceivedToken =
        typeof req.headers["x-lapin-ipc-token"] === "string"
          ? req.headers["x-lapin-ipc-token"]
          : undefined;
      if (lastReceivedToken !== requiredToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      res.writeHead(responseStatus, { "Content-Type": "application/json" });
      res.end(responseBody);
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const daemonUrl = `http://127.0.0.1:${addr.port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-deploy-test-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const emptyEnvFile = path.join(tmpDir, "empty.env");
    fs.writeFileSync(emptyEnvFile, "", "utf8");

    const runCheck = (envOverrides: Record<string, string>, envFile = emptyEnvFile) =>
      runBashAsync(
        bashExe,
        [scriptPath, "--check-daemon-only", "--env-file", envFile],
        {
          ...process.env,
          LAPIN_SERIAL_IPC_PATH: "",
          LAPIN_SERIAL_DAEMON_URL: daemonUrl,
          LAPIN_SERIAL_IPC_TOKEN: requiredToken,
          ...envOverrides,
        },
      );

    // 1. Happy path: HTTP 200, ok=true, hasActiveJobs=false, activeJobCount=0
    let res = await runCheck({});
    assert.equal(res.status, 0, `Expected pass, got stderr: ${res.stderr}`);
    assert.equal(lastReceivedToken, requiredToken);

    // 2. Active USB job: hasActiveJobs=true -> must abort (non-zero)
    responseBody = JSON.stringify({
      ok: true,
      hasActiveJobs: true,
      activeJobCount: 1,
      printers: [{ id: "ender-1", state: "printing" }],
    });
    res = await runCheck({});
    assert.notEqual(res.status, 0);

    // 3. String "false" instead of boolean false -> fail-closed
    responseBody = JSON.stringify({
      ok: true,
      hasActiveJobs: "false",
      activeJobCount: 0,
    });
    res = await runCheck({});
    assert.notEqual(res.status, 0);

    // 4. ok=false even with hasActiveJobs=false -> fail-closed
    responseBody = JSON.stringify({
      ok: false,
      hasActiveJobs: false,
      activeJobCount: 0,
    });
    res = await runCheck({});
    assert.notEqual(res.status, 0);

    // 5. Malformed JSON -> fail-closed
    responseBody = "{not-valid-json";
    res = await runCheck({});
    assert.notEqual(res.status, 0);

    // 6. Non-200 HTTP status (500) -> fail-closed
    responseStatus = 500;
    responseBody = JSON.stringify({ ok: true, hasActiveJobs: false });
    res = await runCheck({});
    assert.notEqual(res.status, 0);

    // 7. Wrong IPC token (401) -> fail-closed and token not leaked in output
    responseStatus = 200;
    responseBody = JSON.stringify({
      ok: true,
      hasActiveJobs: false,
      activeJobCount: 0,
    });
    const badToken = "LEAK-TEST-SECRET-TOKEN-9876";
    res = await runCheck({ LAPIN_SERIAL_IPC_TOKEN: badToken });
    assert.notEqual(res.status, 0);
    assert.equal(
      `${res.stdout}\n${res.stderr}`.includes(badToken),
      false,
      "IPC token must never leak into deploy script output",
    );

    // 8. Non-loopback daemon URL rejected
    res = await runCheck({ LAPIN_SERIAL_DAEMON_URL: "http://192.168.50.10:3001" });
    assert.notEqual(res.status, 0);

    // 9. Missing UNIX socket -> fail-closed
    res = await runCheck({
      LAPIN_SERIAL_DAEMON_URL: "",
      LAPIN_SERIAL_IPC_PATH: path.join(tmpDir, "missing.sock"),
    });
    assert.notEqual(res.status, 0);

    // 10. .env parser never executes shell command substitutions
    const markerFile = path.join(tmpDir, "pwned.txt");
    const hostileEnvFile = path.join(tmpDir, "hostile.env");
    fs.writeFileSync(
      hostileEnvFile,
      [
        `LAPIN_SERIAL_DAEMON_URL=${daemonUrl}`,
        `LAPIN_SERIAL_IPC_TOKEN=$(touch "${markerFile}")`,
      ].join("\n") + "\n",
      "utf8",
    );
    res = await runCheck(
      { LAPIN_SERIAL_DAEMON_URL: "", LAPIN_SERIAL_IPC_TOKEN: "" },
      hostileEnvFile,
    );
    assert.notEqual(res.status, 0);
    assert.equal(
      fs.existsSync(markerFile),
      false,
      ".env parser must never execute shell command substitution",
    );
  });
});
