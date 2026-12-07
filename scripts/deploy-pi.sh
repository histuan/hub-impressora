#!/usr/bin/env bash
# Safe, idempotent Raspberry Pi 4 deploy script for LAPIN Print Hub.
# Default behavior updates and restarts ONLY lapin-hub.service so active USB prints continue.
# Any requested or detected lapin-serial-daemon.service restart is strictly fail-closed:
# the script aborts unless GET /v1/status returns HTTP 200 with ok=true and hasActiveJobs=false.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE=""
RESTART_SERIAL_DAEMON=0
CHECK_DAEMON_ONLY=0
SKIP_GIT=0
SKIP_NPM_CI=0
SERIAL_DAEMON_CHANGED=0
HUB_SERVICE="lapin-hub.service"
SERIAL_SERVICE="lapin-serial-daemon.service"
DEFAULT_IPC_PATH="/run/lapin-serial-daemon/ipc.sock"

usage() {
  cat <<'EOF'
Usage: scripts/deploy-pi.sh [options]

Options:
  --restart-serial-daemon   Also restart lapin-serial-daemon.service (fail-closed check required)
  --check-daemon-only       Only query lapin-serial-daemon /v1/status and exit 0 if safe to restart
  --skip-git                Skip git clean check and git pull --ff-only
  --skip-npm-ci             Skip npm ci (still runs npm run build)
  --repo-dir <path>         Repository directory (default: parent of scripts/)
  --env-file <path>         Path to .env file (default: <repo-dir>/.env)
  -h, --help                Show this help message
EOF
}

log() {
  printf '[deploy-pi] %s\n' "$*"
}

err() {
  printf '[deploy-pi] ERROR: %s\n' "$*" >&2
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    err "Required command not found: $1"
    exit 1
  fi
}

# Read only allowlisted keys from .env without executing shell code (no source/eval).
load_safe_env_defaults() {
  local file="$1"
  if [[ ! -f "$file" ]]; then
    return 0
  fi

  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^[[:space:]]*$ ]] && continue
    if [[ "$line" =~ ^[[:space:]]*(LAPIN_SERIAL_IPC_PATH|LAPIN_SERIAL_DAEMON_URL|LAPIN_SERIAL_IPC_TOKEN|LAPIN_HUB_PORT)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      # Trim surrounding whitespace and matching single/double quotes.
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      if [[ ( "$val" == \"*\" && "$val" == *\" ) || ( "$val" == \'*\' && "$val" == *\' ) ]]; then
        val="${val:1:${#val}-2}"
      fi
      if [[ -z "${!key+x}" || -z "${!key}" ]]; then
        printf -v "$key" '%s' "$val"
      fi
    fi
  done < "$file"
}

validate_loopback_url() {
  local url="$1"
  if [[ ! "$url" =~ ^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
    err "LAPIN_SERIAL_DAEMON_URL must target local loopback (127.0.0.1, localhost, or [::1])"
    return 1
  fi
  return 0
}

# Fail-closed check against lapin-serial-daemon GET /v1/status.
# Returns 0 ONLY when HTTP 200 JSON has ok === true, hasActiveJobs === false,
# and (when present) activeJobCount === 0.
check_serial_daemon_safe_to_restart() {
  require_cmd curl
  require_cmd node

  local ipc_path="${LAPIN_SERIAL_IPC_PATH:-}"
  local daemon_url="${LAPIN_SERIAL_DAEMON_URL:-}"
  local ipc_token="${LAPIN_SERIAL_IPC_TOKEN:-}"

  local -a curl_args=(
    --silent
    --show-error
    --max-time 5
    --connect-timeout 3
    --output -
    --write-out $'\n%{http_code}'
  )

  local target_url=""
  if [[ -n "$ipc_path" ]]; then
    if [[ ! -S "$ipc_path" ]]; then
      err "Serial daemon UNIX socket not found or not a socket (${ipc_path}); blocking restart (fail-closed)"
      return 1
    fi
    curl_args+=(--unix-socket "$ipc_path")
    target_url="http://localhost/v1/status"
  elif [[ -n "$daemon_url" ]]; then
    validate_loopback_url "$daemon_url" || return 1
    target_url="${daemon_url%/}/v1/status"
  else
    ipc_path="$DEFAULT_IPC_PATH"
    if [[ ! -S "$ipc_path" ]]; then
      err "Serial daemon UNIX socket not found (${ipc_path}) and LAPIN_SERIAL_DAEMON_URL is unset; blocking restart (fail-closed)"
      return 1
    fi
    curl_args+=(--unix-socket "$ipc_path")
    target_url="http://localhost/v1/status"
  fi

  local response=""
  local curl_status=0

  if [[ -n "$ipc_token" ]]; then
    # Pass auth header via curl stdin config so the token never appears in process args.
    local header_cfg
    header_cfg="$(IPC_TOKEN="$ipc_token" node -e 'process.stdout.write("header = " + JSON.stringify("X-Lapin-Ipc-Token: " + process.env.IPC_TOKEN) + "\n")')"
    response="$(printf '%s' "$header_cfg" | curl "${curl_args[@]}" --config - "$target_url")" || curl_status=$?
  else
    response="$(curl "${curl_args[@]}" "$target_url")" || curl_status=$?
  fi

  if [[ "$curl_status" -ne 0 ]]; then
    err "Failed to reach lapin-serial-daemon status endpoint (curl exit ${curl_status}); blocking restart (fail-closed)"
    return 1
  fi

  local http_code body
  http_code="${response##*$'\n'}"
  http_code="${http_code%$'\r'}"
  if [[ "$response" == *$'\n'* ]]; then
    body="${response%$'\n'*}"
  else
    body=""
  fi

  if [[ "$http_code" != "200" ]]; then
    err "lapin-serial-daemon returned HTTP ${http_code} (expected 200); blocking restart (fail-closed)"
    return 1
  fi

  if ! printf '%s' "$body" | node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8");
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      console.error("[deploy-pi] ERROR: Invalid JSON from lapin-serial-daemon; blocking restart (fail-closed)");
      process.exit(1);
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      console.error("[deploy-pi] ERROR: Unexpected JSON payload from lapin-serial-daemon; blocking restart (fail-closed)");
      process.exit(1);
    }
    if (data.ok !== true) {
      console.error("[deploy-pi] ERROR: lapin-serial-daemon reported ok !== true; blocking restart (fail-closed)");
      process.exit(1);
    }
    if (data.hasActiveJobs !== false) {
      console.error("[deploy-pi] ERROR: Active USB print detected (hasActiveJobs !== false); blocking restart (fail-closed)");
      process.exit(1);
    }
    if (data.activeJobCount !== undefined && data.activeJobCount !== 0) {
      console.error("[deploy-pi] ERROR: Active USB jobs reported (activeJobCount !== 0); blocking restart (fail-closed)");
      process.exit(1);
    }
  '; then
    return 1
  fi

  log "Serial daemon check passed: HTTP 200, ok=true, hasActiveJobs=false"
  return 0
}

# Atomically requests graceful shutdown via POST /v1/shutdown (eliminates TOCTOU vs SIGKILL).
# Fails closed unless HTTP 200 JSON returns ok === true and shuttingDown === true.
request_serial_daemon_graceful_shutdown() {
  require_cmd curl
  require_cmd node

  local ipc_path="${LAPIN_SERIAL_IPC_PATH:-}"
  local daemon_url="${LAPIN_SERIAL_DAEMON_URL:-}"
  local ipc_token="${LAPIN_SERIAL_IPC_TOKEN:-}"

  local -a curl_args=(
    --silent
    --show-error
    --request POST
    --max-time 10
    --connect-timeout 3
    --output -
    --write-out $'\n%{http_code}'
  )

  local target_url=""
  if [[ -n "$ipc_path" ]]; then
    if [[ ! -S "$ipc_path" ]]; then
      err "Serial daemon UNIX socket not found (${ipc_path}); blocking atomic shutdown (fail-closed)"
      return 1
    fi
    curl_args+=(--unix-socket "$ipc_path")
    target_url="http://localhost/v1/shutdown"
  elif [[ -n "$daemon_url" ]]; then
    validate_loopback_url "$daemon_url" || return 1
    target_url="${daemon_url%/}/v1/shutdown"
  else
    ipc_path="$DEFAULT_IPC_PATH"
    if [[ ! -S "$ipc_path" ]]; then
      err "Serial daemon UNIX socket not found (${ipc_path}); blocking atomic shutdown (fail-closed)"
      return 1
    fi
    curl_args+=(--unix-socket "$ipc_path")
    target_url="http://localhost/v1/shutdown"
  fi

  local response=""
  local curl_status=0
  if [[ -n "$ipc_token" ]]; then
    local header_cfg
    header_cfg="$(IPC_TOKEN="$ipc_token" node -e 'process.stdout.write("header = " + JSON.stringify("X-Lapin-Ipc-Token: " + process.env.IPC_TOKEN) + "\n")')"
    response="$(printf '%s' "$header_cfg" | curl "${curl_args[@]}" --config - "$target_url")" || curl_status=$?
  else
    response="$(curl "${curl_args[@]}" "$target_url")" || curl_status=$?
  fi

  if [[ "$curl_status" -ne 0 ]]; then
    err "Failed to reach lapin-serial-daemon /v1/shutdown (curl exit ${curl_status}); blocking restart (fail-closed)"
    return 1
  fi

  local http_code body
  http_code="${response##*$'\n'}"
  http_code="${http_code%$'\r'}"
  if [[ "$response" == *$'\n'* ]]; then
    body="${response%$'\n'*}"
  else
    body=""
  fi

  if [[ "$http_code" != "200" ]]; then
    err "lapin-serial-daemon /v1/shutdown returned HTTP ${http_code} (active USB print or auth error); blocking restart"
    return 1
  fi

  if ! printf '%s' "$body" | node -e '
    const fs = require("node:fs");
    let data;
    try { data = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
    if (!data || typeof data !== "object" || data.ok !== true || data.shuttingDown !== true) {
      process.exit(1);
    }
  '; then
    err "Unexpected payload from /v1/shutdown; blocking restart (fail-closed)"
    return 1
  fi

  # Wait cleanly for the daemon service to finish exiting before starting the updated build.
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if ! systemctl is-active --quiet "$SERIAL_SERVICE"; then
      log "${SERIAL_SERVICE} exited cleanly after atomic /v1/shutdown."
      return 0
    fi
    sleep 1
  done

  err "${SERIAL_SERVICE} did not exit within 15s after /v1/shutdown; aborting to avoid SIGKILL"
  return 1
}

check_env_permissions() {
  local file="$1"
  if [[ ! -f "$file" ]]; then
    return 0
  fi
  if command -v stat >/dev/null 2>&1; then
    local perms
    perms="$(stat -c '%a' "$file" 2>/dev/null || true)"
    if [[ -n "$perms" && "$perms" != "600" && "$perms" != "400" ]]; then
      log "WARNING: ${file} permissions are ${perms}; recommended chmod 600"
    fi
  fi
}

wait_for_hub_health() {
  local port="${LAPIN_HUB_PORT:-3000}"
  local url="http://127.0.0.1:${port}/api/health"
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if curl --silent --fail --max-time 2 "$url" >/dev/null 2>&1; then
      log "Health check passed: ${url}"
      return 0
    fi
    sleep 1
  done
  err "lapin-hub did not pass health check at ${url} within 10s"
  return 1
}

main() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --restart-serial-daemon)
        RESTART_SERIAL_DAEMON=1
        shift
        ;;
      --check-daemon-only)
        CHECK_DAEMON_ONLY=1
        shift
        ;;
      --skip-git)
        SKIP_GIT=1
        shift
        ;;
      --skip-npm-ci)
        SKIP_NPM_CI=1
        shift
        ;;
      --repo-dir)
        if [[ $# -lt 2 ]]; then
          err "--repo-dir requires a value"
          exit 2
        fi
        REPO_DIR="$2"
        shift 2
        ;;
      --env-file)
        if [[ $# -lt 2 ]]; then
          err "--env-file requires a value"
          exit 2
        fi
        ENV_FILE="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        err "Unknown option: $1"
        usage >&2
        exit 2
        ;;
    esac
  done

  if [[ -z "$ENV_FILE" ]]; then
    ENV_FILE="${REPO_DIR}/.env"
  fi

  load_safe_env_defaults "$ENV_FILE"

  if [[ "$CHECK_DAEMON_ONLY" -eq 1 ]]; then
    check_serial_daemon_safe_to_restart
    exit $?
  fi

  if [[ ! -d "$REPO_DIR" ]]; then
    err "Repository directory does not exist: ${REPO_DIR}"
    exit 1
  fi

  cd "$REPO_DIR"
  check_env_permissions "$ENV_FILE"

  # Fail fast before modifying the repository if serial-daemon restart was explicitly requested.
  if [[ "$RESTART_SERIAL_DAEMON" -eq 1 ]]; then
    log "Pre-checking ${SERIAL_SERVICE} before deploy..."
    check_serial_daemon_safe_to_restart
  fi

  if [[ "$SKIP_GIT" -eq 0 ]]; then
    require_cmd git
    if [[ -n "$(git status --porcelain)" ]]; then
      err "Working tree has uncommitted changes; aborting deploy"
      exit 1
    fi

    local prev_head new_head upstream_ref
    prev_head="$(git rev-parse HEAD)"

    # Inspect incoming daemon/shared/lockfile changes BEFORE pulling or modifying node_modules.
    if upstream_ref="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)"; then
      log "Fetching latest commits from ${upstream_ref}..."
      git fetch --quiet
      if [[ -n "$(git diff --name-only "$prev_head" "$upstream_ref" -- apps/serial-daemon packages/shared package-lock.json)" ]]; then
        SERIAL_DAEMON_CHANGED=1
        log "Incoming changes affect serial-daemon/shared/dependencies; checking ${SERIAL_SERVICE} safety before pull..."
        check_serial_daemon_safe_to_restart
      fi
    fi

    log "Pulling latest commits (fast-forward only)..."
    git pull --ff-only
    new_head="$(git rev-parse HEAD)"

    if [[ "$prev_head" != "$new_head" && "$SERIAL_DAEMON_CHANGED" -eq 0 ]]; then
      if [[ -n "$(git diff --name-only "$prev_head" "$new_head" -- apps/serial-daemon packages/shared package-lock.json)" ]]; then
        SERIAL_DAEMON_CHANGED=1
        log "Detected changes under apps/serial-daemon/packages/shared; checking ${SERIAL_SERVICE} safety..."
        check_serial_daemon_safe_to_restart
      fi
    fi
  fi

  require_cmd npm
  if [[ "$SKIP_NPM_CI" -eq 0 ]]; then
    log "Installing workspace dependencies with npm ci..."
    npm ci --no-audit --no-fund
  fi

  log "Building workspaces..."
  npm run build

  require_cmd systemctl

  if [[ "$RESTART_SERIAL_DAEMON" -eq 1 || "$SERIAL_DAEMON_CHANGED" -eq 1 ]]; then
    # Atomically lock out new jobs and shut down cleanly via POST /v1/shutdown (no TOCTOU / no SIGKILL).
    log "Requesting atomic graceful shutdown of ${SERIAL_SERVICE} via POST /v1/shutdown..."
    request_serial_daemon_graceful_shutdown
    log "Starting updated ${SERIAL_SERVICE}..."
    sudo systemctl start "$SERIAL_SERVICE"
  else
    log "Keeping ${SERIAL_SERVICE} untouched (active USB prints stay uninterrupted)"
  fi

  log "Restarting ${HUB_SERVICE}..."
  sudo systemctl restart "$HUB_SERVICE"

  wait_for_hub_health
  log "Deploy finished cleanly."
}

main "$@"
