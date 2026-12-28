import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { createHubApp, loadHubConfig } from "../../dist/index.js";
import {
  SerialDaemonConfigSchema,
  startSerialDaemon,
  type SerialTransport,
} from "../../../serial-daemon/dist/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");

const REQUIRED_OPS_FILES = [
  "deploy/systemd/lapin-print-hub.tmpfiles.conf",
  "deploy/systemd/lapin-hub.service",
  "deploy/systemd/lapin-serial-daemon.service",
  "deploy/systemd/lapin-ustreamer@.service",
  "deploy/udev/99-lapin-printers.rules.example",
  "scripts/deploy-pi.sh",
  "scripts/pi-preflight.sh",
  "docs/ops/lab-bench-checklist.md",
  "docs/ops/raspberry-setup.md",
  "docs/ops/deploy.md",
  "docs/HANDOFF.md",
  ".env.example",
  ".github/workflows/ci.yml",
] as const;

const LF_CHECK_DIRECTORIES = ["deploy", "scripts", "docs/ops"] as const;

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function listFilesRecursively(absDir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursively(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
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

function runBashWithBinDir(
  bashExe: string,
  binDir: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const bootstrap =
    'if command -v cygpath >/dev/null 2>&1; then b="$(cygpath -u "$1")"; else b="$1"; fi; export PATH="${b}:${PATH}"; shift; exec bash "$@"';
  return runBashAsync(bashExe, ["-c", bootstrap, "_", binDir, ...args], env);
}

function writeExecutableScript(filePath: string, content: string): void {
  const normalized = content.replace(/\r\n/g, "\n");
  fs.writeFileSync(filePath, normalized, { encoding: "utf8", mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o755);
  }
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

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "John Doe",
      GIT_AUTHOR_EMAIL: "john.doe@example.com",
      GIT_COMMITTER_NAME: "John Doe",
      GIT_COMMITTER_EMAIL: "john.doe@example.com",
    },
  });
  assert.equal(
    res.status,
    0,
    `git ${args.join(" ")} failed (${res.status}): ${res.stderr}`,
  );
  return res.stdout.trim();
}

function quoteBashSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Deterministic fake-service helper: short-circuits ONLY exact `sleep 1`
// (`wait_for_hub_health` retry backoff) while logging every call's arguments
// so tests still prove exact backoff duration ("1") and exact retry counts.
// Any other duration or argument list is delegated to the real `sleep` binary.
function installFastHealthSleep(binDir: string, sleepLogFile: string): void {
  fs.writeFileSync(sleepLogFile, "", "utf8");
  const quotedLogFile = quoteBashSingle(sleepLogFile.replace(/\\/g, "/"));
  writeExecutableScript(
    path.join(binDir, "sleep"),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "\${*:-}" >> ${quotedLogFile}
if [[ "$#" -eq 1 && "$1" == "1" ]]; then
  exit 0
fi
self_dir="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd -P)"
real_sleep=""
if candidates="$(type -aP sleep 2>/dev/null)"; then
  while IFS= read -r candidate; do
    candidate="\${candidate%$'\\r'}"
    [[ -z "$candidate" ]] && continue
    cand_dir="$(cd "$(dirname "$candidate")" && pwd -P)"
    if [[ "$cand_dir" != "$self_dir" ]]; then
      real_sleep="$candidate"
      break
    fi
  done <<< "$candidates"
fi
if [[ -z "$real_sleep" ]]; then
  echo "real sleep binary not found in PATH" >&2
  exit 127
fi
if [[ "$#" -eq 0 ]]; then
  exec "$real_sleep"
fi
exec "$real_sleep" "$@"
`,
  );
}

function readSleepArgs(sleepLogFile: string): string[] {
  const raw = fs.readFileSync(sleepLogFile, "utf8").replace(/\r\n/g, "\n");
  if (raw.length === 0) return [];
  return (raw.endsWith("\n") ? raw.slice(0, -1) : raw).split("\n");
}

function createFakeDeployBinDir(
  rootDir: string,
  opts: {
    systemctlLogFile: string;
    systemctlStateFile: string;
    hubActiveFile?: string;
    npmLogFile: string;
    fastHealthSleepLogFile?: string;
  },
): string {
  const binDir = path.join(rootDir, "fake-bin");
  fs.mkdirSync(binDir, { recursive: true });
  if (opts.fastHealthSleepLogFile) {
    installFastHealthSleep(binDir, opts.fastHealthSleepLogFile);
  }

  writeExecutableScript(
    path.join(binDir, "sudo"),
    `#!/usr/bin/env bash
exec "$@"
`,
  );

  writeExecutableScript(
    path.join(binDir, "ss"),
    `#!/usr/bin/env bash
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("node",pid=4243,fd=23))\\n' "$LAPIN_HUB_PORT"
`,
  );
  writeExecutableScript(
    path.join(binDir, "systemctl"),
    `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
shift || true
case "$cmd" in
  show)
    if [[ "$*" == *"lapin-hub.service"* ]]; then
      echo 4243
      exit 0
    fi
    if [[ "\${FAKE_SYSTEMCTL_FAIL_SHOW:-0}" == "1" ]]; then
      echo "System has not been booted with systemd" >&2
      exit 1
    fi
    cat "${opts.systemctlStateFile.replace(/\\/g, "/")}"
    ;;
  is-active)
    svc=""
    for arg in "$@"; do
      if [[ "$arg" != -* ]]; then
        svc="$arg"
      fi
    done
    if [[ "$svc" == "lapin-serial-daemon.service" ]]; then
      if grep -q '^ActiveState=active$' "${opts.systemctlStateFile.replace(/\\/g, "/")}"; then
        exit 0
      fi
      exit 3
    fi
    if [[ -n "${(opts.hubActiveFile ?? "").replace(/\\/g, "/")}" && -f "${(opts.hubActiveFile ?? "").replace(/\\/g, "/")}" ]]; then
      if grep -q '^inactive$' "${(opts.hubActiveFile ?? "").replace(/\\/g, "/")}"; then
        exit 3
      fi
    fi
    exit 0
    ;;
  start|restart|stop)
    printf '%s %s\\n' "$cmd" "$*" >> "${opts.systemctlLogFile.replace(/\\/g, "/")}"
    if [[ "$cmd" == "start" && "$*" == *"lapin-serial-daemon.service"* ]]; then
      printf 'LoadState=loaded\\nActiveState=active\\nMainPID=4242\\n' > "${opts.systemctlStateFile.replace(/\\/g, "/")}"
    fi
    ;;
  *)
    printf '%s %s\\n' "$cmd" "$*" >> "${opts.systemctlLogFile.replace(/\\/g, "/")}"
    ;;
esac
`,
  );

  writeExecutableScript(
    path.join(binDir, "npm"),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${opts.npmLogFile.replace(/\\/g, "/")}"
if [[ -n "\${FAKE_NPM_BARRIER_ENTER:-}" && -n "\${FAKE_NPM_BARRIER_RELEASE:-}" && "$*" == *"--workspace @lapin/web"* ]]; then
  printf 'entered\\n' > "\${FAKE_NPM_BARRIER_ENTER}"
  while [[ ! -f "\${FAKE_NPM_BARRIER_RELEASE}" ]]; do
    sleep 0.05
  done
fi
if [[ "\${FAKE_NPM_FAIL_BUILD:-0}" == "1" && "$*" == *"--workspace @lapin/web"* ]]; then
  echo "simulated web build failure" >&2
  exit 1
fi
if [[ "$*" == *"--workspace @lapin/web"* && "$*" == *"--outDir"* ]]; then
  out_dir=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--outDir" ]]; then
      out_dir="$arg"
      break
    fi
    prev="$arg"
  done
  if [[ -z "$out_dir" ]]; then
    echo "missing --outDir" >&2
    exit 1
  fi
  target_dir="apps/web/\${out_dir}"
  mkdir -p "$target_dir"
  version_text="unknown"
  if [[ -f "apps/web/src/version.txt" ]]; then
    version_text="$(cat apps/web/src/version.txt)"
  fi
  printf '<!doctype html><title>%s</title>\\n' "$version_text" > "\${target_dir}/index.html"
  printf '%s\\n' "\${PRINT_HUB_BRAND-__UNSET__}" > "\${target_dir}/brand.txt"
fi
exit 0
`,
  );

  return binDir;
}

describe("Raspberry Pi production deploy artifacts", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("enforces LF line endings (no CRLF) across all files in deploy/, scripts/, docs/ops/, and required ops artifacts", () => {
    const checked = new Set<string>();
    for (const relPath of REQUIRED_OPS_FILES) {
      const absPath = path.join(REPO_ROOT, relPath);
      assert.equal(
        fs.existsSync(absPath),
        true,
        `Required ops artifact missing: ${relPath}`,
      );
      checked.add(absPath);
    }
    for (const relDir of LF_CHECK_DIRECTORIES) {
      for (const absPath of listFilesRecursively(path.join(REPO_ROOT, relDir))) {
        checked.add(absPath);
      }
    }

    for (const absPath of checked) {
      const raw = fs.readFileSync(absPath);
      const rel = path.relative(REPO_ROOT, absPath).replace(/\\/g, "/");
      assert.equal(
        raw.includes(0x0d),
        false,
        `File ${rel} must use LF line endings only (found CR byte)`,
      );
    }
  });

  it("provides systemd-tmpfiles configuration for writable data and runtime IPC directories", () => {
    const tmpfiles = readRepoFile("deploy/systemd/lapin-print-hub.tmpfiles.conf");

    assert.match(
      tmpfiles,
      /^d \/opt\/lapin-print-hub\/data 0750 histuan histuan -$/m,
    );
    assert.match(
      tmpfiles,
      /^d \/opt\/lapin-print-hub\/data\/gcodes 0750 histuan histuan -$/m,
    );
    assert.match(
      tmpfiles,
      /^d \/run\/lapin-serial-daemon 0750 histuan histuan -$/m,
    );
    assert.match(tmpfiles, /systemd-tmpfiles --create/);
  });

  it("hardens lapin-hub.service, avoids ExecStartPre=+ EROFS trap, defaults to loopback/no-mock, and stays decoupled from serial-daemon", () => {
    const unit = readRepoFile("deploy/systemd/lapin-hub.service");

    assert.match(unit, /systemd-tmpfiles --create/);
    assert.match(unit, /^NoNewPrivileges=yes$/m);
    assert.match(unit, /^ProtectSystem=strict$/m);
    assert.match(unit, /^PrivateTmp=yes$/m);
    assert.match(unit, /^PrivateDevices=yes$/m);
    assert.match(
      unit,
      /^ReadWritePaths=\/opt\/lapin-print-hub\/data \/run\/lapin-serial-daemon -\/var\/log\/lapin-print-hub$/m,
    );
    assert.doesNotMatch(unit, /^ExecStartPre=\+/m);
    assert.match(unit, /^EnvironmentFile=\/opt\/lapin-print-hub\/\.env$/m);
    assert.match(
      unit,
      /^EnvironmentFile=-\/opt\/lapin-print-hub\/apps\/web\/dist\/\.print-hub-brand\.env$/m,
    );
    assert.match(unit, /^Environment=LAPIN_SEED_MOCK_PRINTERS=false$/m);
    assert.match(unit, /^Environment=LAPIN_HUB_HOST=127\.0\.0\.1$/m);
    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(
      unit,
      /^ExecStart=\/usr\/bin\/node \/opt\/lapin-print-hub\/apps\/hub\/dist\/index\.js$/m,
    );

    // Production safe defaults must appear BEFORE EnvironmentFile so .env can override explicitly,
    // and the optional staged brand env file must appear AFTER .env so deployed brand always matches web dist.
    const envFileIdx = unit.indexOf("EnvironmentFile=/opt/lapin-print-hub/.env");
    const brandEnvFileIdx = unit.indexOf(
      "EnvironmentFile=-/opt/lapin-print-hub/apps/web/dist/.print-hub-brand.env",
    );
    const seedMockIdx = unit.indexOf("Environment=LAPIN_SEED_MOCK_PRINTERS=false");
    const hubHostIdx = unit.indexOf("Environment=LAPIN_HUB_HOST=127.0.0.1");
    assert.ok(seedMockIdx >= 0 && seedMockIdx < envFileIdx);
    assert.ok(hubHostIdx >= 0 && hubHostIdx < envFileIdx);
    assert.ok(brandEnvFileIdx > envFileIdx);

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
    assert.match(unit, /^RefuseManualStop=yes$/m);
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

  it("enforces eth0 loopback isolation in .env.example, ops checklists, and ShellCheck in Linux CI", () => {
    const envExample = readRepoFile(".env.example");
    assert.match(envExample, /^LAPIN_HUB_HOST=127\.0\.0\.1$/m);
    assert.doesNotMatch(envExample, /^LAPIN_HUB_HOST=0\.0\.0\.0$/m);
    assert.doesNotMatch(envExample, /^LAPIN_SEED_MOCK_PRINTERS=true$/m);

    const checklist = readRepoFile("docs/ops/lab-bench-checklist.md");
    assert.match(checklist, /lapin-print-hub\.tmpfiles\.conf/);
    assert.match(checklist, /systemd-tmpfiles --create/);
    assert.match(checklist, /LAPIN_HUB_HOST=127\.0\.0\.1/);
    assert.match(checklist, /tailscale serve --bg 3000/);
    assert.match(checklist, /scripts\/pi-preflight\.sh/);

    const piSetup = readRepoFile("docs/ops/raspberry-setup.md");
    assert.match(piSetup, /LAPIN_HUB_HOST=127\.0\.0\.1/);
    assert.match(piSetup, /tailscale serve --bg 3000/);
    assert.match(piSetup, /scripts\/pi-preflight\.sh/);

    const ci = readRepoFile(".github/workflows/ci.yml");
    assert.match(
      ci,
      /shellcheck scripts\/deploy-pi\.sh scripts\/pi-preflight\.sh/,
    );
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
    assert.match(scriptContent, /\/v1\/shutdown/);
    assert.match(scriptContent, /packages\/shared/);
    assert.match(scriptContent, /X-Lapin-Ipc-Token/);
    assert.match(scriptContent, /hasActiveJobs !== false/);
    assert.match(scriptContent, /\.deploy-last-good/);
    assert.match(scriptContent, /--rollback/);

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

  it("handles stopped lapin-serial-daemon.service (C2-5) safely and stays fail-closed on ambiguous states", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-deploy-stopped-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const systemctlLogFile = path.join(tmpDir, "systemctl.log");
    const systemctlStateFile = path.join(tmpDir, "systemctl.state");
    const npmLogFile = path.join(tmpDir, "npm.log");
    const emptyEnvFile = path.join(tmpDir, "empty.env");
    fs.writeFileSync(emptyEnvFile, "", "utf8");
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");

    const fakeBinDir = createFakeDeployBinDir(tmpDir, {
      systemctlLogFile,
      systemctlStateFile,
      npmLogFile,
    });

    const missingSock = path.join(tmpDir, "missing.sock");

    const runStoppedCheck = (stateText: string, failShow = false) => {
      fs.writeFileSync(systemctlStateFile, stateText, "utf8");
      return runBashWithBinDir(
        bashExe,
        fakeBinDir,
        [scriptPath, "--check-daemon-only", "--env-file", emptyEnvFile],
        {
          ...process.env,
          LAPIN_SERIAL_IPC_PATH: missingSock,
          LAPIN_SERIAL_DAEMON_URL: "",
          LAPIN_SERIAL_IPC_TOKEN: "",
          FAKE_SYSTEMCTL_FAIL_SHOW: failShow ? "1" : "0",
        },
      );
    };

    // 1. loaded + inactive + MainPID=0 -> safe without live ipc.sock
    let res = await runStoppedCheck("LoadState=loaded\nActiveState=inactive\nMainPID=0\n");
    assert.equal(res.status, 0, `Expected inactive/MainPID=0 pass: ${res.stderr}`);

    // 2. loaded + failed + MainPID=0 -> safe without live ipc.sock
    res = await runStoppedCheck("LoadState=loaded\nActiveState=failed\nMainPID=0\n");
    assert.equal(res.status, 0, `Expected failed/MainPID=0 pass: ${res.stderr}`);

    // 2b. not-found + inactive + MainPID=0 (uninstalled unit on Linux/CI) -> MUST stay fail-closed!
    res = await runStoppedCheck("LoadState=not-found\nActiveState=inactive\nMainPID=0\n");
    assert.notEqual(res.status, 0);

    // 3. loaded + inactive + non-zero MainPID -> fail-closed
    res = await runStoppedCheck("LoadState=loaded\nActiveState=inactive\nMainPID=4210\n");
    assert.notEqual(res.status, 0);

    // 4. loaded + active + MainPID=0 -> fail-closed
    res = await runStoppedCheck("LoadState=loaded\nActiveState=active\nMainPID=0\n");
    assert.notEqual(res.status, 0);

    // 5. loaded + deactivating + MainPID=0 -> fail-closed
    res = await runStoppedCheck("LoadState=loaded\nActiveState=deactivating\nMainPID=0\n");
    assert.notEqual(res.status, 0);

    // 6. systemctl show failure -> fail-closed
    res = await runStoppedCheck("LoadState=loaded\nActiveState=inactive\nMainPID=0\n", true);
    assert.notEqual(res.status, 0);

    // 7. Full deploy when serial-daemon is stopped: leaves it stopped unless --restart-serial-daemon is passed
    const workDir = path.join(tmpDir, "repo");
    const healthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        const brandEnvPath = path.join(workDir, "apps", "web", "dist", ".print-hub-brand.env");
        const brandMatch = fs.existsSync(brandEnvPath)
          ? fs.readFileSync(brandEnvPath, "utf8").match(/^PRINT_HUB_BRAND=(.+)$/m)
          : null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", brand: brandMatch?.[1]?.trim() ?? "seal" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      healthServer.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
    );
    const healthAddr = healthServer.address();
    assert.ok(healthAddr && typeof healthAddr !== "string");

    const originDir = path.join(tmpDir, "origin.git");
    fs.mkdirSync(originDir, { recursive: true });
    runGit(originDir, ["init", "--bare", "-b", "main"]);
    runGit(tmpDir, ["clone", originDir, workDir]);
    fs.mkdirSync(path.join(workDir, "apps", "web", "src"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "apps", "serial-daemon", "src"), {
      recursive: true,
    });
    fs.writeFileSync(path.join(workDir, "apps", "web", "src", "version.txt"), "v1\n");
    fs.writeFileSync(
      path.join(workDir, "apps", "serial-daemon", "src", "marker.txt"),
      "v1\n",
    );
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "v1"]);
    runGit(workDir, ["push", "-u", "origin", "main"]);

    // Advance origin with a serial-daemon change
    const pusherDir = path.join(tmpDir, "pusher");
    runGit(tmpDir, ["clone", originDir, pusherDir]);
    fs.writeFileSync(
      path.join(pusherDir, "apps", "web", "src", "version.txt"),
      "v2\n",
    );
    fs.writeFileSync(
      path.join(pusherDir, "apps", "serial-daemon", "src", "marker.txt"),
      "v2\n",
    );
    runGit(pusherDir, ["add", "."]);
    runGit(pusherDir, ["commit", "-m", "v2"]);
    runGit(pusherDir, ["push", "origin", "main"]);

    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=inactive\nMainPID=0\n",
      "utf8",
    );
    fs.writeFileSync(systemctlLogFile, "", "utf8");

    res = await runBashWithBinDir(
      bashExe,
      fakeBinDir,
      [
        scriptPath,
        "--skip-npm-ci",
        "--repo-dir",
        workDir,
        "--env-file",
        emptyEnvFile,
      ],
      {
        ...process.env,
        LAPIN_SERIAL_IPC_PATH: missingSock,
        LAPIN_SERIAL_DAEMON_URL: "",
        LAPIN_HUB_PORT: String(healthAddr.port),
      },
    );
    assert.equal(res.status, 0, `Deploy with stopped daemon failed: ${res.stderr}`);
    let sysLog = fs.readFileSync(systemctlLogFile, "utf8");
    assert.match(sysLog, /restart lapin-hub\.service/);
    assert.doesNotMatch(
      sysLog,
      /start lapin-serial-daemon\.service/,
      "Stopped daemon must remain stopped unless --restart-serial-daemon is requested",
    );

    // Now explicitly request --restart-serial-daemon while stopped -> starts it without /v1/shutdown
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    res = await runBashWithBinDir(
      bashExe,
      fakeBinDir,
      [
        scriptPath,
        "--skip-git",
        "--skip-npm-ci",
        "--restart-serial-daemon",
        "--repo-dir",
        workDir,
        "--env-file",
        emptyEnvFile,
      ],
      {
        ...process.env,
        LAPIN_SERIAL_IPC_PATH: missingSock,
        LAPIN_SERIAL_DAEMON_URL: "",
        LAPIN_HUB_PORT: String(healthAddr.port),
      },
    );
    assert.equal(
      res.status,
      0,
      `Deploy with --restart-serial-daemon on stopped daemon failed: ${res.stderr}`,
    );
    sysLog = fs.readFileSync(systemctlLogFile, "utf8");
    assert.match(sysLog, /start lapin-serial-daemon\.service/);
    assert.match(sysLog, /restart lapin-hub\.service/);
  });

  it("keeps apps/web/dist untouched on /v1/shutdown 409 skew, backs up SQLite migrations, and rolls back via .deploy-last-good without interrupting active USB prints", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-deploy-rollback-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const systemctlLogFile = path.join(tmpDir, "systemctl.log");
    const systemctlStateFile = path.join(tmpDir, "systemctl.state");
    const npmLogFile = path.join(tmpDir, "npm.log");
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");
    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=active\nMainPID=4242\n",
      "utf8",
    );

    const fakeBinDir = createFakeDeployBinDir(tmpDir, {
      systemctlLogFile,
      systemctlStateFile,
      npmLogFile,
    });

    // Mock serial daemon IPC + Hub health server
    let daemonHasActiveJobs = false;
    let shutdownStatus = 409;
    let shutdownCalls = 0;
    const ipcToken = "deploy-rollback-ipc-token-123456";

    const daemonServer = http.createServer((req, res) => {
      if (req.headers["x-lapin-ipc-token"] !== ipcToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "UNAUTHORIZED" }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            hasActiveJobs: daemonHasActiveJobs,
            activeJobCount: daemonHasActiveJobs ? 1 : 0,
            printers: [],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/shutdown") {
        shutdownCalls += 1;
        if (shutdownStatus === 200) {
          fs.writeFileSync(
            systemctlStateFile,
            "LoadState=loaded\nActiveState=inactive\nMainPID=0\n",
            "utf8",
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, shuttingDown: true }));
          return;
        }
        res.writeHead(shutdownStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "ACTIVE_JOBS_IN_PROGRESS" }));
        return;
      }
      res.writeHead(404).end();
    });

    const workDirForHealth = path.join(tmpDir, "repo");
    const healthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        const brandEnvPath = path.join(
          workDirForHealth,
          "apps",
          "web",
          "dist",
          ".print-hub-brand.env",
        );
        const brandMatch = fs.existsSync(brandEnvPath)
          ? fs.readFileSync(brandEnvPath, "utf8").match(/^PRINT_HUB_BRAND=(.+)$/m)
          : null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", brand: brandMatch?.[1]?.trim() ?? "seal" }));
        return;
      }
      res.writeHead(404).end();
    });

    await Promise.all([
      new Promise<void>((resolve) =>
        daemonServer.listen(0, "127.0.0.1", () => resolve()),
      ),
      new Promise<void>((resolve) =>
        healthServer.listen(0, "127.0.0.1", () => resolve()),
      ),
    ]);
    cleanups.push(
      () => new Promise<void>((resolve) => daemonServer.close(() => resolve())),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
    );
    const daemonAddr = daemonServer.address();
    const healthAddr = healthServer.address();
    assert.ok(daemonAddr && typeof daemonAddr !== "string");
    assert.ok(healthAddr && typeof healthAddr !== "string");
    const daemonUrl = `http://127.0.0.1:${daemonAddr.port}`;

    // Build local git repo + bare origin
    const originDir = path.join(tmpDir, "origin.git");
    const workDir = path.join(tmpDir, "repo");
    fs.mkdirSync(originDir, { recursive: true });
    runGit(originDir, ["init", "--bare", "-b", "main"]);
    runGit(tmpDir, ["clone", originDir, workDir]);

    fs.mkdirSync(path.join(workDir, "apps", "web", "src"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "apps", "web", "dist"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "apps", "serial-daemon", "src"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(workDir, "apps", "hub", "src", "db", "migrations"), {
      recursive: true,
    });
    fs.writeFileSync(path.join(workDir, ".gitignore"), "dist/\ndata/\n.env\n");
    fs.writeFileSync(path.join(workDir, "apps", "web", "src", "version.txt"), "v1-spa\n");
    fs.writeFileSync(
      path.join(workDir, "apps", "serial-daemon", "src", "marker.txt"),
      "v1\n",
    );
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "v1"]);
    runGit(workDir, ["push", "-u", "origin", "main"]);
    const commitV1 = runGit(workDir, ["rev-parse", "HEAD"]);

    // Existing built SPA dist at v1 + existing SQLite database
    const webDistIndex = path.join(workDir, "apps", "web", "dist", "index.html");
    fs.writeFileSync(webDistIndex, "<!doctype html><title>v1-spa</title>\n", "utf8");
    const dataDir = path.join(workDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "lapin-hub.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO sample VALUES (1, 'ok');");
    db.close();

    // Push commit v2 touching web, serial-daemon, and SQLite migrations
    const pusherDir = path.join(tmpDir, "pusher");
    runGit(tmpDir, ["clone", originDir, pusherDir]);
    fs.mkdirSync(
      path.join(pusherDir, "apps", "hub", "src", "db", "migrations"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(pusherDir, "apps", "web", "src", "version.txt"),
      "v2-spa\n",
    );
    fs.writeFileSync(
      path.join(pusherDir, "apps", "serial-daemon", "src", "marker.txt"),
      "v2\n",
    );
    fs.writeFileSync(
      path.join(
        pusherDir,
        "apps",
        "hub",
        "src",
        "db",
        "migrations",
        "005_test.sql",
      ),
      "SELECT 1;\n",
    );
    runGit(pusherDir, ["add", "."]);
    runGit(pusherDir, ["commit", "-m", "v2"]);
    runGit(pusherDir, ["push", "origin", "main"]);
    const commitV2 = runGit(pusherDir, ["rev-parse", "HEAD"]);

    const envFile = path.join(workDir, ".env");
    fs.writeFileSync(
      envFile,
      [
        `LAPIN_HUB_PORT=${healthAddr.port}`,
        `LAPIN_DB_PATH=./data/lapin-hub.db`,
        `LAPIN_SERIAL_DAEMON_URL=${daemonUrl}`,
        `LAPIN_SERIAL_IPC_TOKEN=${ipcToken}`,
      ].join("\n") + "\n",
      "utf8",
    );

    const runDeploy = (extraArgs: string[]) =>
      runBashWithBinDir(
        bashExe,
        fakeBinDir,
        [
          scriptPath,
          "--skip-npm-ci",
          "--repo-dir",
          workDir,
          "--env-file",
          envFile,
          ...extraArgs,
        ],
        {
          ...process.env,
          LAPIN_HUB_PORT: String(healthAddr.port),
          LAPIN_SERIAL_IPC_PATH: "",
          LAPIN_SERIAL_DAEMON_URL: "",
          LAPIN_SERIAL_IPC_TOKEN: "",
        },
      );

    // Establish v1 with a verified restart before testing the v2 rollback path.
    const bootstrap = await runDeploy(["--skip-git"]);
    assert.equal(bootstrap.status, 0, bootstrap.stderr);
    assert.equal(fs.readFileSync(path.join(workDir, ".deploy-current-good"), "utf8").trim(), commitV1);
    fs.writeFileSync(systemctlLogFile, "", "utf8");

    // 1. Mid-deploy 409 on POST /v1/shutdown -> MUST abort WITHOUT modifying apps/web/dist or restarting hub
    daemonHasActiveJobs = false;
    shutdownStatus = 409;
    let res = await runDeploy([]);
    assert.notEqual(
      res.status,
      0,
      "Deploy must abort when /v1/shutdown returns 409",
    );
    assert.equal(
      fs.readFileSync(webDistIndex, "utf8"),
      "<!doctype html><title>v1-spa</title>\n",
      "apps/web/dist must remain on v1-spa (zero skew) when /v1/shutdown fails",
    );
    assert.equal(
      fs
        .readdirSync(path.join(workDir, "apps", "web"))
        .filter((name) => name.startsWith(".dist-staging.")).length,
      0,
      "Staged web temp directory must be cleaned up on failure",
    );
    assert.equal(
      fs.readFileSync(systemctlLogFile, "utf8").trim(),
      "",
      "Neither hub nor serial-daemon may restart when /v1/shutdown returns 409",
    );
    // .deploy-last-good recorded v1 before pull, and SQLite backup was created for new migration
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-last-good"), "utf8").trim(),
      commitV1,
    );
    const migrationBackups = fs
      .readdirSync(dataDir)
      .filter((name) => name.startsWith("lapin-hub.db.bak-"));
    assert.equal(
      migrationBackups.length,
      1,
      "Expected consistent SQLite backup before migration",
    );
    const bakDb = new DatabaseSync(path.join(dataDir, migrationBackups[0]!), {
      readOnly: true,
    });
    const row = bakDb.prepare("SELECT label FROM sample WHERE id = 1").get() as
      | { label: string }
      | undefined;
    bakDb.close();
    assert.equal(row?.label, "ok");

    // 2. Retry deploy once daemon approves graceful shutdown (200) -> promotes v2 atomically
    shutdownStatus = 200;
    res = await runDeploy(["--restart-serial-daemon"]);
    assert.equal(res.status, 0, `Deploy retry failed: ${res.stderr}`);
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV2);
    assert.equal(
      fs.readFileSync(webDistIndex, "utf8"),
      "<!doctype html><title>v2-spa</title>\n",
    );
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-last-good"), "utf8").trim(),
      commitV1,
      "No-op re-deploy must preserve previous last-good commit v1",
    );
    let sysLog = fs.readFileSync(systemctlLogFile, "utf8");
    assert.match(sysLog, /start lapin-serial-daemon\.service/);
    assert.match(sysLog, /restart lapin-hub\.service/);

    // 3. Active USB print in progress: --rollback --restart-serial-daemon MUST fail-closed
    daemonHasActiveJobs = true;
    shutdownStatus = 409;
    shutdownCalls = 0;
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=active\nMainPID=4242\n",
      "utf8",
    );

    res = await runDeploy(["--rollback", "--restart-serial-daemon"]);
    assert.notEqual(
      res.status,
      0,
      "--rollback --restart-serial-daemon must abort when USB print is active",
    );
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV2);
    assert.equal(shutdownCalls, 0);

    // 4. Default --rollback while USB print is active: rolls back hub + web to v1 WITHOUT touching serial-daemon
    res = await runDeploy(["--rollback"]);
    assert.equal(res.status, 0, `Safe rollback failed: ${res.stderr}`);
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV1);
    assert.equal(
      fs.readFileSync(webDistIndex, "utf8"),
      "<!doctype html><title>v1-spa</title>\n",
    );
    assert.equal(
      shutdownCalls,
      0,
      "Default --rollback must never call /v1/shutdown while USB print is active",
    );
    sysLog = fs.readFileSync(systemctlLogFile, "utf8");
    assert.match(sysLog, /restart lapin-hub\.service/);
    assert.doesNotMatch(
      sysLog,
      /lapin-serial-daemon\.service/,
      "Default --rollback must never start/stop/restart lapin-serial-daemon.service",
    );
  });

  it("validates scripts/pi-preflight.sh syntax, permissions, writable data/, groups, IPC, /api/health, and ss -tlnp eth0 exposure", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "pi-preflight.sh");
    const scriptContent = readRepoFile("scripts/pi-preflight.sh");
    assert.match(scriptContent, /^#!\/usr\/bin\/env bash$/m);
    assert.match(scriptContent, /^set -euo pipefail$/m);
    const nonCommentLines = scriptContent
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    assert.doesNotMatch(nonCommentLines, /^\s*(source|\.)\s+/m);
    assert.doesNotMatch(nonCommentLines, /\beval\b/);

    const syntaxCheck = spawnSync(bashExe, ["-n", scriptPath], {
      encoding: "utf8",
    });
    assert.equal(
      syntaxCheck.status,
      0,
      `bash -n pi-preflight.sh failed: ${syntaxCheck.stderr}`,
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-preflight-test-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const repoDir = path.join(tmpDir, "repo");
    const dataDir = path.join(repoDir, "data");
    const gcodeDir = path.join(dataDir, "gcodes");
    fs.mkdirSync(gcodeDir, { recursive: true });

    const ipcToken = "preflight-ipc-secret-token-7890";
    let hubHealthStatus = 200;

    const daemonServer = http.createServer((req, res) => {
      if (
        req.url === "/v1/status" &&
        req.headers["x-lapin-ipc-token"] === ipcToken
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            hasActiveJobs: false,
            activeJobCount: 0,
            printers: [],
          }),
        );
        return;
      }
      res.writeHead(401).end();
    });

    const healthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(hubHealthStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: hubHealthStatus === 200 ? "ok" : "err" }));
        return;
      }
      res.writeHead(404).end();
    });

    await Promise.all([
      new Promise<void>((resolve) =>
        daemonServer.listen(0, "127.0.0.1", () => resolve()),
      ),
      new Promise<void>((resolve) =>
        healthServer.listen(0, "127.0.0.1", () => resolve()),
      ),
    ]);
    cleanups.push(
      () => new Promise<void>((resolve) => daemonServer.close(() => resolve())),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
    );
    const daemonAddr = daemonServer.address();
    const healthAddr = healthServer.address();
    assert.ok(daemonAddr && typeof daemonAddr !== "string");
    assert.ok(healthAddr && typeof healthAddr !== "string");

    const envFile = path.join(repoDir, ".env");
    fs.writeFileSync(
      envFile,
      [
        "LAPIN_HUB_HOST=127.0.0.1",
        `LAPIN_HUB_PORT=${healthAddr.port}`,
        "LAPIN_DB_PATH=./data/lapin-hub.db",
        "LAPIN_GCODE_DIR=./data/gcodes",
        "LAPIN_COOKIE_SECURE=true",
        `LAPIN_SERIAL_DAEMON_URL=http://127.0.0.1:${daemonAddr.port}`,
        `LAPIN_SERIAL_IPC_TOKEN=${ipcToken}`,
      ].join("\n") + "\n",
      "utf8",
    );

    const ssOutputFile = path.join(tmpDir, "ss.out");
    const fakeBinDir = path.join(tmpDir, "fake-bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });

    writeExecutableScript(
      path.join(fakeBinDir, "stat"),
      `#!/usr/bin/env bash
printf '%s\\n' "\${FAKE_STAT_PERMS:-600}"
`,
    );
    writeExecutableScript(
      path.join(fakeBinDir, "id"),
      `#!/usr/bin/env bash
case "\${1:-}" in
  -u) echo "1000" ;;
  -un) echo "histuan" ;;
  -nG) echo "\${FAKE_ID_GROUPS:-histuan dialout video}" ;;
  *) echo "uid=1000(histuan)" ;;
esac
`,
    );
    writeExecutableScript(
      path.join(fakeBinDir, "systemctl"),
      `#!/usr/bin/env bash
svc=""
for arg in "$@"; do
  if [[ "$arg" != -* ]]; then
    svc="$arg"
  fi
done
if [[ "$svc" == "lapin-hub.service" && "\${FAKE_HUB_ACTIVE:-1}" != "1" ]]; then
  exit 3
fi
if [[ "$svc" == "lapin-serial-daemon.service" && "\${FAKE_SERIAL_ACTIVE:-1}" != "1" ]]; then
  exit 3
fi
exit 0
`,
    );
    writeExecutableScript(
      path.join(fakeBinDir, "ss"),
      `#!/usr/bin/env bash
cat "${ssOutputFile.replace(/\\/g, "/")}"
`,
    );

    const loopbackSs = [
      "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      `LISTEN 0      511    127.0.0.1:${healthAddr.port} 0.0.0.0:* users:(("node",pid=100,fd=20))`,
      `LISTEN 0      5      127.0.0.1:8081 0.0.0.0:* users:(("ustreamer",pid=101,fd=4))`,
    ].join("\n") + "\n";

    const runPreflight = (
      ssContent: string,
      overrides: Record<string, string> = {},
      extraArgs: string[] = [],
    ) => {
      fs.writeFileSync(ssOutputFile, ssContent, "utf8");
      return runBashWithBinDir(
        bashExe,
        fakeBinDir,
        [scriptPath, "--repo-dir", repoDir, "--env-file", envFile, ...extraArgs],
        {
          ...process.env,
          LAPIN_HUB_HOST: "",
          LAPIN_HUB_PORT: "",
          LAPIN_SERIAL_IPC_PATH: "",
          LAPIN_SERIAL_DAEMON_URL: "",
          LAPIN_SERIAL_IPC_TOKEN: "",
          FAKE_STAT_PERMS: "600",
          FAKE_ID_GROUPS: "histuan dialout video",
          FAKE_HUB_ACTIVE: "1",
          FAKE_SERIAL_ACTIVE: "1",
          ...overrides,
        },
      );
    };

    // 1. Happy path -> exit 0
    let res = await runPreflight(loopbackSs);
    assert.equal(res.status, 0, `Preflight happy path failed:\n${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /0 failed/);

    // 2. Permissive .env (644) -> exit 1
    res = await runPreflight(loopbackSs, { FAKE_STAT_PERMS: "644" });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /expected 600/);

    // 3. Hub exposed on 0.0.0.0 (eth0 leak) -> exit 1
    const exposedHubSs = [
      "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      `LISTEN 0      511    0.0.0.0:${healthAddr.port} 0.0.0.0:* users:(("node",pid=100,fd=20))`,
    ].join("\n") + "\n";
    res = await runPreflight(exposedHubSs);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /exposed on non-loopback/);

    // 4. --allow-exposed-port downgrades Hub port to WARN, but uStreamer exposed on 0.0.0.0:8081 STILL fails
    res = await runPreflight(exposedHubSs, {}, ["--allow-exposed-port"]);
    assert.equal(res.status, 0, `Expected --allow-exposed-port pass: ${res.stderr}`);
    assert.match(res.stdout, /WARN:/);

    const exposedUstreamerSs = [
      "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      `LISTEN 0      511    127.0.0.1:${healthAddr.port} 0.0.0.0:* users:(("node",pid=100,fd=20))`,
      `LISTEN 0      5      0.0.0.0:8081 0.0.0.0:* users:(("ustreamer",pid=101,fd=4))`,
    ].join("\n") + "\n";
    res = await runPreflight(exposedUstreamerSs, {}, ["--allow-exposed-port"]);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Internal webcam\/IPC service exposed/);

    // 5. Missing dialout or video group -> exit 1
    res = await runPreflight(loopbackSs, { FAKE_ID_GROUPS: "histuan video" });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /missing dialout group/);

    res = await runPreflight(loopbackSs, { FAKE_ID_GROUPS: "histuan dialout" });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /missing video group/);

    // 6. Inactive systemd service or unhealthy /api/health -> exit 1
    res = await runPreflight(loopbackSs, { FAKE_HUB_ACTIVE: "0" });
    assert.notEqual(res.status, 0);

    hubHealthStatus = 500;
    res = await runPreflight(loopbackSs);
    assert.notEqual(res.status, 0);
    hubHealthStatus = 200;

    // 7. Missing data/gcodes directory -> exit 1
    fs.rmSync(gcodeDir, { recursive: true, force: true });
    res = await runPreflight(loopbackSs);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /G-code storage directory missing/);

    // 8. Safe .env parser never executes command substitution
    const pwnMarker = path.join(tmpDir, "preflight-pwned.txt");
    const hostileEnv = path.join(tmpDir, "hostile.env");
    fs.writeFileSync(
      hostileEnv,
      `LAPIN_HUB_PORT=$(touch "${pwnMarker}")\n`,
      "utf8",
    );
    await runBashWithBinDir(
      bashExe,
      fakeBinDir,
      [scriptPath, "--repo-dir", repoDir, "--env-file", hostileEnv],
      {
        ...process.env,
        FAKE_STAT_PERMS: "600",
      },
    );
    assert.equal(fs.existsSync(pwnMarker), false);
  });

  it("verifies scripts/deploy-pi.sh --check-daemon-only against a real lapin-serial-daemon across idle, active USB print, wrong token, and post-completion", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available for real daemon deploy check");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-deploy-real-daemon-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const gcodeDir = path.join(tmpDir, "gcodes");
    fs.mkdirSync(gcodeDir, { recursive: true });
    const gcodeContent = "G28\nG90\nG1 X20 Y20 Z0.2 F1500\nG1 X40 Y40 E1.0 F1200\nM84\n";
    const gcodePath = path.join(gcodeDir, "deploy-check.gcode");
    fs.writeFileSync(gcodePath, gcodeContent, "utf8");
    const gcodeSha = crypto.createHash("sha256").update(gcodeContent, "utf8").digest("hex");

    const emptyEnvFile = path.join(tmpDir, "empty.env");
    fs.writeFileSync(emptyEnvFile, "", "utf8");

    let heldAck: (() => void) | null = null;
    class HoldableFakeTransport implements SerialTransport {
      private openFlag = false;
      private readonly lineListeners = new Set<(line: string) => void>();
      private readonly errorListeners = new Set<(err: Error) => void>();
      private readonly closeListeners = new Set<() => void>();
      constructor(
        public readonly devicePath: string,
        public readonly baudRate: number,
      ) {}
      isOpen(): boolean {
        return this.openFlag;
      }
      async open(): Promise<void> {
        this.openFlag = true;
        queueMicrotask(() => {
          if (this.openFlag) {
            for (const l of this.lineListeners) l("start");
          }
        });
      }
      async write(data: string): Promise<void> {
        if (!this.openFlag) throw new Error("EIO");
        if (data.includes("G1 X40 Y40")) {
          heldAck = () => {
            if (this.openFlag) {
              for (const l of this.lineListeners) l("ok");
            }
          };
          return;
        }
        queueMicrotask(() => {
          if (this.openFlag) {
            for (const l of this.lineListeners) l("ok");
          }
        });
      }
      async close(): Promise<void> {
        this.openFlag = false;
        for (const l of this.closeListeners) l();
      }
      onLine(l: (line: string) => void): () => void {
        this.lineListeners.add(l);
        return () => this.lineListeners.delete(l);
      }
      onError(l: (err: Error) => void): () => void {
        this.errorListeners.add(l);
        return () => this.errorListeners.delete(l);
      }
      onClose(l: () => void): () => void {
        this.closeListeners.add(l);
        return () => this.closeListeners.delete(l);
      }
    }

    const token = "real-deploy-daemon-ipc-token-0123456";
    const daemon = await startSerialDaemon(
      SerialDaemonConfigSchema.parse({
        ipcHost: "127.0.0.1",
        ipcPort: 0,
        ipcToken: token,
        gcodeBaseDir: gcodeDir,
        dtrSettleMs: 20,
        commandTimeoutMs: 3000,
        cancelMacroTimeoutMs: 1500,
        statusEmitThrottleMs: 0,
      }),
      (dev, baud) => new HoldableFakeTransport(dev, baud),
      { log: () => {} },
    );
    cleanups.push(() => daemon.forceClose());
    assert.ok("url" in daemon.ipc.address);
    const daemonUrl = daemon.ipc.address.url;

    const runDeployCheck = (ipcToken = token) =>
      runBashAsync(
        bashExe,
        [scriptPath, "--check-daemon-only", "--env-file", emptyEnvFile],
        {
          ...process.env,
          LAPIN_SERIAL_IPC_PATH: "",
          LAPIN_SERIAL_DAEMON_URL: daemonUrl,
          LAPIN_SERIAL_IPC_TOKEN: ipcToken,
        },
      );

    // 1. Real daemon idle -> exit 0
    let res = await runDeployCheck();
    assert.equal(res.status, 0, `Expected idle real daemon pass, got: ${res.stderr}`);

    // 2. Wrong token against real daemon -> fail-closed (non-zero)
    const wrong = await runDeployCheck("wrong-secret-token-999999999999");
    assert.notEqual(wrong.status, 0);
    assert.equal(
      `${wrong.stdout}\n${wrong.stderr}`.includes("wrong-secret-token-999999999999"),
      false,
    );

    // 3. Start real USB print on real daemon -> deploy-pi.sh MUST fail-closed (non-zero)!
    await daemon.manager.ensurePrinter({
      printerId: "ender-deploy-e2e",
      devicePath: "/dev/lapin-ender-deploy",
      baudRate: 115200,
      limits: { bedX: 220, bedY: 220, bedZ: 250 },
    });
    await daemon.manager.startPrint("ender-deploy-e2e", {
      jobId: "job-deploy-active",
      filename: "deploy-check.gcode",
      filePath: gcodePath,
      sha256: gcodeSha,
    });

    const waitStart = Date.now();
    while (!heldAck && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(heldAck, "Expected real daemon print to pause at held move");

    res = await runDeployCheck();
    assert.notEqual(
      res.status,
      0,
      "deploy-pi.sh MUST abort serial-daemon restart while real USB print is active",
    );

    // 4. Finish real USB print -> deploy-pi.sh passes again (exit 0)
    const release = heldAck as () => void;
    heldAck = null;
    release();

    const waitDone = Date.now();
    while (daemon.manager.hasActiveJobs() && Date.now() - waitDone < 3000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(daemon.manager.hasActiveJobs(), false);

    res = await runDeployCheck();
    assert.equal(res.status, 0, `Expected pass after print finished, got: ${res.stderr}`);
  });

  it("I09: enforces exclusive deploy lock (flock guard + concurrent deploy exclusion) without nesting apps/web/dist", async () => {
    const scriptContent = readRepoFile("scripts/deploy-pi.sh");
    assert.match(scriptContent, /acquire_deploy_lock/);
    assert.match(scriptContent, /flock -n 9/);
    assert.match(scriptContent, /\.deploy\.lock/);

    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-deploy-i09-lock-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const systemctlLogFile = path.join(tmpDir, "systemctl.log");
    const systemctlStateFile = path.join(tmpDir, "systemctl.state");
    const npmLogFile = path.join(tmpDir, "npm.log");
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");
    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=inactive\nMainPID=0\n",
      "utf8",
    );

    const fakeBinDir = createFakeDeployBinDir(tmpDir, {
      systemctlLogFile,
      systemctlStateFile,
      npmLogFile,
    });

    const workDir = path.join(tmpDir, "repo");
    const healthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        const brandEnvPath = path.join(workDir, "apps", "web", "dist", ".print-hub-brand.env");
        const brandMatch = fs.existsSync(brandEnvPath)
          ? fs.readFileSync(brandEnvPath, "utf8").match(/^PRINT_HUB_BRAND=(.+)$/m)
          : null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", brand: brandMatch?.[1]?.trim() ?? "seal" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      healthServer.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
    );
    const healthAddr = healthServer.address();
    assert.ok(healthAddr && typeof healthAddr !== "string");

    fs.mkdirSync(path.join(workDir, "apps", "web", "src"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "apps", "web", "dist"), { recursive: true });
    fs.writeFileSync(path.join(workDir, ".gitignore"), "dist/\n.env\n");
    fs.writeFileSync(path.join(workDir, "apps", "web", "src", "version.txt"), "v1-locked\n");
    fs.writeFileSync(
      path.join(workDir, "apps", "web", "dist", "index.html"),
      "<!doctype html><title>v0-old</title>\n",
      "utf8",
    );
    runGit(workDir, ["init", "-b", "main"]);
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "v1"]);

    const envFile = path.join(workDir, ".env");
    fs.writeFileSync(envFile, `LAPIN_HUB_PORT=${healthAddr.port}\n`, "utf8");

    // 1. Concurrent deploy test with barrier inside web build/promotion critical section
    const barrierEnter = path.join(tmpDir, "barrier.entered");
    const barrierRelease = path.join(tmpDir, "barrier.release");

    const deployA = runBashWithBinDir(
      bashExe,
      fakeBinDir,
      [
        scriptPath,
        "--skip-git",
        "--skip-npm-ci",
        "--repo-dir",
        workDir,
        "--env-file",
        envFile,
      ],
      {
        ...process.env,
        LAPIN_HUB_PORT: String(healthAddr.port),
        FAKE_NPM_BARRIER_ENTER: barrierEnter.replace(/\\/g, "/"),
        FAKE_NPM_BARRIER_RELEASE: barrierRelease.replace(/\\/g, "/"),
      },
    );

    const enterDeadline = Date.now() + 8000;
    while (!fs.existsSync(barrierEnter) && Date.now() < enterDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(
      fs.existsSync(barrierEnter),
      true,
      "Expected first deploy to enter critical section",
    );

    const npmLinesBeforeB = fs.readFileSync(npmLogFile, "utf8");

    // Launch 2nd concurrent deploy while 1st holds the lock -> MUST fail closed immediately
    const deployB = await runBashWithBinDir(
      bashExe,
      fakeBinDir,
      [
        scriptPath,
        "--skip-git",
        "--skip-npm-ci",
        "--repo-dir",
        workDir,
        "--env-file",
        envFile,
      ],
      {
        ...process.env,
        LAPIN_HUB_PORT: String(healthAddr.port),
      },
    );
    assert.notEqual(
      deployB.status,
      0,
      "Concurrent deploy MUST fail closed while lock is held",
    );
    assert.match(deployB.stderr, /Another deploy is already in progress/i);
    assert.equal(
      fs.readFileSync(npmLogFile, "utf8"),
      npmLinesBeforeB,
      "Blocked concurrent deploy must NOT run npm or touch dist",
    );

    // Release 1st deploy -> finishes cleanly with no nested staging directory inside apps/web/dist
    fs.writeFileSync(barrierRelease, "go\n", "utf8");
    const resA = await deployA;
    assert.equal(resA.status, 0, `First deploy failed: ${resA.stderr}`);
    const distDir = path.join(workDir, "apps", "web", "dist");
    assert.equal(
      fs.readFileSync(path.join(distDir, "index.html"), "utf8"),
      "<!doctype html><title>v1-locked</title>\n",
    );
    assert.deepEqual(
      fs.readdirSync(distDir).filter((name) => name.startsWith(".dist-staging.")),
      [],
      "No nested .dist-staging.* directory may appear inside apps/web/dist",
    );

    // 2. Explicitly verify the `flock -n 9` branch fails closed when flock reports contention
    const flockBinDir = path.join(tmpDir, "fake-bin-flock");
    fs.cpSync(fakeBinDir, flockBinDir, { recursive: true });
    const flockLogFile = path.join(tmpDir, "flock.log");
    fs.writeFileSync(flockLogFile, "", "utf8");
    writeExecutableScript(
      path.join(flockBinDir, "flock"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${flockLogFile.replace(/\\/g, "/")}"
exit 1
`,
    );
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    const deployFlockContention = await runBashWithBinDir(
      bashExe,
      flockBinDir,
      [
        scriptPath,
        "--skip-git",
        "--skip-npm-ci",
        "--repo-dir",
        workDir,
        "--env-file",
        envFile,
      ],
      {
        ...process.env,
        LAPIN_HUB_PORT: String(healthAddr.port),
      },
    );
    assert.notEqual(deployFlockContention.status, 0);
    assert.match(deployFlockContention.stderr, /Another deploy is already in progress/i);
    assert.match(fs.readFileSync(flockLogFile, "utf8"), /-n 9/);
    assert.equal(
      fs.readFileSync(systemctlLogFile, "utf8").trim(),
      "",
      "Contended flock must abort before restarting services",
    );

    // 3. After lock is released, a sequential deploy succeeds cleanly
    const deployC = await runBashWithBinDir(
      bashExe,
      fakeBinDir,
      [
        scriptPath,
        "--skip-git",
        "--skip-npm-ci",
        "--repo-dir",
        workDir,
        "--env-file",
        envFile,
      ],
      {
        ...process.env,
        LAPIN_HUB_PORT: String(healthAddr.port),
      },
    );
    assert.equal(deployC.status, 0, `Subsequent deploy failed: ${deployC.stderr}`);
  });

  it("I10: preserves last verified healthy commit v1 across consecutive failed deploys (v2 build failure + v3 health failure) so --rollback returns to v1", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-deploy-i10-lastgood-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const systemctlLogFile = path.join(tmpDir, "systemctl.log");
    const systemctlStateFile = path.join(tmpDir, "systemctl.state");
    const npmLogFile = path.join(tmpDir, "npm.log");
    const sleepLogFile = path.join(tmpDir, "sleep.log");
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");
    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=inactive\nMainPID=0\n",
      "utf8",
    );

    const fakeBinDir = createFakeDeployBinDir(tmpDir, {
      systemctlLogFile,
      systemctlStateFile,
      npmLogFile,
      fastHealthSleepLogFile: sleepLogFile,
    });

    let hubHealthStatus = 200;
    let healthHits = 0;
    const workDir = path.join(tmpDir, "repo");
    const healthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        healthHits += 1;
        const brandEnvPath = path.join(workDir, "apps", "web", "dist", ".print-hub-brand.env");
        const brandMatch = fs.existsSync(brandEnvPath)
          ? fs.readFileSync(brandEnvPath, "utf8").match(/^PRINT_HUB_BRAND=(.+)$/m)
          : null;
        res.writeHead(hubHealthStatus, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: hubHealthStatus === 200 ? "ok" : "error",
            brand: brandMatch?.[1]?.trim() ?? "seal",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      healthServer.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
    );
    const healthAddr = healthServer.address();
    assert.ok(healthAddr && typeof healthAddr !== "string");

    const originDir = path.join(tmpDir, "origin.git");
    fs.mkdirSync(originDir, { recursive: true });
    runGit(originDir, ["init", "--bare", "-b", "main"]);
    runGit(tmpDir, ["clone", originDir, workDir]);

    fs.mkdirSync(path.join(workDir, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, ".gitignore"), "dist/\n.env\n");
    fs.writeFileSync(path.join(workDir, "apps", "web", "src", "version.txt"), "v1-spa\n");
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "v1"]);
    runGit(workDir, ["push", "-u", "origin", "main"]);
    const commitV1 = runGit(workDir, ["rev-parse", "HEAD"]);

    const pusherDir = path.join(tmpDir, "pusher");
    runGit(tmpDir, ["clone", originDir, pusherDir]);

    const envFile = path.join(workDir, ".env");
    fs.writeFileSync(envFile, `LAPIN_HUB_PORT=${healthAddr.port}\n`, "utf8");

    const runDeploy = (
      extraArgs: string[],
      extraEnv: Record<string, string> = {},
    ) => {
      healthHits = 0;
      fs.writeFileSync(sleepLogFile, "", "utf8");
      return runBashWithBinDir(
        bashExe,
        fakeBinDir,
        [
          scriptPath,
          "--skip-npm-ci",
          "--repo-dir",
          workDir,
          "--env-file",
          envFile,
          ...extraArgs,
        ],
        {
          ...process.env,
          LAPIN_HUB_PORT: String(healthAddr.port),
          ...extraEnv,
        },
      );
    };

    // 1. Deploy v1 cleanly -> verified healthy (.deploy-current-good = v1)
    let res = await runDeploy([]);
    assert.equal(res.status, 0, `Initial v1 deploy failed: ${res.stderr}`);
    assert.equal(healthHits, 1);
    assert.deepEqual(readSleepArgs(sleepLogFile), []);
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-current-good"), "utf8").trim(),
      commitV1,
    );
    const webDistIndex = path.join(workDir, "apps", "web", "dist", "index.html");
    assert.equal(
      fs.readFileSync(webDistIndex, "utf8"),
      "<!doctype html><title>v1-spa</title>\n",
    );

    // 2. Push v2 and fail during build -> .deploy-current-good and .deploy-last-good MUST both remain v1
    fs.writeFileSync(path.join(pusherDir, "apps", "web", "src", "version.txt"), "v2-broken\n");
    runGit(pusherDir, ["add", "."]);
    runGit(pusherDir, ["commit", "-m", "v2"]);
    runGit(pusherDir, ["push", "origin", "main"]);
    const commitV2 = runGit(pusherDir, ["rev-parse", "HEAD"]);

    res = await runDeploy([], { FAKE_NPM_FAIL_BUILD: "1" });
    assert.notEqual(res.status, 0, "v2 deploy must fail on build error");
    assert.equal(healthHits, 0);
    assert.deepEqual(readSleepArgs(sleepLogFile), []);
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV2);
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-current-good"), "utf8").trim(),
      commitV1,
    );
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-last-good"), "utf8").trim(),
      commitV1,
    );

    // 3. Push v3 and fail during post-restart wait_for_hub_health -> MUST NOT overwrite .deploy-last-good with broken v2!
    fs.writeFileSync(path.join(pusherDir, "apps", "web", "src", "version.txt"), "v3-unhealthy\n");
    runGit(pusherDir, ["add", "."]);
    runGit(pusherDir, ["commit", "-m", "v3"]);
    runGit(pusherDir, ["push", "origin", "main"]);
    const commitV3 = runGit(pusherDir, ["rev-parse", "HEAD"]);

    hubHealthStatus = 500;
    res = await runDeploy([]);
    assert.notEqual(res.status, 0, "v3 deploy must fail when /api/health returns 500");
    assert.equal(
      healthHits,
      20,
      "v3 failed deploy and failed web recovery must each run all 10 health attempts",
    );
    assert.deepEqual(
      readSleepArgs(sleepLogFile),
      Array(18).fill("1"),
      "v3 failed deploy + failed web recovery must request 18 one-second health backoff sleeps",
    );
    assert.match(res.stderr, /after 10 attempts/);
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV3);
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-current-good"), "utf8").trim(),
      commitV1,
      "Unhealthy v3 must NOT update .deploy-current-good",
    );
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-last-good"), "utf8").trim(),
      commitV1,
      "Consecutive failed deploy v3 must keep .deploy-last-good pinned at healthy v1 (never broken v2)",
    );

    // 4. --rollback MUST restore verified healthy v1 (NOT broken v2)
    hubHealthStatus = 200;
    res = await runDeploy(["--rollback"]);
    assert.equal(res.status, 0, `Rollback to v1 failed: ${res.stderr}`);
    assert.equal(healthHits, 1);
    assert.deepEqual(readSleepArgs(sleepLogFile), []);
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV1);
    assert.equal(
      fs.readFileSync(webDistIndex, "utf8"),
      "<!doctype html><title>v1-spa</title>\n",
    );
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-current-good"), "utf8").trim(),
      commitV1,
    );

    // 5. Fail-closed legacy upgrade guard: if an older script left .deploy-last-good=v1 without
    // .deploy-current-good and an unverified HEAD (v3) failed before restart (so the old process
    // still answers 200 on /api/health), deploying v4 MUST NOT overwrite .deploy-last-good with v3.
    runGit(workDir, ["checkout", "main"]);
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV3);
    fs.rmSync(path.join(workDir, ".deploy-current-good"), { force: true });
    fs.writeFileSync(path.join(workDir, ".deploy-last-good"), `${commitV1}\n`, "utf8");

    fs.writeFileSync(path.join(pusherDir, "apps", "web", "src", "version.txt"), "v4-broken\n");
    runGit(pusherDir, ["add", "."]);
    runGit(pusherDir, ["commit", "-m", "v4"]);
    runGit(pusherDir, ["push", "origin", "main"]);

    hubHealthStatus = 200;
    res = await runDeploy([], { FAKE_NPM_FAIL_BUILD: "1" });
    assert.notEqual(res.status, 0, "v4 deploy must fail on build error");
    assert.equal(healthHits, 0);
    assert.deepEqual(readSleepArgs(sleepLogFile), []);
    assert.equal(
      fs.existsSync(path.join(workDir, ".deploy-current-good")),
      false,
      "Unverified HEAD must NOT be seeded into .deploy-current-good when a legacy .deploy-last-good already exists",
    );
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-last-good"), "utf8").trim(),
      commitV1,
      "Pre-existing legacy .deploy-last-good (v1) must be preserved until a post-restart health check succeeds",
    );
  });

  it("I10 (Lote A5): first deploy without any .deploy-last-good failing initial health check writes no broken markers and fails --rollback predictably", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-deploy-i10-firstfail-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const systemctlLogFile = path.join(tmpDir, "systemctl.log");
    const systemctlStateFile = path.join(tmpDir, "systemctl.state");
    const npmLogFile = path.join(tmpDir, "npm.log");
    const sleepLogFile = path.join(tmpDir, "sleep.log");
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");
    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=inactive\nMainPID=0\n",
      "utf8",
    );

    const fakeBinDir = createFakeDeployBinDir(tmpDir, {
      systemctlLogFile,
      systemctlStateFile,
      npmLogFile,
      fastHealthSleepLogFile: sleepLogFile,
    });

    let hubHealthStatus = 500;
    let healthHits = 0;
    const workDir = path.join(tmpDir, "repo");
    const healthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        healthHits += 1;
        const brandEnvPath = path.join(workDir, "apps", "web", "dist", ".print-hub-brand.env");
        const brandMatch = fs.existsSync(brandEnvPath)
          ? fs.readFileSync(brandEnvPath, "utf8").match(/^PRINT_HUB_BRAND=(.+)$/m)
          : null;
        res.writeHead(hubHealthStatus, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: hubHealthStatus === 200 ? "ok" : "error",
            brand: brandMatch?.[1]?.trim() ?? "seal",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      healthServer.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
    );
    const healthAddr = healthServer.address();
    assert.ok(healthAddr && typeof healthAddr !== "string");

    const originDir = path.join(tmpDir, "origin.git");
    fs.mkdirSync(originDir, { recursive: true });
    runGit(originDir, ["init", "--bare", "-b", "main"]);
    runGit(tmpDir, ["clone", originDir, workDir]);

    fs.mkdirSync(path.join(workDir, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, ".gitignore"), "dist/\n.env\n");
    fs.writeFileSync(path.join(workDir, "apps", "web", "src", "version.txt"), "v1-initial\n");
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "v1"]);
    runGit(workDir, ["push", "-u", "origin", "main"]);
    const commitV1 = runGit(workDir, ["rev-parse", "HEAD"]);

    const envFile = path.join(workDir, ".env");
    fs.writeFileSync(envFile, `LAPIN_HUB_PORT=${healthAddr.port}\n`, "utf8");

    const runDeploy = (extraArgs: string[], extraEnv: Record<string, string> = {}) => {
      healthHits = 0;
      fs.writeFileSync(sleepLogFile, "", "utf8");
      return runBashWithBinDir(
        bashExe,
        fakeBinDir,
        [
          scriptPath,
          "--skip-npm-ci",
          "--repo-dir",
          workDir,
          "--env-file",
          envFile,
          ...extraArgs,
        ],
        {
          ...process.env,
          ...extraEnv,
          LAPIN_HUB_PORT: String(healthAddr.port),
        },
      );
    };

    // 1. First deploy ever (no .deploy-last-good / no .deploy-current-good) with unhealthy /api/health
    assert.equal(fs.existsSync(path.join(workDir, ".deploy-last-good")), false);
    assert.equal(fs.existsSync(path.join(workDir, ".deploy-current-good")), false);

    const firstRes = await runDeploy([]);
    assert.notEqual(
      firstRes.status,
      0,
      "First deploy MUST fail when initial health check fails",
    );
    assert.equal(
      healthHits,
      10,
      "First failed deploy must run all 10 health attempts",
    );
    assert.deepEqual(
      readSleepArgs(sleepLogFile),
      Array(9).fill("1"),
      "First failed deploy must request 9 one-second health backoff sleeps",
    );
    assert.match(firstRes.stderr, /after 10 attempts/);
    assert.equal(
      fs.existsSync(path.join(workDir, ".deploy-current-good")),
      false,
      "Failed first deploy must NOT write .deploy-current-good",
    );
    assert.equal(
      fs.existsSync(path.join(workDir, ".deploy-last-good")),
      false,
      "Failed first deploy must NOT write a broken .deploy-last-good marker",
    );
    assert.doesNotMatch(
      firstRes.stderr,
      /--rollback/,
      "Failed first deploy without .deploy-last-good must not suggest --rollback",
    );

    // 2. Calling --rollback with no verified rollback marker MUST fail closed predictably without mutating git/services
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");
    const rollbackRes = await runDeploy(["--rollback"]);
    assert.notEqual(
      rollbackRes.status,
      0,
      "--rollback without .deploy-last-good must fail cleanly",
    );
    assert.equal(healthHits, 0);
    assert.deepEqual(readSleepArgs(sleepLogFile), []);
    assert.match(rollbackRes.stderr, /Rollback file not found/i);
    assert.equal(runGit(workDir, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV1);
    assert.equal(
      fs.readFileSync(systemctlLogFile, "utf8").trim(),
      "",
      "Failed --rollback must not restart any service",
    );
    assert.equal(
      fs.readFileSync(npmLogFile, "utf8").trim(),
      "",
      "Failed --rollback must not run npm",
    );

    // A real fast-forward without markers must never promote an unverified HEAD.
    // Even a healthy process could still be serving a previous build.
    const pusher = path.join(tmpDir, "pusher");
    runGit(tmpDir, ["clone", originDir, pusher]);
    for (const status of [500, 200]) {
      hubHealthStatus = status;
      runGit(pusher, ["commit", "--allow-empty", "-m", `upgrade-${status}`]);
      runGit(pusher, ["push", "origin", "main"]);
      const failedBuild = await runDeploy([], { FAKE_NPM_FAIL_BUILD: "1" });
      assert.notEqual(failedBuild.status, 0);
      assert.equal(healthHits, 0);
      assert.deepEqual(readSleepArgs(sleepLogFile), []);
      assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), runGit(pusher, ["rev-parse", "HEAD"]));
      assert.equal(fs.existsSync(path.join(workDir, ".deploy-current-good")), false);
      assert.equal(fs.existsSync(path.join(workDir, ".deploy-last-good")), false);
    }

    // A healthy legacy installation can still upgrade without a rollback marker.
    runGit(pusher, ["commit", "--allow-empty", "-m", "recovery"]);
    runGit(pusher, ["push", "origin", "main"]);
    hubHealthStatus = 200;
    const recoveryRes = await runDeploy([]);
    assert.equal(
      recoveryRes.status,
      0,
      `Recovery deploy failed: ${recoveryRes.stderr}`,
    );
    assert.equal(healthHits, 1);
    assert.deepEqual(readSleepArgs(sleepLogFile), []);
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-current-good"), "utf8").trim(),
      runGit(pusher, ["rev-parse", "HEAD"]),
    );
    assert.equal(fs.existsSync(path.join(workDir, ".deploy-last-good")), false);
  });

  it("resolves PRINT_HUB_BRAND in scripts/deploy-pi.sh with --env-file isolation, process precedence, and fail-closed dist preservation", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "lapin-deploy-brand-"),
    );
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const systemctlLogFile = path.join(tmpDir, "systemctl.log");
    const systemctlStateFile = path.join(tmpDir, "systemctl.state");
    const npmLogFile = path.join(tmpDir, "npm.log");
    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");
    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=inactive\nMainPID=0\n",
      "utf8",
    );

    const fakeBinDir = createFakeDeployBinDir(tmpDir, {
      systemctlLogFile,
      systemctlStateFile,
      npmLogFile,
    });

    const repoDir = path.join(tmpDir, "repo");
    const healthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        const brandEnvPath = path.join(repoDir, "apps", "web", "dist", ".print-hub-brand.env");
        const brandMatch = fs.existsSync(brandEnvPath)
          ? fs.readFileSync(brandEnvPath, "utf8").match(/^PRINT_HUB_BRAND=(.+)$/m)
          : null;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", brand: brandMatch?.[1]?.trim() ?? "seal" }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      healthServer.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => healthServer.close(() => resolve())),
    );
    const healthAddr = healthServer.address();
    assert.ok(healthAddr && typeof healthAddr !== "string");

    fs.mkdirSync(path.join(repoDir, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "apps", "web", "src", "version.txt"),
      "brand-deploy-test\n",
      "utf8",
    );
    // Repo root .env intentionally sets lapin to prove --env-file isolation!
    fs.writeFileSync(
      path.join(repoDir, ".env"),
      `LAPIN_HUB_PORT=${healthAddr.port}\nPRINT_HUB_BRAND=lapin\n`,
      "utf8",
    );

    const runBrandDeploy = (
      envFile: string,
      processBrand: string | undefined,
    ) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        LAPIN_HUB_PORT: String(healthAddr.port),
      };
      if (processBrand === undefined) {
        delete env["PRINT_HUB_BRAND"];
      } else {
        env["PRINT_HUB_BRAND"] = processBrand;
      }
      return runBashWithBinDir(
        bashExe,
        fakeBinDir,
        [
          scriptPath,
          "--skip-git",
          "--skip-npm-ci",
          "--repo-dir",
          repoDir,
          "--env-file",
          envFile,
        ],
        env,
      );
    };

    const distBrandFile = path.join(repoDir, "apps", "web", "dist", "brand.txt");
    const distHtmlFile = path.join(repoDir, "apps", "web", "dist", "index.html");

    // 1. Alternate --env-file with PRINT_HUB_BRAND=lapin -> exports lapin
    const altLapinEnv = path.join(tmpDir, "alt-lapin.env");
    fs.writeFileSync(
      altLapinEnv,
      `LAPIN_HUB_PORT=${healthAddr.port}\nPRINT_HUB_BRAND="lapin"\n`,
      "utf8",
    );
    let res = await runBrandDeploy(altLapinEnv, undefined);
    assert.equal(res.status, 0, `Alt lapin deploy failed: ${res.stderr}`);
    assert.equal(fs.readFileSync(distBrandFile, "utf8").trim(), "lapin");

    // 2. Alternate --env-file WITHOUT PRINT_HUB_BRAND must default to seal with explicit WARNING (NOT leak repoDir/.env)
    const altDefaultEnv = path.join(tmpDir, "alt-default.env");
    fs.writeFileSync(altDefaultEnv, `LAPIN_HUB_PORT=${healthAddr.port}\n`, "utf8");
    res = await runBrandDeploy(altDefaultEnv, undefined);
    assert.equal(res.status, 0, `Alt default deploy failed: ${res.stderr}`);
    assert.equal(fs.readFileSync(distBrandFile, "utf8").trim(), "seal");
    assert.match(res.stdout, /WARNING: PRINT_HUB_BRAND is not set/i);

    // 3. Process env PRINT_HUB_BRAND=lapin overrides alt-default.env, and seal overrides alt-lapin.env
    res = await runBrandDeploy(altDefaultEnv, "lapin");
    assert.equal(res.status, 0, `Process lapin override failed: ${res.stderr}`);
    assert.equal(fs.readFileSync(distBrandFile, "utf8").trim(), "lapin");

    res = await runBrandDeploy(altLapinEnv, "seal");
    assert.equal(res.status, 0, `Process seal override failed: ${res.stderr}`);
    assert.equal(fs.readFileSync(distBrandFile, "utf8").trim(), "seal");

    // Snapshot valid dist before invalid/empty/hostile checks
    const prevHtml = fs.readFileSync(distHtmlFile, "utf8");
    const prevBrand = fs.readFileSync(distBrandFile, "utf8");
    const npmLogBefore = fs.readFileSync(npmLogFile, "utf8");

    // 4. Unknown value in --env-file -> fails closed before build/dist replacement
    const altBadEnv = path.join(tmpDir, "alt-bad.env");
    fs.writeFileSync(
      altBadEnv,
      `LAPIN_HUB_PORT=${healthAddr.port}\nPRINT_HUB_BRAND=desconhecido\n`,
      "utf8",
    );
    res = await runBrandDeploy(altBadEnv, undefined);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /PRINT_HUB_BRAND/);
    assert.equal(fs.readFileSync(distHtmlFile, "utf8"), prevHtml);
    assert.equal(fs.readFileSync(distBrandFile, "utf8"), prevBrand);
    assert.equal(fs.readFileSync(npmLogFile, "utf8"), npmLogBefore);

    // 5. Empty value in --env-file -> fails closed before build/dist replacement
    const altEmptyEnv = path.join(tmpDir, "alt-empty.env");
    fs.writeFileSync(
      altEmptyEnv,
      `LAPIN_HUB_PORT=${healthAddr.port}\nPRINT_HUB_BRAND=\n`,
      "utf8",
    );
    res = await runBrandDeploy(altEmptyEnv, undefined);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /PRINT_HUB_BRAND/);
    assert.equal(fs.readFileSync(distBrandFile, "utf8"), prevBrand);
    assert.equal(fs.readFileSync(npmLogFile, "utf8"), npmLogBefore);

    // 6. Explicit empty process env overrides valid alt-lapin.env and fails closed
    res = await runBrandDeploy(altLapinEnv, "");
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /PRINT_HUB_BRAND/);
    assert.equal(fs.readFileSync(distBrandFile, "utf8"), prevBrand);
    assert.equal(fs.readFileSync(npmLogFile, "utf8"), npmLogBefore);

    // 7. Inline '#' comments on PRINT_HUB_BRAND must fail closed (systemd EnvironmentFile treats them as part of the value)
    for (const [label, line] of [
      ["unquoted", "PRINT_HUB_BRAND=lapin # lab"],
      ["quoted", 'PRINT_HUB_BRAND="lapin" # lab'],
    ] as const) {
      const inlineCommentEnv = path.join(tmpDir, `alt-inline-${label}.env`);
      fs.writeFileSync(
        inlineCommentEnv,
        `LAPIN_HUB_PORT=${healthAddr.port}\n${line}\n`,
        "utf8",
      );
      res = await runBrandDeploy(inlineCommentEnv, undefined);
      assert.notEqual(
        res.status,
        0,
        `Inline comment (${label}) should fail closed in deploy-pi.sh`,
      );
      assert.match(res.stderr, /PRINT_HUB_BRAND.*systemd/i);
      assert.equal(fs.readFileSync(distBrandFile, "utf8"), prevBrand);
      assert.equal(fs.readFileSync(npmLogFile, "utf8"), npmLogBefore);
    }

    // 8. Hostile shell injection in PRINT_HUB_BRAND -> fails closed without command execution
    const pwnMarker = path.join(tmpDir, "brand-pwned.txt");
    const hostileBrandEnv = path.join(tmpDir, "hostile-brand.env");
    fs.writeFileSync(
      hostileBrandEnv,
      `LAPIN_HUB_PORT=${healthAddr.port}\nPRINT_HUB_BRAND=$(touch "${pwnMarker}")\n`,
      "utf8",
    );
    res = await runBrandDeploy(hostileBrandEnv, undefined);
    assert.notEqual(res.status, 0);
    assert.equal(fs.existsSync(pwnMarker), false);
    assert.equal(fs.readFileSync(distBrandFile, "utf8"), prevBrand);
    assert.equal(fs.readFileSync(npmLogFile, "utf8"), npmLogBefore);
  });

  async function setupRealHubDeploy({ persistent = false } = {}) {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");
    const realHubEntry = path.join(REPO_ROOT, "apps", "hub", "dist", "index.js");
    const realUnitPath = path.join(REPO_ROOT, "deploy", "systemd", "lapin-hub.service");
    assert.equal(
      fs.existsSync(realHubEntry),
      true,
      `Compiled hub entrypoint must exist at ${realHubEntry}`,
    );

    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "lapin-deploy-real-hub-brand-"),
    );
    // On Windows a stopped Hub can briefly retain SQLite/log handles.
    cleanups.push(() => fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 5 }));

    const hubPidFile = path.join(tmpDir, "hub.pid");
    const hubLogFile = path.join(tmpDir, "hub.log");
    const systemctlLogFile = path.join(tmpDir, "systemctl.log");
    const systemctlStateFile = path.join(tmpDir, "systemctl.state");
    const npmLogFile = path.join(tmpDir, "npm.log");
    const activeUnitFile = path.join(tmpDir, "active-unit-path.txt");

    fs.writeFileSync(systemctlLogFile, "", "utf8");
    fs.writeFileSync(npmLogFile, "", "utf8");
    fs.writeFileSync(
      systemctlStateFile,
      "LoadState=loaded\nActiveState=inactive\nMainPID=0\n",
      "utf8",
    );
    fs.writeFileSync(activeUnitFile, realUnitPath, "utf8");

    const stopTrackedHub = async (): Promise<void> => {
      if (!fs.existsSync(hubPidFile)) return;
      const rawPid = fs.readFileSync(hubPidFile, "utf8").trim();
      const pid = Number.parseInt(rawPid, 10);
      fs.rmSync(hubPidFile, { force: true });
      if (!Number.isInteger(pid) || pid <= 0) return;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        return;
      }
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          return;
        }
      }
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    };
    cleanups.push(() => stopTrackedHub());

    const getFreePort = (): Promise<number> =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          if (!addr || typeof addr === "string") {
            srv.close(() => reject(new Error("Failed to bind ephemeral port")));
            return;
          }
          const { port } = addr;
          srv.close((err) => (err ? reject(err) : resolve(port)));
        });
      });

    const repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(path.join(repoDir, "apps", "web", "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "data", "gcodes"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "apps", "web", "src", "version.txt"),
      "v1\n",
      "utf8",
    );

    const restartHelperPath = path.join(tmpDir, "systemd-hub-runner.mjs");
    fs.writeFileSync(
      restartHelperPath,
      `import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [unitPointerPath, repoDir, hubEntry, pidFile, logFile] = process.argv.slice(2);

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function stopExisting() {
  if (!fs.existsSync(pidFile)) return;
  const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
  fs.rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      sleepMs(40);
    } catch {
      return;
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

function parseSystemdEnvFile(filePath, targetEnv) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\\uFEFF/, "");
  for (const rawLine of raw.split(/\\r?\\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    targetEnv[key] = val;
  }
}

stopExisting();

const unitFile = fs.readFileSync(unitPointerPath, "utf8").trim();
const unitContent = fs.readFileSync(unitFile, "utf8");

// Isolated systemd service environment: never inherit PRINT_HUB_BRAND or LAPIN_* from deploy-pi.sh
const serviceEnv = {};
for (const keepKey of [
  "PATH",
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "WINDIR",
]) {
  if (process.env[keepKey] !== undefined) {
    serviceEnv[keepKey] = process.env[keepKey];
  }
}

let inService = false;
for (const rawLine of unitContent.split(/\\r?\\n/)) {
  const line = rawLine.trim();
  if (!line || line.startsWith("#") || line.startsWith(";")) continue;
  if (line.startsWith("[")) {
    inService = line === "[Service]";
    continue;
  }
  if (!inService) continue;

  if (line.startsWith("Environment=")) {
    const assign = line.slice("Environment=".length).trim();
    const eq = assign.indexOf("=");
    if (eq > 0) {
      serviceEnv[assign.slice(0, eq).trim()] = assign.slice(eq + 1).trim();
    }
  } else if (line.startsWith("EnvironmentFile=")) {
    let spec = line.slice("EnvironmentFile=".length).trim();
    let optional = false;
    if (spec.startsWith("-")) {
      optional = true;
      spec = spec.slice(1).trim();
    }
    const mappedPath = spec.startsWith("/opt/lapin-print-hub/")
      ? path.join(repoDir, spec.slice("/opt/lapin-print-hub/".length))
      : spec;
    if (!fs.existsSync(mappedPath)) {
      if (optional) continue;
      console.error("Missing required systemd EnvironmentFile: " + mappedPath);
      process.exit(1);
    }
    parseSystemdEnvFile(mappedPath, serviceEnv);
  }
}

serviceEnv.LAPIN_WEB_DIST_DIR = path.join(repoDir, "apps", "web", "dist");

const logFd = fs.openSync(logFile, "a");
const child = spawn(process.execPath, [hubEntry], {
  cwd: repoDir,
  env: serviceEnv,
  detached: true,
  windowsHide: true,
  stdio: ["ignore", logFd, logFd],
});
child.unref();
fs.closeSync(logFd);
fs.writeFileSync(pidFile, String(child.pid) + "\\n", "utf8");
`,
      "utf8",
    );

    const binDir = path.join(tmpDir, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    writeExecutableScript(
      path.join(binDir, "sudo"),
      `#!/usr/bin/env bash
exec "$@"
`,
    );

    const nodeExePosix = process.execPath.replace(/\\/g, "/");
    const pidPath = hubPidFile.replace(/\\/g, "/");
    const isPidAliveSnippet = `"${nodeExePosix}" -e 'const pid = Number(process.argv[1]); if (!Number.isInteger(pid) || pid <= 0) process.exit(1); try { process.kill(pid, 0); } catch { process.exit(1); }'`;
    writeExecutableScript(
      path.join(binDir, "ss"),
      `#!/usr/bin/env bash
set -eu
pid=""
if [[ -f "${pidPath}" ]]; then
  pid="$(tr -d '\\r\\n' < "${pidPath}")"
fi
port="$(sed -n 's/^LAPIN_HUB_PORT=//p' .env | tr -d '\\r' | tail -n 1)"
if [[ -n "$pid" ]] && ${isPidAliveSnippet} "$pid"; then
  # The decoy has a PID with the same suffix. Never accept it as the target.
  echo "LISTEN 0 511 127.0.0.1:$FAKE_OTHER_PORT 0.0.0.0:* users:((\\"node\\",pid=9$pid,fd=23))"
  echo "LISTEN 0 511 127.0.0.1:$port 0.0.0.0:* users:((\\"node\\",pid=$pid,fd=24))"
else
  echo "LISTEN 0 511 127.0.0.1:$FAKE_OTHER_PORT 0.0.0.0:* users:((\\"node\\",pid=99999,fd=23))"
fi
`,
    );
    writeExecutableScript(
      path.join(binDir, "systemctl"),
      `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
shift || true
case "$cmd" in
  show)
    if [[ "$*" == *"lapin-hub.service"* ]]; then
      pid=""
      if [[ -f "${pidPath}" ]]; then
        pid="$(tr -d '\\r\\n' < "${pidPath}")"
      fi
      if [[ -n "$pid" ]] && ${isPidAliveSnippet} "$pid"; then
        echo "$pid"
      else
        echo "0"
      fi
      exit 0
    fi
    cat "${systemctlStateFile.replace(/\\/g, "/")}"
    ;;
  is-active)
    if [[ "$*" == *"lapin-hub.service"* ]]; then
      pid=""
      if [[ -f "${pidPath}" ]]; then
        pid="$(tr -d '\\r\\n' < "${pidPath}")"
      fi
      if [[ -n "$pid" ]] && ${isPidAliveSnippet} "$pid"; then
        exit 0
      fi
      exit 3
    fi
    exit 3
    ;;
  restart)
    printf '%s %s\\n' "$cmd" "$*" >> "${systemctlLogFile.replace(/\\/g, "/")}"
    if [[ "$*" == *"lapin-hub.service"* ]]; then
      if [[ -n "\${FAKE_FAIL_FIRST_HUB_RESTART_MARKER:-}" && ! -f "\${FAKE_FAIL_FIRST_HUB_RESTART_MARKER}" ]]; then
        printf 'failed-once\\n' > "\${FAKE_FAIL_FIRST_HUB_RESTART_MARKER}"
        echo "Job for lapin-hub.service failed because the control process exited with error code." >&2
        exit 1
      fi
      "${nodeExePosix}" "${restartHelperPath.replace(/\\/g, "/")}" \\
        "${activeUnitFile.replace(/\\/g, "/")}" \\
        "${repoDir.replace(/\\/g, "/")}" \\
        "${realHubEntry.replace(/\\/g, "/")}" \\
        "${hubPidFile.replace(/\\/g, "/")}" \\
        "${hubLogFile.replace(/\\/g, "/")}"
    fi
    ;;
  *)
    printf '%s %s\\n' "$cmd" "$*" >> "${systemctlLogFile.replace(/\\/g, "/")}"
    ;;
esac
`,
    );

    writeExecutableScript(
      path.join(binDir, "npm"),
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${npmLogFile.replace(/\\/g, "/")}"
if [[ "$*" == *"--workspace @lapin/web"* && "$*" == *"--outDir"* ]]; then
  out_dir=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--outDir" ]]; then
      out_dir="$arg"
      break
    fi
    prev="$arg"
  done
  target_dir="apps/web/\${out_dir}"
  mkdir -p "$target_dir"
  version_text="v1"
  if [[ -f "apps/web/src/version.txt" ]]; then
    version_text="$(tr -d '\\r\\n' < apps/web/src/version.txt)"
  fi
  brand="\${PRINT_HUB_BRAND-__UNSET__}"
  if [[ -d "${tmpDir.replace(/\\/g, "/")}/vite/$brand" ]]; then
    cp -R "${tmpDir.replace(/\\/g, "/")}/vite/$brand/." "$target_dir/"
    exit 0
  fi
  title="Seal Print Hub"
  favicon_file="favicon.svg"
  favicon_type="image/svg+xml"
  if [[ "$brand" == "lapin" ]]; then
    title="LAPIN Print Hub"
    favicon_file="favicon.png"
    favicon_type="image/png"
  fi
  safe_ver="$(printf '%s' "$version_text" | tr -c 'A-Za-z0-9._-' '-')"
  js_name="index-\${brand}-\${safe_ver}.js"
  css_name="index-\${brand}-\${safe_ver}.css"
  mkdir -p "\${target_dir}/assets"
  printf 'console.log("%s:%s");\\n' "$brand" "$version_text" > "\${target_dir}/assets/\${js_name}"
  printf 'body{color:#141922;}\\n' > "\${target_dir}/assets/\${css_name}"
  printf '<svg xmlns="http://www.w3.org/2000/svg"></svg>\\n' > "\${target_dir}/\${favicon_file}"
  printf '<!doctype html><html data-brand="%s"><head><title>%s (%s)</title><link rel="icon" type="%s" href="/%s" /><script type="module" crossorigin src="/assets/%s"></script><link rel="stylesheet" crossorigin href="/assets/%s"></head><body>%s</body></html>\\n' \\
    "$brand" "$title" "$version_text" "$favicon_type" "$favicon_file" "$js_name" "$css_name" "$version_text" > "\${target_dir}/index.html"
  printf '%s\\n' "$brand" > "\${target_dir}/brand.txt"
fi
exit 0
`,
    );

    const snapshotDir = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!fs.existsSync(dir)) return out;
      for (const file of listFilesRecursively(dir)) {
        const rel = path.relative(dir, file).replace(/\\/g, "/");
        out[rel] = fs.readFileSync(file, "utf8");
      }
      return out;
    };

    const httpGetText = (
      port: number,
      urlPath: string,
    ): Promise<{ status: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.get(
          { host: "127.0.0.1", port, path: urlPath },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              body += chunk;
            });
            res.on("end", () => {
              resolve({ status: res.statusCode ?? 0, body });
            });
          },
        );
        req.on("error", reject);
      });

    const queryAdminDisplayName = (dbPath: string): string => {
      const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      try {
        const row = db
          .prepare("SELECT display_name FROM users WHERE username = ?")
          .get("admin") as { display_name?: string } | undefined;
        assert.ok(row?.display_name, `Initial admin missing in ${dbPath}`);
        return row.display_name;
      } finally {
        db.close();
      }
    };

    const runScenario = async (opts: {
      caseName: string;
      fixedEnvLines: string[];
      altEnvLines?: string[];
      altPort?: number;
      processBrand?: string;
      unitFile?: string;
      versionText?: string;
      extraEnv?: Record<string, string>;
    }) => {
      await stopTrackedHub();
      fs.writeFileSync(activeUnitFile, opts.unitFile ?? realUnitPath, "utf8");
      fs.writeFileSync(
        path.join(repoDir, "apps", "web", "src", "version.txt"),
        `${opts.versionText ?? opts.caseName}\n`,
        "utf8",
      );

      const port = await getFreePort();
      const dbPath = persistent ? path.join(tmpDir, `${opts.caseName}.db`) : ":memory:";
      const gcodeDir = path.join(tmpDir, `${opts.caseName}-gcodes`);
      fs.mkdirSync(gcodeDir, { recursive: true });

      const fixedEnvPath = path.join(repoDir, ".env");
      const baseFixedLines = [
        `LAPIN_HUB_HOST=127.0.0.1`,
        `LAPIN_HUB_PORT=${port}`,
        `LAPIN_DB_PATH=${dbPath}`,
        `LAPIN_GCODE_DIR=${gcodeDir}`,
        `LAPIN_COOKIE_SECURE=false`,
        `LAPIN_ADMIN_USERNAME=admin`,
        `LAPIN_ADMIN_PASSWORD=StrongDeployPassword1!`,
        ...opts.fixedEnvLines,
      ];
      fs.writeFileSync(fixedEnvPath, `${baseFixedLines.join("\n")}\n`, "utf8");

      const args = [
        scriptPath,
        "--skip-git",
        "--skip-npm-ci",
        "--repo-dir",
        repoDir,
      ];
      if (opts.altEnvLines) {
        const altPath = path.join(tmpDir, `${opts.caseName}-alt.env`);
        fs.writeFileSync(
          altPath,
          [`LAPIN_HUB_HOST=127.0.0.1`, `LAPIN_HUB_PORT=${opts.altPort ?? port}`, ...opts.altEnvLines].join(
            "\n",
          ) + "\n",
          "utf8",
        );
        args.push("--env-file", altPath);
      }

      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env["PRINT_HUB_BRAND"];
      delete env["LAPIN_HUB_PORT"];
      delete env["LAPIN_HUB_HOST"];
      env["FAKE_OTHER_PORT"] = String(opts.altPort ?? 1);
      if (opts.processBrand !== undefined) {
        env["PRINT_HUB_BRAND"] = opts.processBrand;
      }
      if (opts.extraEnv) {
        Object.assign(env, opts.extraEnv);
      }

      const res = await runBashWithBinDir(bashExe, binDir, args, env);
      return { res, port, dbPath };
    };

    const legacyUnitPath = path.join(tmpDir, "legacy-lapin-hub.service");
    const legacyUnitContent = readRepoFile("deploy/systemd/lapin-hub.service")
      .split(/\r?\n/)
      .filter((line) => !line.includes(".print-hub-brand.env"))
      .join("\n");
    fs.writeFileSync(legacyUnitPath, legacyUnitContent, "utf8");
    return {
      runScenario, httpGetText, snapshotDir, queryAdminDisplayName, stopTrackedHub,
      tmpDir, repoDir, hubPidFile, hubLogFile, activeUnitFile, realUnitPath,
      restartHelperPath, realHubEntry, legacyUnitPath, systemctlLogFile, getFreePort,
    };
  }

  it("serves the restored Vite entry and favicon after a failed brand switch", async () => {
    const { runScenario, httpGetText, tmpDir, legacyUnitPath, systemctlLogFile } =
      await setupRealHubDeploy();
    const entries = new Map<string, string>();
    const stylesheets = new Map<string, string>();
    for (const brand of ["seal", "lapin"]) {
      const outDir = path.join(tmpDir, "vite", brand);
      const build = spawnSync(process.execPath, [
        path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js"),
        "build", "--outDir", outDir, "--emptyOutDir",
      ], {
        cwd: path.join(REPO_ROOT, "apps", "web"),
        env: { ...process.env, PRINT_HUB_BRAND: brand },
        encoding: "utf8",
        timeout: 60_000,
      });
      assert.equal(build.status, 0, build.stderr);
      const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      const entry = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
      const css = html.match(/rel="stylesheet"[^>]*href="(\/assets\/[^"]+\.css)"/)?.[1];
      assert.ok(entry);
      assert.ok(css, `Expected stylesheet link in Vite build for ${brand}`);
      entries.set(brand, entry);
      stylesheets.set(brand, css);
    }
    assert.notEqual(entries.get("seal"), entries.get("lapin"));

    for (const [prior, next] of [["seal", "lapin"], ["lapin", "seal"]] as const) {
      const fixedEnvLines = [`PRINT_HUB_BRAND=${prior}`];
      const good = await runScenario({ caseName: `good-${prior}`, fixedEnvLines });
      assert.equal(good.res.status, 0, good.res.stderr);
      const failed = await runScenario({
        caseName: `failed-${next}`, fixedEnvLines,
        altEnvLines: [`PRINT_HUB_BRAND=${next}`],
        unitFile: legacyUnitPath,
      });
      assert.notEqual(failed.res.status, 0);
      assert.match(failed.res.stderr, /brand mismatch/i);
      assert.match(failed.res.stdout, /Previous web bundle is serving again/, failed.res.stderr);
      const health = JSON.parse((await httpGetText(failed.port, "/api/health")).body);
      assert.equal(health.brand, prior);
      const page = await httpGetText(failed.port, "/");
      const entry = entries.get(prior)!;
      const css = stylesheets.get(prior)!;
      assert.ok(page.body.includes(entry));
      assert.ok(page.body.includes(css));
      assert.equal((await httpGetText(failed.port, entry)).status, 200, entry);
      assert.equal((await httpGetText(failed.port, css)).status, 200, css);
      const favicon = prior === "seal" ? "/favicon.svg" : "/favicon.png";
      assert.equal((await httpGetText(failed.port, favicon)).status, 200, favicon);
    }
    assert.doesNotMatch(fs.readFileSync(systemctlLogFile, "utf8"), /serial-daemon/);
  });

  it("never verifies a different healthy Hub named by the alternate env file", async () => {
    const { runScenario, tmpDir } = await setupRealHubDeploy();
    const other = await createHubApp(loadHubConfig({
      PRINT_HUB_BRAND: "seal",
      LAPIN_DB_PATH: ":memory:",
      LAPIN_GCODE_DIR: path.join(tmpDir, "other-gcodes"),
      LAPIN_SEED_MOCK_PRINTERS: "false",
    }));
    cleanups.push(() => other.close());
    let probes = 0;
    other.app.addHook("onRequest", async () => { probes++; });
    const address = await other.app.listen({ host: "127.0.0.1", port: 0 });
    const alternate = {
      altEnvLines: ["PRINT_HUB_BRAND=seal"],
      altPort: Number(new URL(address).port),
    };
    const failed = await runScenario({
      caseName: "offline-target",
      fixedEnvLines: ["PRINT_HUB_BRAND=lapin", "LAPIN_SESSION_TTL_HOURS=0"],
      ...alternate,
    });
    assert.notEqual(failed.res.status, 0, "Another Hub cannot certify a failed restart");
    const good = await runScenario({
      caseName: "healthy-target",
      fixedEnvLines: ["PRINT_HUB_BRAND=lapin"],
      ...alternate,
    });
    assert.equal(good.res.status, 0, good.res.stderr);
    assert.equal(probes, 0, "Health checks must target only the restarted service");
  });

  it("keeps compiled web brand and restarted real lapin-hub.service brand aligned across --env-file, process precedence, and fixed .env failures", async () => {
    const {
      runScenario, httpGetText, snapshotDir, queryAdminDisplayName, stopTrackedHub,
      tmpDir, repoDir, hubPidFile, hubLogFile, activeUnitFile, realUnitPath,
      restartHelperPath, realHubEntry, legacyUnitPath, getFreePort,
    } = await setupRealHubDeploy({ persistent: true });
    // 1a. Process PRINT_HUB_BRAND=seal overrides fixed repo/.env (PRINT_HUB_BRAND=lapin):
    // both compiled UI and restarted real Hub initial admin MUST be Seal.
    const s1a = await runScenario({
      caseName: "proc-seal-over-fixed-lapin",
      fixedEnvLines: ["PRINT_HUB_BRAND=lapin"],
      processBrand: "seal",
    });
    assert.equal(
      s1a.res.status,
      0,
      `Deploy 1a failed:\nstdout: ${s1a.res.stdout}\nstderr: ${s1a.res.stderr}`,
    );
    const html1a = await httpGetText(s1a.port, "/");
    assert.equal(html1a.status, 200);
    assert.match(html1a.body, /data-brand="seal"/);
    assert.equal(
      queryAdminDisplayName(s1a.dbPath),
      "Administrador",
      "Restarted Hub must initialize Seal admin (not LAPIN) when process env selects seal",
    );
    const health1a = await httpGetText(s1a.port, "/api/health");
    assert.equal(health1a.status, 200);
    assert.equal(JSON.parse(health1a.body).brand, "seal");
    // Dotfile .print-hub-brand.env must never be leaked over HTTP
    const dotfileProbe = await httpGetText(s1a.port, "/.print-hub-brand.env");
    assert.equal(
      dotfileProbe.body.includes("PRINT_HUB_BRAND="),
      false,
      "/.print-hub-brand.env must never be served over HTTP",
    );

    // 1b. --env-file without PRINT_HUB_BRAND (defaults to seal) overrides fixed repo/.env (PRINT_HUB_BRAND=lapin)
    const s1b = await runScenario({
      caseName: "alt-default-seal-over-fixed-lapin",
      fixedEnvLines: ["PRINT_HUB_BRAND=lapin"],
      altEnvLines: [],
    });
    assert.equal(
      s1b.res.status,
      0,
      `Deploy 1b failed:\nstdout: ${s1b.res.stdout}\nstderr: ${s1b.res.stderr}`,
    );
    assert.match(s1b.res.stdout, /WARNING: PRINT_HUB_BRAND is not set/i);
    assert.match((await httpGetText(s1b.port, "/")).body, /data-brand="seal"/);
    assert.equal(
      JSON.parse((await httpGetText(s1b.port, "/api/health")).body).brand,
      "seal",
    );
    assert.equal(
      queryAdminDisplayName(s1b.dbPath),
      "Administrador",
      "Restarted Hub must initialize Seal admin when --env-file defaults to seal",
    );

    // 2a. Inverse: process PRINT_HUB_BRAND=lapin overrides fixed repo/.env omitting PRINT_HUB_BRAND (Seal)
    const s2a = await runScenario({
      caseName: "proc-lapin-over-fixed-default",
      fixedEnvLines: [],
      processBrand: "lapin",
    });
    assert.equal(
      s2a.res.status,
      0,
      `Deploy 2a failed:\nstdout: ${s2a.res.stdout}\nstderr: ${s2a.res.stderr}`,
    );
    assert.match((await httpGetText(s2a.port, "/")).body, /data-brand="lapin"/);
    assert.equal(
      JSON.parse((await httpGetText(s2a.port, "/api/health")).body).brand,
      "lapin",
    );
    assert.equal(
      queryAdminDisplayName(s2a.dbPath),
      "Administrador LAPIN",
      "Restarted Hub must initialize LAPIN admin when process env selects lapin",
    );

    // 2b. Inverse via --env-file: alt PRINT_HUB_BRAND=lapin overrides fixed repo/.env (PRINT_HUB_BRAND=seal)
    const s2b = await runScenario({
      caseName: "alt-lapin-over-fixed-seal",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
    });
    assert.equal(
      s2b.res.status,
      0,
      `Deploy 2b failed:\nstdout: ${s2b.res.stdout}\nstderr: ${s2b.res.stderr}`,
    );
    assert.match((await httpGetText(s2b.port, "/")).body, /data-brand="lapin"/);
    assert.equal(
      JSON.parse((await httpGetText(s2b.port, "/api/health")).body).brand,
      "lapin",
    );
    assert.equal(
      queryAdminDisplayName(s2b.dbPath),
      "Administrador LAPIN",
      "Restarted Hub must initialize LAPIN admin when --env-file selects lapin",
    );

    // 3a. Precedence over fixed repo/.env having invalid PRINT_HUB_BRAND:
    // with the updated lapin-hub.service unit, valid --env-file / process env still aligns UI and Hub.
    const s3a = await runScenario({
      caseName: "alt-seal-over-fixed-invalid-brand",
      fixedEnvLines: ["PRINT_HUB_BRAND=marca-invalida"],
      altEnvLines: ["PRINT_HUB_BRAND=seal"],
      versionText: "v-good-seal",
    });
    assert.equal(
      s3a.res.status,
      0,
      `Deploy 3a failed:\nstdout: ${s3a.res.stdout}\nstderr: ${s3a.res.stderr}`,
    );
    assert.match((await httpGetText(s3a.port, "/")).body, /data-brand="seal"/);
    assert.equal(queryAdminDisplayName(s3a.dbPath), "Administrador");

    // Snapshot the verified apps/web/dist before failure/rollback tests
    const distDir = path.join(repoDir, "apps", "web", "dist");
    const goodDistSnapshot = snapshotDir(distDir);
    assert.ok(goodDistSnapshot["index.html"], "Verified dist snapshot must include index.html");

    // 3b. When fixed repo/.env causes the real Hub to fail on startup (e.g. legacy unit without
    // staged brand EnvironmentFile + invalid PRINT_HUB_BRAND in fixed .env), deploy MUST fail
    // AND restore the previous apps/web/dist bundle byte-for-byte.


    const s3bLegacyInvalid = await runScenario({
      caseName: "legacy-unit-fixed-invalid-brand",
      fixedEnvLines: ["PRINT_HUB_BRAND=invalido"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: legacyUnitPath,
      versionText: "v-should-rollback-legacy-invalid",
    });
    assert.notEqual(
      s3bLegacyInvalid.res.status,
      0,
      "Deploy must fail when Hub fails to start with invalid fixed .env",
    );
    assert.deepEqual(
      snapshotDir(distDir),
      goodDistSnapshot,
      "Previous apps/web/dist must be preserved byte-for-byte when Hub fails on startup",
    );

    // 3c. Defense in depth: even with a legacy unit whose fixed .env loads a DIFFERENT valid brand,
    // deploy-pi.sh MUST detect the brand mismatch on /api/health, fail closed, restore previous dist,
    // and verify functional HTTP recovery (health, HTML, entry JS, CSS, and favicon).
    const s3cLegacyMismatch = await runScenario({
      caseName: "legacy-unit-brand-mismatch",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: legacyUnitPath,
      versionText: "v-should-rollback-mismatch",
    });
    assert.notEqual(
      s3cLegacyMismatch.res.status,
      0,
      "Deploy must fail closed when restarted Hub reports a different brand than compiled",
    );
    assert.match(
      s3cLegacyMismatch.res.stderr,
      /brand/i,
      "Mismatch error must explain the brand divergence",
    );
    assert.match(
      s3cLegacyMismatch.res.stdout,
      /Previous web bundle is serving again/,
      `Expected confirmed functional recovery in s3cLegacyMismatch.\nstdout: ${s3cLegacyMismatch.res.stdout}\nstderr: ${s3cLegacyMismatch.res.stderr}`,
    );
    assert.deepEqual(
      snapshotDir(distDir),
      goodDistSnapshot,
      "Previous apps/web/dist must be restored byte-for-byte on post-restart brand mismatch",
    );
    const s3cHealth = await httpGetText(s3cLegacyMismatch.port, "/api/health");
    assert.equal(s3cHealth.status, 200);
    assert.equal(JSON.parse(s3cHealth.body).brand, "seal");
    const s3cPage = await httpGetText(s3cLegacyMismatch.port, "/");
    assert.equal(s3cPage.status, 200);
    assert.match(s3cPage.body, /data-brand="seal"/);
    assert.match(s3cPage.body, /v-good-seal/);
    const s3cEntryJs = s3cPage.body.match(/<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/)?.[1];
    const s3cEntryCss = s3cPage.body.match(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="(\/assets\/[^"]+\.css)"/)?.[1];
    const s3cFavicon = s3cPage.body.match(/<link\b[^>]*\brel="icon"[^>]*\bhref="(\/favicon\.(?:svg|png))"/)?.[1];
    assert.ok(s3cEntryJs, "Restored s3c HTML must reference entry JS");
    assert.ok(s3cEntryCss, "Restored s3c HTML must reference entry CSS");
    assert.ok(s3cFavicon, "Restored s3c HTML must reference favicon");
    assert.equal((await httpGetText(s3cLegacyMismatch.port, s3cEntryJs)).status, 200);
    assert.equal((await httpGetText(s3cLegacyMismatch.port, s3cEntryCss)).status, 200);
    assert.equal((await httpGetText(s3cLegacyMismatch.port, s3cFavicon)).status, 200);

    // 3d. Fixed .env failing Hub startup for a non-brand reason (short admin password) with current unit:
    // deploy MUST fail and restore previous apps/web/dist byte-for-byte.
    const s3dBadFixedConfig = await runScenario({
      caseName: "fixed-invalid-password",
      fixedEnvLines: ["PRINT_HUB_BRAND=lapin", "LAPIN_ADMIN_PASSWORD=123"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      versionText: "v-should-rollback-bad-fixed-cfg",
    });
    assert.notEqual(
      s3dBadFixedConfig.res.status,
      0,
      "Deploy must fail when fixed .env breaks Hub startup",
    );
    assert.deepEqual(
      snapshotDir(distDir),
      goodDistSnapshot,
      "Previous apps/web/dist must be preserved when Hub crashes due to invalid fixed .env",
    );

    // 4. Manual build flow without .print-hub-brand.env: optional EnvironmentFile=-... is ignored
    // and lapin-hub.service falls back cleanly to fixed repo/.env.
    await stopTrackedHub();
    fs.rmSync(path.join(distDir, ".print-hub-brand.env"), { force: true });
    const manualPort = await getFreePort();
    const manualDb = path.join(tmpDir, "manual-fallback.db");
    const manualGcodes = path.join(tmpDir, "manual-fallback-gcodes");
    fs.mkdirSync(manualGcodes, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".env"),
      [
        "LAPIN_HUB_HOST=127.0.0.1",
        `LAPIN_HUB_PORT=${manualPort}`,
        `LAPIN_DB_PATH=${manualDb}`,
        `LAPIN_GCODE_DIR=${manualGcodes}`,
        "LAPIN_COOKIE_SECURE=false",
        "LAPIN_ADMIN_USERNAME=admin",
        "LAPIN_ADMIN_PASSWORD=StrongDeployPassword1!",
        "PRINT_HUB_BRAND=lapin",
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(activeUnitFile, realUnitPath, "utf8");
    const manualRestart = spawnSync(
      process.execPath,
      [restartHelperPath, activeUnitFile, repoDir, realHubEntry, hubPidFile, hubLogFile],
      { encoding: "utf8" },
    );
    assert.equal(manualRestart.status, 0, `Manual restart failed: ${manualRestart.stderr}`);

    let manualHealthOk = false;
    for (let i = 0; i < 40; i++) {
      try {
        const resp = await httpGetText(manualPort, "/api/health");
        if (resp.status === 200 && JSON.parse(resp.body).brand === "lapin") {
          manualHealthOk = true;
          break;
        }
      } catch {
        // wait for listen
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      manualHealthOk,
      true,
      `Hub failed to start via lapin-hub.service without .print-hub-brand.env. Log:\n${fs.existsSync(hubLogFile) ? fs.readFileSync(hubLogFile, "utf8") : "(empty)"}`,
    );
    assert.equal(queryAdminDisplayName(manualDb), "Administrador LAPIN");
  });

  it("validates hub_health_target() for dual-stack IPv4+IPv6, multi-port ambiguity, MainPID=0, missing ss process metadata, PID spoofing in process names, and mid-probe PID changes", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");
    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");

    interface TargetCaseResult {
      status: number | null;
      stdout: string;
      stderr: string;
      targetHits: number;
      decoyHits: number;
      port: number;
      sleepArgs: string[];
    }

    const runTargetCase = async (opts: {
      name: string;
      systemctlShowScript: string;
      ssScript: (ports: { port: number; decoyPort: number }) => string;
    }): Promise<TargetCaseResult> => {
      const caseDir = fs.mkdtempSync(path.join(os.tmpdir(), `lapin-target-${opts.name}-`));
      cleanups.push(() => fs.promises.rm(caseDir, { recursive: true, force: true, maxRetries: 5 }));

      let targetHits = 0;
      let decoyHits = 0;
      const targetServer = http.createServer((req, res) => {
        if (req.url === "/api/health") {
          targetHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", brand: "seal" }));
          return;
        }
        res.writeHead(404).end();
      });
      const decoyServer = http.createServer((req, res) => {
        if (req.url === "/api/health") {
          decoyHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", brand: "seal" }));
          return;
        }
        res.writeHead(404).end();
      });

      await Promise.all([
        new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", () => resolve())),
        new Promise<void>((resolve) => decoyServer.listen(0, "127.0.0.1", () => resolve())),
      ]);
      cleanups.push(() => new Promise<void>((resolve) => targetServer.close(() => resolve())));
      cleanups.push(() => new Promise<void>((resolve) => decoyServer.close(() => resolve())));

      const targetAddr = targetServer.address();
      const decoyAddr = decoyServer.address();
      assert.ok(targetAddr && typeof targetAddr !== "string");
      assert.ok(decoyAddr && typeof decoyAddr !== "string");
      const port = targetAddr.port;
      const decoyPort = decoyAddr.port;

      const repoDir = path.join(caseDir, "repo");
      fs.mkdirSync(path.join(repoDir, "apps", "web", "src"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "apps", "web", "src", "version.txt"), "v1\n", "utf8");
      const envFile = path.join(repoDir, ".env");
      fs.writeFileSync(envFile, `LAPIN_HUB_PORT=${port}\nPRINT_HUB_BRAND=seal\n`, "utf8");

      const binDir = path.join(caseDir, "fake-bin");
      fs.mkdirSync(binDir, { recursive: true });
      const sleepLogFile = path.join(caseDir, "sleep.log");
      installFastHealthSleep(binDir, sleepLogFile);
      writeExecutableScript(path.join(binDir, "sudo"), "#!/usr/bin/env bash\nexec \"$@\"\n");
      writeExecutableScript(
        path.join(binDir, "npm"),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"--workspace @lapin/web"* && "$*" == *"--outDir"* ]]; then
  out_dir=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--outDir" ]]; then
      out_dir="$arg"
      break
    fi
    prev="$arg"
  done
  mkdir -p "apps/web/\${out_dir}"
  printf '<!doctype html><title>v1</title>\\n' > "apps/web/\${out_dir}/index.html"
fi
exit 0
`,
      );
      writeExecutableScript(
        path.join(binDir, "systemctl"),
        `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
shift || true
case "$cmd" in
  show)
    if [[ "$*" == *"lapin-hub.service"* ]]; then
      ${opts.systemctlShowScript}
      exit 0
    fi
    printf 'LoadState=loaded\\nActiveState=inactive\\nMainPID=0\\n'
    ;;
  is-active)
    exit 3
    ;;
  restart|start|stop)
    exit 0
    ;;
esac
`,
      );
      writeExecutableScript(
        path.join(binDir, "ss"),
        `#!/usr/bin/env bash
set -euo pipefail
${opts.ssScript({ port, decoyPort })}
`,
      );

      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env["PRINT_HUB_BRAND"];
      delete env["LAPIN_HUB_PORT"];
      delete env["LAPIN_HUB_HOST"];

      const res = await runBashWithBinDir(
        bashExe,
        binDir,
        [scriptPath, "--skip-git", "--skip-npm-ci", "--repo-dir", repoDir, "--env-file", envFile],
        env,
      );
      return { ...res, targetHits, decoyHits, port, sleepArgs: readSleepArgs(sleepLogFile) };
    };

    const pidSwapCounterFile = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "lapin-pidswap-")),
      "count.txt",
    );
    cleanups.push(() =>
      fs.promises.rm(path.dirname(pidSwapCounterFile), { recursive: true, force: true, maxRetries: 5 }),
    );
    const pidOnceCounterFile = path.join(path.dirname(pidSwapCounterFile), "once.txt");
    const pidSwapCounterPosix = pidSwapCounterFile.replace(/\\/g, "/");
    const pidOnceCounterPosix = pidOnceCounterFile.replace(/\\/g, "/");

    const [
      dualStackLoopback,
      dualStackWildcard,
      multiPortSamePid,
      mainPidZero,
      ssNoProcessAll,
      ssNoProcessPartial,
      spoofOnly,
      spoofWithReal,
      pidSwapPersistent,
      pidSwapTransient,
    ] = await Promise.all([
      // 1a. IPv4 + IPv6 loopback on same port ([::1] listed before 127.0.0.1) -> prefer 127.0.0.1
      runTargetCase({
        name: "dual-loopback",
        systemctlShowScript: "echo 4243",
        ssScript: ({ port }) => `
printf 'LISTEN 0 511 [::1]:%s [::]:* users:(("node",pid=4243,fd=23))\\n' "${port}"
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("node",pid=4243,fd=24))\\n' "${port}"
`,
      }),
      // 1b. IPv4 + IPv6 wildcards on same port -> prefer 127.0.0.1
      runTargetCase({
        name: "dual-wildcard",
        systemctlShowScript: "echo 4243",
        ssScript: ({ port }) => `
printf 'LISTEN 0 511 [::]:%s [::]:* users:(("node",pid=4243,fd=23))\\n' "${port}"
printf 'LISTEN 0 511 0.0.0.0:%s 0.0.0.0:* users:(("node",pid=4243,fd=24))\\n' "${port}"
`,
      }),
      // 2. Same PID listening on two distinct ports -> reject
      runTargetCase({
        name: "multi-port",
        systemctlShowScript: "echo 4243",
        ssScript: ({ port, decoyPort }) => `
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("node",pid=4243,fd=23))\\n' "${port}"
printf 'LISTEN 0 511 [::1]:%s [::]:* users:(("node",pid=4243,fd=24))\\n' "${decoyPort}"
`,
      }),
      // 3. MainPID=0 (stopped/exited service) -> reject even though a healthy server runs on .env port
      runTargetCase({
        name: "mainpid-zero",
        systemctlShowScript: "echo 0",
        ssScript: ({ port }) => `
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("node",pid=4243,fd=23))\\n' "${port}"
`,
      }),
      // 4a. ss without process metadata on any LISTEN socket (permission / wrong user)
      runTargetCase({
        name: "ss-no-proc-all",
        systemctlShowScript: "echo 4243",
        ssScript: ({ port }) => `
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:*\\n' "${port}"
`,
      }),
      // 4b. ss with process metadata only for another user's socket, Hub socket missing users:(...)
      runTargetCase({
        name: "ss-no-proc-partial",
        systemctlShowScript: "echo 4243",
        ssScript: ({ port, decoyPort }) => `
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("other",pid=9999,fd=12))\\n' "${decoyPort}"
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:*\\n' "${port}"
`,
      }),
      // 5a. Process name spoofing pid=4243, while real PID is 9999 -> must never match
      runTargetCase({
        name: "spoof-only",
        systemctlShowScript: "echo 4243",
        ssScript: ({ port, decoyPort }) => `
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("pid=4243,decoy",pid=9999,fd=23))\\n' "${port}"
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("x",pid=4243,fd=1",pid=9998,fd=24))\\n' "${decoyPort}"
`,
      }),
      // 5b. Decoy with spoofed process name + real process with pid=4243 -> probe only real process
      runTargetCase({
        name: "spoof-and-real",
        systemctlShowScript: "echo 4243",
        ssScript: ({ port, decoyPort }) => `
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("pid=4243,decoy",pid=9999,fd=23))\\n' "${decoyPort}"
printf 'LISTEN 0 511 127.0.0.1:%s 0.0.0.0:* users:(("node",pid=4243,fd=24))\\n' "${port}"
`,
      }),
      // 6a. MainPID changes between pre-HTTP and post-HTTP verification on every attempt -> fail
      runTargetCase({
        name: "pid-swap-persist",
        systemctlShowScript: `
n=0
if [[ -f "${pidSwapCounterPosix}" ]]; then
  n="$(cat "${pidSwapCounterPosix}")"
fi
n=$((n + 1))
printf '%s\\n' "$n" > "${pidSwapCounterPosix}"
echo $((4200 + n))
`,
        ssScript: ({ port }) => `
n=1
if [[ -f "${pidSwapCounterPosix}" ]]; then
  n="$(cat "${pidSwapCounterPosix}")"
fi
echo "LISTEN 0 511 127.0.0.1:${port} 0.0.0.0:* users:((\\"node\\",pid=$((4200 + n)),fd=23))"
`,
      }),
      // 6b. MainPID changes once mid-probe on attempt 1, then stabilizes on attempt 2 -> discards attempt 1 and passes on attempt 2
      runTargetCase({
        name: "pid-swap-once",
        systemctlShowScript: `
n=0
if [[ -f "${pidOnceCounterPosix}" ]]; then
  n="$(cat "${pidOnceCounterPosix}")"
fi
n=$((n + 1))
printf '%s\\n' "$n" > "${pidOnceCounterPosix}"
if [[ "$n" -eq 1 ]]; then
  echo 4301
else
  echo 4302
fi
`,
        ssScript: ({ port }) => `
n=1
if [[ -f "${pidOnceCounterPosix}" ]]; then
  n="$(cat "${pidOnceCounterPosix}")"
fi
pid=4302
if [[ "$n" -eq 1 ]]; then
  pid=4301
fi
echo "LISTEN 0 511 127.0.0.1:${port} 0.0.0.0:* users:((\\"node\\",pid=\${pid},fd=23))"
`,
      }),
    ]);

    assert.equal(dualStackLoopback.status, 0, `Dual-stack loopback failed: ${dualStackLoopback.stderr}`);
    assert.equal(dualStackLoopback.targetHits, 1);
    assert.equal(dualStackLoopback.decoyHits, 0);
    assert.deepEqual(dualStackLoopback.sleepArgs, []);
    assert.match(dualStackLoopback.stdout, new RegExp(`http://127\\.0\\.0\\.1:${dualStackLoopback.port}/api/health`));

    assert.equal(dualStackWildcard.status, 0, `Dual-stack wildcard failed: ${dualStackWildcard.stderr}`);
    assert.equal(dualStackWildcard.targetHits, 1);
    assert.equal(dualStackWildcard.decoyHits, 0);
    assert.deepEqual(dualStackWildcard.sleepArgs, []);
    assert.match(dualStackWildcard.stdout, new RegExp(`http://127\\.0\\.0\\.1:${dualStackWildcard.port}/api/health`));

    assert.notEqual(multiPortSamePid.status, 0, "Same PID listening on multiple ports must fail");
    assert.equal(multiPortSamePid.targetHits, 0);
    assert.deepEqual(multiPortSamePid.sleepArgs, Array(9).fill("1"));
    assert.match(multiPortSamePid.stderr, /after 10 attempts/);
    assert.match(multiPortSamePid.stderr, /multiple ports|ambiguous/i);

    assert.notEqual(mainPidZero.status, 0, "MainPID=0 must fail");
    assert.equal(mainPidZero.targetHits, 0);
    assert.deepEqual(mainPidZero.sleepArgs, Array(9).fill("1"));
    assert.match(mainPidZero.stderr, /after 10 attempts/);
    assert.match(mainPidZero.stderr, /MainPID=0/);

    assert.notEqual(ssNoProcessAll.status, 0, "ss output without process metadata must fail");
    assert.equal(ssNoProcessAll.targetHits, 0);
    assert.deepEqual(ssNoProcessAll.sleepArgs, Array(9).fill("1"));
    assert.match(ssNoProcessAll.stderr, /after 10 attempts/);
    assert.match(ssNoProcessAll.stderr, /no process info|process metadata|users:/i);
    assert.match(ssNoProcessAll.stderr, /permission|user/i);

    assert.notEqual(ssNoProcessPartial.status, 0, "ss output missing process metadata on Hub socket must fail");
    assert.equal(ssNoProcessPartial.targetHits, 0);
    assert.deepEqual(ssNoProcessPartial.sleepArgs, Array(9).fill("1"));
    assert.match(ssNoProcessPartial.stderr, /after 10 attempts/);
    assert.match(ssNoProcessPartial.stderr, /lacked process metadata|process/i);
    assert.match(ssNoProcessPartial.stderr, /user|permission/i);

    assert.notEqual(spoofOnly.status, 0, "Process name containing pid=<MainPID>, must never match real PID");
    assert.equal(spoofOnly.targetHits, 0, "Must never probe decoy with spoofed process name");
    assert.equal(spoofOnly.decoyHits, 0);
    assert.deepEqual(spoofOnly.sleepArgs, Array(9).fill("1"));
    assert.match(spoofOnly.stderr, /after 10 attempts/);

    assert.equal(spoofWithReal.status, 0, `Spoof + real process failed: ${spoofWithReal.stderr}`);
    assert.equal(spoofWithReal.decoyHits, 0, "Decoy with spoofed process name must never be probed");
    assert.equal(spoofWithReal.targetHits, 1);
    assert.deepEqual(spoofWithReal.sleepArgs, []);

    assert.notEqual(pidSwapPersistent.status, 0, "Continuous PID swap during probe must fail");
    assert.equal(pidSwapPersistent.targetHits, 10, "Continuous PID swap must retry across all 10 attempts");
    assert.deepEqual(pidSwapPersistent.sleepArgs, Array(9).fill("1"));
    assert.match(pidSwapPersistent.stderr, /after 10 attempts/);
    assert.match(pidSwapPersistent.stderr, /changed during health verification|MainPID/i);

    assert.equal(pidSwapTransient.status, 0, `Transient PID swap failed: ${pidSwapTransient.stderr}`);
    assert.equal(
      pidSwapTransient.targetHits,
      2,
      "Attempt 1 with mid-probe PID change must be discarded and retried once on attempt 2",
    );
    assert.deepEqual(pidSwapTransient.sleepArgs, ["1"]);
  });

  it("retries transient restored-JS errors, rejects missing/unavailable CSS and persistent asset failures, and recovers via EXIT trap when systemctl restart fails", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");
    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");

    const runRestoreMockCase = async (opts: {
      name: string;
      jsHandler: (attempt: number) => number;
      cssHandler: (attempt: number) => number;
    }) => {
      const caseDir = fs.mkdtempSync(path.join(os.tmpdir(), `lapin-restore-${opts.name}-`));
      cleanups.push(() => fs.promises.rm(caseDir, { recursive: true, force: true, maxRetries: 5 }));

      let healthHits = 0;
      let jsHits = 0;
      let cssHits = 0;
      let faviconHits = 0;
      const server = http.createServer((req, res) => {
        if (req.url === "/api/health") {
          healthHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", brand: "seal" }));
          return;
        }
        if (req.url === "/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            '<!doctype html><html data-brand="seal"><head>' +
              '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />' +
              '<script type="module" crossorigin src="/assets/index-old.js"></script>' +
              '<link rel="stylesheet" crossorigin href="/assets/index-old.css">' +
              "</head><body>ok</body></html>\n",
          );
          return;
        }
        if (req.url === "/assets/index-old.js") {
          jsHits += 1;
          res.writeHead(opts.jsHandler(jsHits)).end();
          return;
        }
        if (req.url === "/assets/index-old.css") {
          cssHits += 1;
          res.writeHead(opts.cssHandler(cssHits)).end();
          return;
        }
        if (req.url === "/favicon.svg") {
          faviconHits += 1;
          res.writeHead(200).end();
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");

      const repoDir = path.join(caseDir, "repo");
      const distDir = path.join(repoDir, "apps", "web", "dist");
      fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
      fs.writeFileSync(
        path.join(distDir, "index.html"),
        '<!doctype html><html data-brand="seal"><head><link rel="icon" href="/favicon.svg" /><script type="module" src="/assets/index-old.js"></script><link rel="stylesheet" href="/assets/index-old.css"></head></html>\n',
        "utf8",
      );
      fs.writeFileSync(path.join(distDir, "assets", "index-old.js"), "console.log('old');\n", "utf8");
      fs.writeFileSync(path.join(distDir, "assets", "index-old.css"), "body{}\n", "utf8");
      fs.writeFileSync(path.join(distDir, "favicon.svg"), "<svg></svg>\n", "utf8");
      fs.writeFileSync(path.join(distDir, ".print-hub-brand.env"), "PRINT_HUB_BRAND=seal\n", "utf8");

      const envFile = path.join(repoDir, ".env");
      fs.writeFileSync(envFile, `LAPIN_HUB_PORT=${addr.port}\nPRINT_HUB_BRAND=lapin\n`, "utf8");

      const systemctlLogFile = path.join(caseDir, "systemctl.log");
      const systemctlStateFile = path.join(caseDir, "systemctl.state");
      const npmLogFile = path.join(caseDir, "npm.log");
      const sleepLogFile = path.join(caseDir, "sleep.log");
      fs.writeFileSync(systemctlLogFile, "", "utf8");
      fs.writeFileSync(npmLogFile, "", "utf8");
      fs.writeFileSync(systemctlStateFile, "LoadState=loaded\nActiveState=inactive\nMainPID=0\n", "utf8");
      const fakeBinDir = createFakeDeployBinDir(caseDir, {
        systemctlLogFile,
        systemctlStateFile,
        npmLogFile,
        fastHealthSleepLogFile: sleepLogFile,
      });

      const env: NodeJS.ProcessEnv = { ...process.env, LAPIN_HUB_PORT: String(addr.port) };
      delete env["PRINT_HUB_BRAND"];
      const res = await runBashWithBinDir(
        bashExe,
        fakeBinDir,
        [scriptPath, "--skip-git", "--skip-npm-ci", "--repo-dir", repoDir, "--env-file", envFile],
        env,
      );
      return {
        res,
        healthHits,
        jsHits,
        cssHits,
        faviconHits,
        sleepArgs: readSleepArgs(sleepLogFile),
        systemctlLog: fs.readFileSync(systemctlLogFile, "utf8"),
      };
    };

    // Run transient JS failure, persistent CSS 503, and persistent JS 500 in parallel
    const [transientJs, unavailableCss, persistentJs] = await Promise.all([
      runRestoreMockCase({
        name: "transient-js",
        jsHandler: (n) => (n <= 2 ? 503 : 200),
        cssHandler: () => 200,
      }),
      runRestoreMockCase({
        name: "unavailable-css",
        jsHandler: () => 200,
        cssHandler: () => 503,
      }),
      runRestoreMockCase({
        name: "persistent-js",
        jsHandler: () => 500,
        cssHandler: () => 200,
      }),
    ]);

    // 1. Transient JS error followed by success -> recovery confirmed, rejected deploy exit code preserved
    assert.notEqual(transientJs.res.status, 0, "Rejected deploy must preserve non-zero exit status even when recovery succeeds");
    assert.equal(transientJs.healthHits, 5, "Expected 2 brand-mismatch probes + 3 restore probes");
    assert.deepEqual(
      transientJs.sleepArgs,
      Array(3).fill("1"),
      "Expected 1 brand-mismatch sleep + 2 transient JS retry sleeps of 1s",
    );
    assert.equal(transientJs.jsHits, 3, "check_restored_web must retry transient JS failures within the existing 10-attempt budget");
    assert.equal(transientJs.cssHits, 1);
    assert.equal(transientJs.faviconHits, 1);
    assert.match(transientJs.res.stdout, /Previous web bundle is serving again/);
    assert.match(transientJs.res.stdout, /compiled Hub code remains on the new version/i);
    assert.doesNotMatch(transientJs.systemctlLog, /serial-daemon/);

    // 2. Unavailable CSS (503) -> recovery must NOT be confirmed, capped at 10 attempts
    assert.notEqual(unavailableCss.res.status, 0);
    assert.equal(unavailableCss.healthHits, 12, "Expected 2 brand-mismatch probes + 10 restore probes");
    assert.deepEqual(
      unavailableCss.sleepArgs,
      Array(10).fill("1"),
      "Expected 1 brand-mismatch sleep + 9 restore retry sleeps of 1s",
    );
    assert.doesNotMatch(unavailableCss.res.stdout, /Previous web bundle is serving again/);
    assert.match(unavailableCss.res.stderr, /after 10 attempts/);
    assert.match(unavailableCss.res.stderr, /\/assets\/index-old\.css HTTP 503/);
    assert.equal(unavailableCss.jsHits, 10);
    assert.equal(unavailableCss.cssHits, 10, "Persistent CSS failure must reuse the 10-attempt limit without nested loops");
    assert.equal(unavailableCss.faviconHits, 0);

    // 3. Persistent JS error (500) -> recovery must NOT be confirmed, capped at 10 attempts
    assert.notEqual(persistentJs.res.status, 0);
    assert.equal(persistentJs.healthHits, 12, "Expected 2 brand-mismatch probes + 10 restore probes");
    assert.deepEqual(
      persistentJs.sleepArgs,
      Array(10).fill("1"),
      "Expected 1 brand-mismatch sleep + 9 restore retry sleeps of 1s",
    );
    assert.doesNotMatch(persistentJs.res.stdout, /Previous web bundle is serving again/);
    assert.match(persistentJs.res.stderr, /after 10 attempts/);
    assert.match(persistentJs.res.stderr, /\/assets\/index-old\.js HTTP 500/);
    assert.equal(persistentJs.jsHits, 10, "Persistent JS failure must reuse the 10-attempt limit without nested loops");
    assert.equal(persistentJs.cssHits, 0);
    assert.equal(persistentJs.faviconHits, 0);

    // 4. Missing CSS file on disk (HTTP 404) with real Hub -> recovery must NOT be confirmed
    const realCssMissing = await setupRealHubDeploy();
    const cssGood = await realCssMissing.runScenario({
      caseName: "css-missing-good",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      versionText: "v-css-good",
    });
    assert.equal(cssGood.res.status, 0, cssGood.res.stderr);
    const distAssetsDir = path.join(realCssMissing.repoDir, "apps", "web", "dist", "assets");
    const cssFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith(".css"));
    assert.ok(cssFiles.length >= 1, "Expected generated CSS file in prior bundle");
    for (const cssFile of cssFiles) {
      fs.rmSync(path.join(distAssetsDir, cssFile), { force: true });
    }
    const cssFailed = await realCssMissing.runScenario({
      caseName: "css-missing-recover",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: realCssMissing.legacyUnitPath,
      versionText: "v-css-next",
    });
    assert.notEqual(cssFailed.res.status, 0);
    assert.doesNotMatch(
      cssFailed.res.stdout,
      /Previous web bundle is serving again/,
      "Recovery must not be confirmed when restored CSS returns 404",
    );
    assert.match(cssFailed.res.stderr, /\.css HTTP 404/);

    // 5. systemctl restart failure -> EXIT trap recovers previous bundle via real Hub without touching serial-daemon
    const trapCtx = await setupRealHubDeploy();
    const trapGood = await trapCtx.runScenario({
      caseName: "trap-good-seal",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      versionText: "v-trap-good",
    });
    assert.equal(trapGood.res.status, 0, trapGood.res.stderr);
    const trapDistDir = path.join(trapCtx.repoDir, "apps", "web", "dist");
    const trapSnapshot = trapCtx.snapshotDir(trapDistDir);
    fs.writeFileSync(trapCtx.systemctlLogFile, "", "utf8");

    const failFirstMarker = path.join(trapCtx.tmpDir, "fail-first-restart.marker");
    const trapFailed = await trapCtx.runScenario({
      caseName: "trap-fail-restart",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      versionText: "v-trap-bad",
      extraEnv: { FAKE_FAIL_FIRST_HUB_RESTART_MARKER: failFirstMarker.replace(/\\/g, "/") },
    });
    assert.notEqual(trapFailed.res.status, 0, "Deploy failing on systemctl restart must exit non-zero");
    assert.match(trapFailed.res.stdout, /Previous web bundle is serving again/);
    assert.match(trapFailed.res.stdout, /compiled Hub code remains on the new version/i);
    assert.deepEqual(trapCtx.snapshotDir(trapDistDir), trapSnapshot);
    const trapSysLog = fs.readFileSync(trapCtx.systemctlLogFile, "utf8");
    const hubRestarts = trapSysLog.split(/\r?\n/).filter((l) => l.trim() === "restart lapin-hub.service");
    assert.equal(hubRestarts.length, 2, `Expected failed restart + trap recovery restart, got:\n${trapSysLog}`);
    assert.doesNotMatch(trapSysLog, /serial-daemon/);
    const trapHealth = await trapCtx.httpGetText(trapFailed.port, "/api/health");
    assert.equal(trapHealth.status, 200);
    assert.equal(JSON.parse(trapHealth.body).brand, "seal");
    const trapPage = await trapCtx.httpGetText(trapFailed.port, "/");
    assert.equal(trapPage.status, 200);
    const trapJs = trapPage.body.match(/<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/)?.[1];
    const trapCss = trapPage.body.match(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="(\/assets\/[^"]+\.css)"/)?.[1];
    assert.ok(trapJs && trapCss);
    assert.equal((await trapCtx.httpGetText(trapFailed.port, trapJs)).status, 200);
    assert.equal((await trapCtx.httpGetText(trapFailed.port, trapCss)).status, 200);
  });

  it("handles CRLF and invalid restored brand markers, pre-profile manual bundles without marker, first deploy without prior bundle, and --rollback to a pre-profile commit", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");
    const scriptPath = path.join(REPO_ROOT, "scripts", "deploy-pi.sh");

    const ctx = await setupRealHubDeploy();
    const distDir = path.join(ctx.repoDir, "apps", "web", "dist");
    const markerPath = path.join(distDir, ".print-hub-brand.env");

    // 1. Restored brand marker with CRLF line ending -> accepted and functionally recovered
    const crlfGood = await ctx.runScenario({
      caseName: "crlf-good",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      versionText: "v-crlf-good",
    });
    assert.equal(crlfGood.res.status, 0, crlfGood.res.stderr);
    fs.writeFileSync(markerPath, "PRINT_HUB_BRAND=seal\r\n", "utf8");
    const crlfFailed = await ctx.runScenario({
      caseName: "crlf-recover",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: ctx.legacyUnitPath,
      versionText: "v-crlf-rejected",
    });
    assert.notEqual(crlfFailed.res.status, 0);
    assert.doesNotMatch(crlfFailed.res.stderr, /Invalid restored brand marker/i);
    assert.match(crlfFailed.res.stdout, /Previous web bundle is serving again/);
    const crlfPage = await ctx.httpGetText(crlfFailed.port, "/");
    assert.equal(crlfPage.status, 200);
    assert.match(crlfPage.body, /v-crlf-good/);
    const crlfJs = crlfPage.body.match(/<script\b[^>]*\bsrc="(\/assets\/[^"]+\.js)"/)?.[1];
    const crlfCss = crlfPage.body.match(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="(\/assets\/[^"]+\.css)"/)?.[1];
    assert.ok(crlfJs && crlfCss);
    assert.equal((await ctx.httpGetText(crlfFailed.port, crlfJs)).status, 200);
    assert.equal((await ctx.httpGetText(crlfFailed.port, crlfCss)).status, 200);

    // 2a. Invalid restored brand marker (legacy unit): never accept silently, never confirm recovery,
    // AND still restart Hub so stale asset routes from the rejected bundle are not kept serving.
    const invalidGood = await ctx.runScenario({
      caseName: "invalid-marker-good",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      versionText: "v-old-invalid-marker",
    });
    assert.equal(invalidGood.res.status, 0, invalidGood.res.stderr);
    const oldAssetJs = fs
      .readdirSync(path.join(distDir, "assets"))
      .find((f) => f.endsWith(".js"));
    assert.ok(oldAssetJs);
    fs.writeFileSync(markerPath, "PRINT_HUB_BRAND=bogus\n", "utf8");
    fs.writeFileSync(ctx.systemctlLogFile, "", "utf8");

    const invalidLegacy = await ctx.runScenario({
      caseName: "invalid-marker-legacy",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: ctx.legacyUnitPath,
      versionText: "v-new-rejected",
    });
    assert.notEqual(invalidLegacy.res.status, 0);
    assert.match(invalidLegacy.res.stderr, /Invalid restored brand marker/i);
    assert.doesNotMatch(invalidLegacy.res.stdout, /Previous web bundle is serving again/);
    const invalidLegacyRestarts = fs
      .readFileSync(ctx.systemctlLogFile, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() === "restart lapin-hub.service");
    assert.equal(
      invalidLegacyRestarts.length,
      2,
      "Hub must be restarted even with invalid restored marker so stale rejected-bundle routes are cleared",
    );
    // deploy-pi.sh intentionally exits without waiting on health for an invalid marker; wait for the restarted Hub to bind.
    let oldAssetResp: { status: number; body: string } | null = null;
    for (let i = 0; i < 40; i++) {
      try {
        oldAssetResp = await ctx.httpGetText(invalidLegacy.port, `/assets/${oldAssetJs}`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(oldAssetResp, "Restarted legacy-unit Hub did not finish binding after invalid-marker restart");
    assert.equal(
      oldAssetResp.status,
      200,
      "Hub must not stay stuck serving routes incompatible with the restored files",
    );
    assert.equal(
      (await ctx.httpGetText(invalidLegacy.port, "/assets/index-lapin-v-new-rejected.js")).status,
      404,
    );

    // 2b. Invalid restored brand marker (current unit): Hub restarts and exits fail-closed instead of serving stale routes
    fs.writeFileSync(markerPath, "PRINT_HUB_BRAND=bogus\n", "utf8");
    fs.writeFileSync(ctx.systemctlLogFile, "", "utf8");
    const failRestartOnce = path.join(ctx.tmpDir, "invalid-current-fail-once.marker");
    const invalidCurrent = await ctx.runScenario({
      caseName: "invalid-marker-current",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: ctx.realUnitPath,
      versionText: "v-new-current-rejected",
      extraEnv: { FAKE_FAIL_FIRST_HUB_RESTART_MARKER: failRestartOnce.replace(/\\/g, "/") },
    });
    assert.notEqual(invalidCurrent.res.status, 0);
    assert.match(invalidCurrent.res.stderr, /Invalid restored brand marker/i);
    assert.doesNotMatch(invalidCurrent.res.stdout, /Previous web bundle is serving again/);
    const invalidCurrentRestarts = fs
      .readFileSync(ctx.systemctlLogFile, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() === "restart lapin-hub.service");
    assert.equal(invalidCurrentRestarts.length, 2);
    // Confirm the restarted Hub process actually exited fail-closed (not merely still booting)
    const invalidCurrentPid = fs.existsSync(ctx.hubPidFile)
      ? Number.parseInt(fs.readFileSync(ctx.hubPidFile, "utf8").trim(), 10)
      : 0;
    assert.ok(Number.isInteger(invalidCurrentPid) && invalidCurrentPid > 0);
    let exitedFailClosed = false;
    for (let i = 0; i < 40; i++) {
      try {
        process.kill(invalidCurrentPid, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch {
        exitedFailClosed = true;
        break;
      }
    }
    assert.equal(
      exitedFailClosed,
      true,
      "Current unit Hub process must exit fail-closed on invalid restored brand marker",
    );
    await assert.rejects(
      () => ctx.httpGetText(invalidCurrent.port, "/api/health"),
      "Current unit Hub must not listen after exiting fail-closed on invalid restored brand marker",
    );

    // 3. Pre-profile / manual bundle without .print-hub-brand.env -> preserved and functionally recovered
    const manualGood = await ctx.runScenario({
      caseName: "manual-prior-good",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      versionText: "v-manual-prior",
    });
    assert.equal(manualGood.res.status, 0, manualGood.res.stderr);
    fs.rmSync(markerPath, { force: true });
    const manualFailed = await ctx.runScenario({
      caseName: "manual-prior-recover",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: ctx.legacyUnitPath,
      versionText: "v-manual-rejected",
    });
    assert.notEqual(manualFailed.res.status, 0);
    assert.match(manualFailed.res.stdout, /Previous web bundle is serving again/);
    assert.equal(fs.existsSync(markerPath), false, "Restored manual bundle must stay without brand marker");
    const manualPage = await ctx.httpGetText(manualFailed.port, "/");
    assert.equal(manualPage.status, 200);
    assert.match(manualPage.body, /v-manual-prior/);

    // 4. First deploy without any prior apps/web/dist -> unverified bundle removed, explicit non-recoverable diagnostic
    await ctx.stopTrackedHub();
    fs.rmSync(distDir, { recursive: true, force: true });
    const firstDeployFail = await ctx.runScenario({
      caseName: "first-deploy-no-prior",
      fixedEnvLines: ["PRINT_HUB_BRAND=seal"],
      altEnvLines: ["PRINT_HUB_BRAND=lapin"],
      unitFile: ctx.legacyUnitPath,
      versionText: "v-first-unverified",
    });
    assert.notEqual(firstDeployFail.res.status, 0);
    assert.equal(fs.existsSync(distDir), false, "Unverified first deploy bundle must be removed");
    assert.doesNotMatch(firstDeployFail.res.stdout, /Previous web bundle is serving again/);
    assert.match(firstDeployFail.res.stderr, /no prior web bundle exists to recover/i);
    assert.match(firstDeployFail.res.stderr, /no verified previous release/i);
    assert.doesNotMatch(firstDeployFail.res.stderr, /--rollback/);

    // 5. --rollback to a pre-profile commit whose /api/health omits 'brand' (while USB print is active)
    const rbDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-rollback-preprofile-"));
    cleanups.push(() => fs.promises.rm(rbDir, { recursive: true, force: true, maxRetries: 5 }));

    const originDir = path.join(rbDir, "origin.git");
    const workDir = path.join(rbDir, "repo");
    fs.mkdirSync(originDir, { recursive: true });
    runGit(originDir, ["init", "--bare", "-b", "main"]);
    runGit(rbDir, ["clone", originDir, workDir]);

    fs.mkdirSync(path.join(workDir, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(workDir, ".gitignore"), "dist/\n.env\n", "utf8");
    fs.writeFileSync(path.join(workDir, "apps", "web", "src", "version.txt"), "v1-pre-profile\n", "utf8");
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "v1 pre-profile"]);
    runGit(workDir, ["push", "-u", "origin", "main"]);
    const commitV1 = runGit(workDir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(workDir, "apps", "web", "src", "version.txt"), "v2-profiles\n", "utf8");
    runGit(workDir, ["add", "."]);
    runGit(workDir, ["commit", "-m", "v2 profiles"]);
    runGit(workDir, ["push", "origin", "main"]);
    const commitV2 = runGit(workDir, ["rev-parse", "HEAD"]);

    let omitBrandInHealth = true;
    const rbHealthServer = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        const htmlPath = path.join(workDir, "apps", "web", "dist", "index.html");
        const isPreProfile =
          omitBrandInHealth &&
          fs.existsSync(htmlPath) &&
          fs.readFileSync(htmlPath, "utf8").includes("v1-pre-profile");
        if (isPreProfile) {
          res.end(JSON.stringify({ status: "ok" }));
        } else {
          res.end(JSON.stringify({ status: "ok", brand: "lapin" }));
        }
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => rbHealthServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => rbHealthServer.close(() => resolve())));
    const rbAddr = rbHealthServer.address();
    assert.ok(rbAddr && typeof rbAddr !== "string");

    const rbEnvFile = path.join(workDir, ".env");
    fs.writeFileSync(rbEnvFile, `LAPIN_HUB_PORT=${rbAddr.port}\nPRINT_HUB_BRAND=lapin\n`, "utf8");
    fs.writeFileSync(path.join(workDir, ".deploy-last-good"), `${commitV1}\n`, "utf8");

    const rbSysLog = path.join(rbDir, "systemctl.log");
    const rbSysState = path.join(rbDir, "systemctl.state");
    const rbNpmLog = path.join(rbDir, "npm.log");
    fs.writeFileSync(rbSysLog, "", "utf8");
    fs.writeFileSync(rbNpmLog, "", "utf8");
    fs.writeFileSync(rbSysState, "LoadState=loaded\nActiveState=active\nMainPID=4242\n", "utf8");
    const rbFakeBin = createFakeDeployBinDir(rbDir, {
      systemctlLogFile: rbSysLog,
      systemctlStateFile: rbSysState,
      npmLogFile: rbNpmLog,
    });

    const rbEnv: NodeJS.ProcessEnv = { ...process.env, LAPIN_HUB_PORT: String(rbAddr.port) };
    delete rbEnv["PRINT_HUB_BRAND"];

    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV2);
    const rbRes = await runBashWithBinDir(
      bashExe,
      rbFakeBin,
      [scriptPath, "--rollback", "--skip-npm-ci", "--repo-dir", workDir, "--env-file", rbEnvFile],
      rbEnv,
    );
    assert.equal(
      rbRes.status,
      0,
      `Rollback to pre-profile commit failed:\nstdout: ${rbRes.stdout}\nstderr: ${rbRes.stderr}`,
    );
    assert.equal(runGit(workDir, ["rev-parse", "HEAD"]), commitV1);
    assert.equal(
      fs.readFileSync(path.join(workDir, ".deploy-current-good"), "utf8").trim(),
      commitV1,
    );
    assert.match(
      fs.readFileSync(path.join(workDir, "apps", "web", "dist", "index.html"), "utf8"),
      /v1-pre-profile/,
    );
    assert.match(rbRes.stdout, /brand=legacy/i);
    const rbLogContent = fs.readFileSync(rbSysLog, "utf8");
    assert.match(rbLogContent, /restart lapin-hub\.service/);
    assert.doesNotMatch(
      rbLogContent,
      /lapin-serial-daemon\.service/,
      "Pre-profile --rollback must never interrupt lapin-serial-daemon.service",
    );
  });

  it("keeps the deterministic fast-sleep test shim scoped strictly to exact 'sleep 1' backoff calls", async () => {
    const bashExe = findBashExecutable();
    assert.ok(bashExe, "bash executable must be available");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lapin-fast-sleep-shim-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const binDir = path.join(tmpDir, "fake-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const sleepLogFile = path.join(tmpDir, "sleep.log");
    installFastHealthSleep(binDir, sleepLogFile);

    const exactOne = await runBashWithBinDir(bashExe, binDir, ["-c", "sleep 1"], process.env);
    assert.equal(exactOne.status, 0, exactOne.stderr);

    const startOther = Date.now();
    const otherDuration = await runBashWithBinDir(bashExe, binDir, ["-c", "sleep 0.15"], process.env);
    const elapsedOtherMs = Date.now() - startOther;
    assert.equal(otherDuration.status, 0, otherDuration.stderr);
    assert.ok(
      elapsedOtherMs >= 80,
      `Expected non-'1' duration to execute real sleep (>=80ms), got ${elapsedOtherMs}ms`,
    );

    const extraArg = await runBashWithBinDir(
      bashExe,
      binDir,
      ["-c", "sleep 1 --not-a-valid-option"],
      process.env,
    );
    assert.notEqual(extraArg.status, 0, "Extra argument must reach real sleep and fail");

    assert.deepEqual(readSleepArgs(sleepLogFile), [
      "1",
      "0.15",
      "1 --not-a-valid-option",
    ]);
  });
});
