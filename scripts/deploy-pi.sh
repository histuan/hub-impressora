#!/usr/bin/env bash
# Safe, idempotent Raspberry Pi 4 deploy script for LAPIN Print Hub.
# Default behavior updates and restarts ONLY lapin-hub.service so active USB prints continue.
# Any requested or detected lapin-serial-daemon.service restart is strictly fail-closed:
# unless systemd confirms the daemon is stopped (MainPID=0 and ActiveState=inactive|failed),
# the script aborts unless GET /v1/status returns HTTP 200 with ok=true and hasActiveJobs=false,
# and shuts down atomically via POST /v1/shutdown.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE=""
RESTART_SERIAL_DAEMON=0
CHECK_DAEMON_ONLY=0
ROLLBACK=0
SKIP_GIT=0
SKIP_NPM_CI=0
SERIAL_DAEMON_CHANGED=0
HUB_SERVICE="lapin-hub.service"
SERIAL_SERVICE="lapin-serial-daemon.service"
DEFAULT_IPC_PATH="/run/lapin-serial-daemon/ipc.sock"
WEB_STAGING_DIR=""
WEB_BACKUP_DIR=""
WEB_DIST_DIR=""
WEB_HAD_PRIOR_DIST=0
WEB_PROMOTED=0
DEPLOY_VERIFIED=0
HEALTH_MISMATCH_BRAND=""
HEALTH_REPORTED_BRAND=""
HUB_TARGET_VALUE=""
HUB_TARGET_DIAG=""
DEPLOY_LOCK_FILE=""
DEPLOY_LOCK_DIR=""
PROCESS_BRAND_SET=0
PROCESS_BRAND_VALUE=""
ENV_FILE_BRAND_SET=0
ENV_FILE_BRAND_VALUE=""
BRAND_SOURCE_LABEL="default"

usage() {
  cat <<'EOF'
Usage: scripts/deploy-pi.sh [options]

Options:
  --restart-serial-daemon   Also start/restart lapin-serial-daemon.service (fail-closed check required)
  --check-daemon-only       Only check whether lapin-serial-daemon is safe to restart and exit 0/1
  --rollback                Roll back to the commit recorded in .deploy-last-good without touching
                            lapin-serial-daemon.service while USB prints may be active
  --skip-git                Skip git clean check and git pull --ff-only
  --skip-npm-ci             Skip npm ci (still compiles workspaces and stages web build)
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

read_restored_brand_marker() {
  local marker="$1"
  if [[ ! -f "$marker" || ! -r "$marker" ]]; then
    return 1
  fi
  local line="" matched="" line_count=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#$'\xef\xbb\xbf'}"
    [[ -z "$line" ]] && continue
    line_count=$((line_count + 1))
    matched="$line"
  done < "$marker"
  if [[ "$line_count" -ne 1 ]]; then
    return 1
  fi
  case "$matched" in
    PRINT_HUB_BRAND=seal)
      printf 'seal\n'
      return 0
      ;;
    PRINT_HUB_BRAND=lapin)
      printf 'lapin\n'
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

restore_web_dist_backup() {
  if [[ "$WEB_PROMOTED" -ne 1 || "$DEPLOY_VERIFIED" -eq 1 || -z "$WEB_DIST_DIR" ]]; then
    return 0
  fi
  # Only one recovery attempt, including when called from the EXIT trap.
  WEB_PROMOTED=0
  if [[ "$WEB_HAD_PRIOR_DIST" -eq 0 ]]; then
    rm -rf "$WEB_DIST_DIR"
    err "Removed unverified web bundle at ${WEB_DIST_DIR}; no prior web bundle exists to recover (compiled Hub code remains on the new version)."
    return 1
  fi

  local failed_dir="${WEB_DIST_DIR%/*}/.dist-failed.$$"
  local marker="$WEB_DIST_DIR/.print-hub-brand.env" prior_brand="" marker_invalid=0
  if [[ ! -d "$WEB_BACKUP_DIR" ]] || ! mv -T "$WEB_DIST_DIR" "$failed_dir"; then
    err "Could not prepare web recovery. Check backup at $WEB_BACKUP_DIR"
    return 1
  fi
  if ! mv -T "$WEB_BACKUP_DIR" "$WEB_DIST_DIR"; then
    mv -T "$failed_dir" "$WEB_DIST_DIR" || true
    err "Failed to restore previous web bundle from $WEB_BACKUP_DIR"
    return 1
  fi
  WEB_BACKUP_DIR=""
  rm -rf "$failed_dir"
  log "Restored previous web bundle to $WEB_DIST_DIR after failed Hub restart/health check (automatic recovery only restores web files; compiled Hub code remains on the new version)"
  if [[ -e "$marker" || -L "$marker" ]]; then
    if ! prior_brand="$(read_restored_brand_marker "$marker")"; then
      marker_invalid=1
    fi
  fi
  if [[ "$marker_invalid" -eq 1 ]]; then
    if ! sudo systemctl restart "$HUB_SERVICE"; then
      err "Invalid restored brand marker at ${marker}, and restarting ${HUB_SERVICE} to clear incompatible routes also failed (compiled Hub code remains on the new version). Check ${HUB_SERVICE} and fix ${marker}."
      return 1
    fi
    err "Invalid restored brand marker at ${marker}; restarted ${HUB_SERVICE} to avoid serving routes incompatible with the restored files, but recovery cannot be confirmed (compiled Hub code remains on the new version). Fix ${marker} and redeploy."
    return 1
  fi
  if ! sudo systemctl restart "$HUB_SERVICE" || ! wait_for_hub_health "$prior_brand" restore; then
    err "Previous web files restored, but Hub recovery failed (compiled Hub code remains on the new version). Check $HUB_SERVICE and its fixed .env."
    return 1
  fi
  log "Previous web bundle is serving again (automatic recovery restored only apps/web/dist; compiled Hub code remains on the new version). The requested deployment failed."
}

cleanup_temp_dirs() {
  restore_web_dist_backup || true
  if [[ -n "$WEB_STAGING_DIR" && -d "$WEB_STAGING_DIR" ]]; then
    rm -rf "$WEB_STAGING_DIR"
  fi
  if [[ "$DEPLOY_VERIFIED" -eq 1 && -n "$WEB_BACKUP_DIR" && -d "$WEB_BACKUP_DIR" && -n "$WEB_DIST_DIR" && -d "$WEB_DIST_DIR" ]]; then
    rm -rf "$WEB_BACKUP_DIR"
  fi
  if [[ -n "$DEPLOY_LOCK_DIR" && -d "$DEPLOY_LOCK_DIR" ]]; then
    rmdir "$DEPLOY_LOCK_DIR" 2>/dev/null || true
  fi
}

# Acquire an exclusive per-repo lock before mutating git, node_modules, apps/web/dist, or services.
# Fails closed immediately if another deploy is already running (prevents concurrent dist swap races).
acquire_deploy_lock() {
  DEPLOY_LOCK_FILE="${REPO_DIR}/.deploy.lock"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$DEPLOY_LOCK_FILE"
    if ! flock -n 9; then
      err "Another deploy is already in progress (lock held on ${DEPLOY_LOCK_FILE}); aborting"
      exit 1
    fi
    return 0
  fi

  if [[ "$(uname -s 2>/dev/null || true)" == "Linux" ]]; then
    err "Required command not found: flock"
    exit 1
  fi

  local lock_dir="${DEPLOY_LOCK_FILE}.d"
  if ! mkdir "$lock_dir" 2>/dev/null; then
    err "Another deploy is already in progress (lock held on ${lock_dir}); aborting"
    exit 1
  fi
  DEPLOY_LOCK_DIR="$lock_dir"
}

trap cleanup_temp_dirs EXIT

# Read only allowlisted keys from .env without executing shell code (no source/eval).
load_safe_env_defaults() {
  local file="$1"
  if [[ ! -f "$file" ]]; then
    return 0
  fi

  local line key val
  local dq_re='^"([^"]*)"$'
  local sq_re="^'([^']*)'\$"
  local brand_re='^[[:space:]]*(export[[:space:]]+)?PRINT_HUB_BRAND[[:space:]]*=(.*)$'
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#$'\xef\xbb\xbf'}"
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^[[:space:]]*$ ]] && continue
    if [[ "$line" =~ $brand_re ]]; then
      val="${BASH_REMATCH[2]}"
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      if [[ "$val" =~ $dq_re ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ $sq_re ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      ENV_FILE_BRAND_SET=1
      ENV_FILE_BRAND_VALUE="$val"
      continue
    fi
    if [[ "$line" =~ ^[[:space:]]*(LAPIN_SERIAL_IPC_PATH|LAPIN_SERIAL_DAEMON_URL|LAPIN_SERIAL_IPC_TOKEN|LAPIN_DB_PATH)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      # Trim surrounding whitespace and matching single/double quotes.
      val="${val#"${val%%[![:space:]]*}"}"
      val="${val%"${val##*[![:space:]]}"}"
      if [[ ( "$val" == \"*\" && "$val" == *\" ) || ( "$val" == \'*\' && "$val" == *\' ) ]]; then
        val="${val:1:${#val}-2}"
      fi
      if [[ -z "${!key:-}" ]]; then
        printf -v "$key" '%s' "$val"
      fi
    fi
  done < "$file"
}

resolve_and_export_brand() {
  local raw=""
  local is_set=0

  if [[ "$PROCESS_BRAND_SET" -eq 1 ]]; then
    is_set=1
    raw="$PROCESS_BRAND_VALUE"
    BRAND_SOURCE_LABEL="process environment"
  elif [[ "$ENV_FILE_BRAND_SET" -eq 1 ]]; then
    is_set=1
    raw="$ENV_FILE_BRAND_VALUE"
    BRAND_SOURCE_LABEL="$ENV_FILE"
  else
    BRAND_SOURCE_LABEL="default"
  fi

  if [[ "$is_set" -eq 0 ]]; then
    log "WARNING: PRINT_HUB_BRAND is not set (defaulting to 'seal'). Set PRINT_HUB_BRAND=lapin in ${ENV_FILE} for the LAPIN laboratory installation."
    export PRINT_HUB_BRAND="seal"
    return 0
  fi

  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  local normalized=""
  normalized="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]')"

  if [[ -z "$normalized" ]]; then
    err "Invalid PRINT_HUB_BRAND: empty value (from ${BRAND_SOURCE_LABEL}). Expected 'seal' or 'lapin', or unset PRINT_HUB_BRAND to use default 'seal'."
    return 1
  fi

  # Keep in sync with SUPPORTED_BRAND_IDS in packages/shared/src/brand.ts
  case "$normalized" in
    seal|lapin)
      export PRINT_HUB_BRAND="$normalized"
      return 0
      ;;
    *)
      if [[ "$raw" == *"#"* ]]; then
        err "Unknown PRINT_HUB_BRAND='${raw}' (from ${BRAND_SOURCE_LABEL}). Expected 'seal' or 'lapin' without inline '#' comments (systemd EnvironmentFile treats inline '#' as part of the value)."
      else
        err "Unknown PRINT_HUB_BRAND='${raw}' (from ${BRAND_SOURCE_LABEL}). Expected 'seal' or 'lapin'."
      fi
      return 1
      ;;
  esac
}

validate_loopback_url() {
  local url="$1"
  if [[ ! "$url" =~ ^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
    err "LAPIN_SERIAL_DAEMON_URL must target local loopback (127.0.0.1, localhost, or [::1])"
    return 1
  fi
  return 0
}

# Returns 0 ONLY when systemd proves lapin-serial-daemon.service is completely stopped
# (MainPID=0 and ActiveState is inactive or failed) and no explicit loopback URL was provided.
# Any ambiguity returns 1 so callers stay fail-closed and require live IPC confirmation.
is_serial_daemon_stopped() {
  if [[ -n "${LAPIN_SERIAL_DAEMON_URL:-}" ]]; then
    return 1
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    return 1
  fi

  local props=""
  if ! props="$(systemctl show -p LoadState -p ActiveState -p MainPID "$SERIAL_SERVICE" 2>/dev/null)"; then
    return 1
  fi

  local load_state=""
  local active_state=""
  local main_pid=""
  local line
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    case "$line" in
      LoadState=*)
        load_state="${line#LoadState=}"
        ;;
      ActiveState=*)
        active_state="${line#ActiveState=}"
        ;;
      MainPID=*)
        main_pid="${line#MainPID=}"
        ;;
    esac
  done <<< "$props"

  # Require LoadState=loaded so uninstalled/non-systemd units (`LoadState=not-found`,
  # which systemd still reports as ActiveState=inactive, MainPID=0) stay fail-closed.
  if [[ "$load_state" == "loaded" && "$main_pid" == "0" && ( "$active_state" == "inactive" || "$active_state" == "failed" ) ]]; then
    return 0
  fi
  return 1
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

ensure_serial_daemon_safe_to_restart() {
  if is_serial_daemon_stopped; then
    log "${SERIAL_SERVICE} is stopped (MainPID=0); skipping live IPC probe."
    return 0
  fi
  check_serial_daemon_safe_to_restart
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
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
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

write_commit_file() {
  local target_file="$1"
  local commit="$2"
  local label="$3"
  if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
    err "Refusing to record invalid commit hash in ${label}"
    return 1
  fi
  printf '%s\n' "$commit" > "${target_file}.tmp"
  mv "${target_file}.tmp" "$target_file"
}

read_commit_file() {
  local target_file="$1"
  if [[ ! -f "$target_file" ]]; then
    err "Rollback file not found: ${target_file}"
    return 1
  fi
  local raw=""
  IFS= read -r raw < "$target_file" || true
  raw="${raw%$'\r'}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [[ ! "$raw" =~ ^[0-9a-f]{40}$ ]]; then
    err "Invalid commit hash in ${target_file}"
    return 1
  fi
  if ! git cat-file -e "${raw}^{commit}" 2>/dev/null; then
    err "Rollback commit ${raw} does not exist in local git history"
    return 1
  fi
  printf '%s\n' "$raw"
}

record_last_good_commit() {
  local commit="$1"
  write_commit_file "${REPO_DIR}/.deploy-last-good" "$commit" ".deploy-last-good"
  log "Recorded rollback target ${commit} in .deploy-last-good"
}

record_current_good_commit() {
  local commit="$1"
  write_commit_file "${REPO_DIR}/.deploy-current-good" "$commit" ".deploy-current-good"
  log "Recorded verified healthy commit ${commit} in .deploy-current-good"
}

read_last_good_commit() {
  read_commit_file "${REPO_DIR}/.deploy-last-good"
}

read_current_good_commit_if_valid() {
  local current_good_file="${REPO_DIR}/.deploy-current-good"
  if [[ ! -f "$current_good_file" ]]; then
    return 0
  fi
  read_commit_file "$current_good_file" 2>/dev/null || true
}

backup_sqlite_before_migration() {
  local raw_db_path="${LAPIN_DB_PATH:-./data/lapin-hub.db}"
  local db_path="$raw_db_path"
  if [[ "$db_path" != /* ]]; then
    db_path="${REPO_DIR}/${db_path#./}"
  fi
  if [[ ! -f "$db_path" ]]; then
    return 0
  fi
  require_cmd node
  local timestamp backup_path
  timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_path="${db_path}.bak-${timestamp}"
  log "Detected SQLite migration changes; creating consistent backup at ${backup_path}..."
  LAPIN_BACKUP_SRC="$db_path" LAPIN_BACKUP_DST="$backup_path" node -e '
    const { DatabaseSync } = require("node:sqlite");
    const src = process.env.LAPIN_BACKUP_SRC;
    const dst = process.env.LAPIN_BACKUP_DST;
    const db = new DatabaseSync(src);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("VACUUM INTO " + "\x27" + dst.replace(/\x27/g, "\x27\x27") + "\x27");
    } finally {
      db.close();
    }
  '
  chmod 600 "$backup_path" 2>/dev/null || true
  log "SQLite backup created: ${backup_path}"
}

# Write the effective PRINT_HUB_BRAND into the staged web bundle so lapin-hub.service
# (via EnvironmentFile=-/opt/lapin-print-hub/apps/web/dist/.print-hub-brand.env)
# always starts with the exact brand compiled into apps/web/dist.
write_staged_brand_env() {
  local staging_dir="$1"
  local brand="$2"
  case "$brand" in
    seal|lapin)
      ;;
    *)
      err "Refusing to write invalid brand '${brand}' to staged brand env file"
      return 1
      ;;
  esac
  local target="${staging_dir}/.print-hub-brand.env"
  printf 'PRINT_HUB_BRAND=%s\n' "$brand" > "${target}.tmp"
  chmod 640 "${target}.tmp" 2>/dev/null || true
  mv "${target}.tmp" "$target"
}

# Build TypeScript workspaces and stage @lapin/web into a sibling temporary directory
# so apps/web/dist stays untouched until all fail-closed checks pass.
build_workspaces_with_staged_web() {
  local web_dir="${REPO_DIR}/apps/web"
  WEB_DIST_DIR="${web_dir}/dist"
  mkdir -p "$web_dir"

  log "Compiling TypeScript workspaces..."
  npm exec --no -- tsc -b

  WEB_STAGING_DIR="$(mktemp -d "${web_dir}/.dist-staging.XXXXXX")"
  local web_staging_rel
  web_staging_rel="$(basename "$WEB_STAGING_DIR")"

  log "Building @lapin/web into staging directory ${web_staging_rel}..."
  npm run build --workspace @lapin/web -- --outDir "$web_staging_rel" --emptyOutDir

  if [[ ! -f "${WEB_STAGING_DIR}/index.html" ]]; then
    err "Staged web build missing index.html at ${WEB_STAGING_DIR}; keeping existing ${WEB_DIST_DIR} untouched"
    return 1
  fi

  write_staged_brand_env "$WEB_STAGING_DIR" "$PRINT_HUB_BRAND"
}

# Atomically swaps the staged web build into apps/web/dist on the same filesystem.
promote_staged_web_dist() {
  local web_dir="${REPO_DIR}/apps/web"
  WEB_DIST_DIR="${web_dir}/dist"
  if [[ -z "$WEB_STAGING_DIR" || ! -f "${WEB_STAGING_DIR}/index.html" ]]; then
    err "No valid staged web build available to promote"
    return 1
  fi

  WEB_BACKUP_DIR="${web_dir}/.dist-prev.$$"
  rm -rf "$WEB_BACKUP_DIR"
  WEB_HAD_PRIOR_DIST=0

  if [[ -e "$WEB_DIST_DIR" || -L "$WEB_DIST_DIR" ]]; then
    WEB_HAD_PRIOR_DIST=1
    mv "$WEB_DIST_DIR" "$WEB_BACKUP_DIR"
  fi

  if [[ -e "$WEB_DIST_DIR" || -L "$WEB_DIST_DIR" ]]; then
    err "Destination ${WEB_DIST_DIR} still exists before promotion; aborting to avoid nested staging"
    return 1
  fi

  if ! mv "$WEB_STAGING_DIR" "$WEB_DIST_DIR"; then
    if [[ -e "$WEB_BACKUP_DIR" || -L "$WEB_BACKUP_DIR" ]]; then
      mv "$WEB_BACKUP_DIR" "$WEB_DIST_DIR" || true
      WEB_BACKUP_DIR=""
    fi
    err "Failed to swap staged web build into ${WEB_DIST_DIR}"
    return 1
  fi

  WEB_STAGING_DIR=""
  WEB_PROMOTED=1
  log "Atomically promoted staged web build to ${WEB_DIST_DIR}"
}

ss_owners_has_pid() {
  local owners="$1" target_pid="$2"
  [[ "$owners" == users:\(\(*\)\) ]] || return 1
  local body="${owners#users:(}"
  body="${body%)}"
  local prefix='("'
  local sep='),("'
  local entry="" entry_pid=""
  local pid_re='",pid=([1-9][0-9]*),fd=[0-9]+$'
  while [[ -n "$body" ]]; do
    if [[ "$body" == *"$sep"* ]]; then
      entry="${body%%"$sep"*}"
      body="${prefix}${body#*"$sep"}"
    else
      entry="${body%)}"
      body=""
    fi
    [[ "$entry" == "$prefix"* ]] || return 1
    if [[ "$entry" =~ $pid_re ]]; then
      entry_pid="${BASH_REMATCH[1]}"
      if [[ "$entry_pid" == "$target_pid" ]]; then
        return 0
      fi
    else
      return 1
    fi
  done
  return 1
}

# The deploy shell and --env-file need not describe the systemd service.
# Only probe a single TCP listener (or dual-stack 127.0.0.1 + ::1 on the same port)
# owned by this unit's current main process.
hub_health_target() {
  HUB_TARGET_VALUE=""
  HUB_TARGET_DIAG=""

  local pid="" listeners="" line="" state="" address="" owners=""
  local host="" norm_host="" port="" endpoint=""
  local ipv4_endpoint="" ipv6_endpoint="" other_endpoint="" matched_port=""
  local matched_count=0 listen_count=0 with_process_count=0 without_process_count=0

  if ! pid="$(systemctl show --property=MainPID --value "$HUB_SERVICE" 2>/dev/null)"; then
    HUB_TARGET_DIAG="failed to query MainPID of ${HUB_SERVICE} via systemctl"
    return 1
  fi
  pid="${pid%$'\r'}"
  if [[ "$pid" == "0" ]]; then
    HUB_TARGET_DIAG="${HUB_SERVICE} has MainPID=0 (service is not running or exited)"
    return 1
  fi
  if [[ ! "$pid" =~ ^[1-9][0-9]*$ ]]; then
    HUB_TARGET_DIAG="unexpected MainPID='${pid}' from systemctl for ${HUB_SERVICE}"
    return 1
  fi

  if ! listeners="$(ss -H -ltnp 2>/dev/null)"; then
    HUB_TARGET_DIAG="failed to inspect TCP listeners via 'ss -H -ltnp'"
    return 1
  fi

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -n "$line" ]] || continue
    state=""
    address=""
    owners=""
    read -r state _ _ address _ owners <<< "$line" || true
    [[ "$state" == "LISTEN" ]] || continue
    listen_count=$((listen_count + 1))

    if [[ "$owners" == users:\(* ]]; then
      with_process_count=$((with_process_count + 1))
    else
      without_process_count=$((without_process_count + 1))
      continue
    fi

    ss_owners_has_pid "$owners" "$pid" || continue

    host="${address%:*}"
    port="${address##*:}"
    if [[ "$host" == "$address" || ! "$port" =~ ^[1-9][0-9]{0,4}$ || "$port" -gt 65535 ]]; then
      HUB_TARGET_DIAG="invalid TCP listener address '${address}' for ${HUB_SERVICE} MainPID=${pid}"
      return 1
    fi

    case "$host" in
      '*'|0.0.0.0|127.0.0.1)
        norm_host="127.0.0.1"
        ;;
      '[::]'|'::'|'[::1]'|'::1')
        norm_host="[::1]"
        ;;
      *)
        if [[ "$host" =~ ^[0-9.]+$ || "$host" =~ ^\[[0-9a-fA-F:.]+\]$ ]]; then
          norm_host="$host"
        else
          HUB_TARGET_DIAG="unsupported TCP listener host '${host}' for ${HUB_SERVICE} MainPID=${pid}"
          return 1
        fi
        ;;
    esac

    if [[ -n "$matched_port" && "$port" != "$matched_port" ]]; then
      HUB_TARGET_DIAG="ambiguous TCP listeners for ${HUB_SERVICE} MainPID=${pid}: multiple ports (${matched_port}, ${port})"
      return 1
    fi
    matched_port="$port"
    matched_count=$((matched_count + 1))

    case "$norm_host" in
      127.0.0.1)
        if [[ -n "$ipv4_endpoint" ]]; then
          HUB_TARGET_DIAG="ambiguous TCP listeners for ${HUB_SERVICE} MainPID=${pid}: multiple IPv4 loopback listeners on port ${port}"
          return 1
        fi
        ipv4_endpoint="http://127.0.0.1:${port}"
        ;;
      '[::1]')
        if [[ -n "$ipv6_endpoint" ]]; then
          HUB_TARGET_DIAG="ambiguous TCP listeners for ${HUB_SERVICE} MainPID=${pid}: multiple IPv6 loopback listeners on port ${port}"
          return 1
        fi
        ipv6_endpoint="http://[::1]:${port}"
        ;;
      *)
        if [[ -n "$other_endpoint" ]]; then
          HUB_TARGET_DIAG="ambiguous TCP listeners for ${HUB_SERVICE} MainPID=${pid}: multiple incompatible listeners on port ${port}"
          return 1
        fi
        other_endpoint="http://${norm_host}:${port}"
        ;;
    esac
  done <<< "$listeners"

  if [[ "$matched_count" -eq 0 ]]; then
    if [[ "$listen_count" -eq 0 ]]; then
      HUB_TARGET_DIAG="no TCP LISTEN sockets reported by 'ss -H -ltnp' for ${HUB_SERVICE} MainPID=${pid}"
    elif [[ "$with_process_count" -eq 0 ]]; then
      HUB_TARGET_DIAG="no process info (users:...) in 'ss -H -ltnp' output (${listen_count} LISTEN socket(s) visible without owner metadata; possible permission issue: run deploy as the ${HUB_SERVICE} user)"
    elif [[ "$without_process_count" -gt 0 ]]; then
      HUB_TARGET_DIAG="no TCP listener matched ${HUB_SERVICE} MainPID=${pid} (${without_process_count} of ${listen_count} LISTEN socket(s) lacked process metadata; possible permission issue if deploy is not running as the ${HUB_SERVICE} user)"
    else
      HUB_TARGET_DIAG="no TCP listener owned by ${HUB_SERVICE} MainPID=${pid} (all ${listen_count} LISTEN socket(s) belong to other processes)"
    fi
    return 1
  elif [[ "$matched_count" -eq 1 ]]; then
    endpoint="${ipv4_endpoint:-${ipv6_endpoint:-${other_endpoint}}}"
  elif [[ "$matched_count" -eq 2 && -n "$ipv4_endpoint" && -n "$ipv6_endpoint" && -z "$other_endpoint" ]]; then
    endpoint="$ipv4_endpoint"
  else
    HUB_TARGET_DIAG="ambiguous TCP listeners for ${HUB_SERVICE} MainPID=${pid}: multiple incompatible addresses on port ${matched_port}"
    return 1
  fi

  HUB_TARGET_VALUE="${pid} ${endpoint}"
  return 0
}

# 0: healthy, 1: retry, 2: mismatched brand.
check_hub_health_once() {
  local url="$1/api/health" expected="$2"
  local response=""
  local curl_status=0
  response="$(curl --disable --globoff --noproxy "*" --silent --max-time 2 --output - --write-out $'\n%{http_code}' "$url" 2>/dev/null)" || curl_status=$?
  if [[ "$curl_status" -ne 0 ]]; then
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
    return 1
  fi

  local reported_brand=""
  local check_rc=0
  reported_brand="$(printf '%s' "$body" | EXPECTED_BRAND="$expected" ALLOW_MISSING_BRAND="${ROLLBACK}" node -e '
    const fs = require("node:fs");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(0, "utf8"));
    } catch {
      process.exit(1);
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || data.status !== "ok") {
      process.exit(1);
    }
    const expected = process.env.EXPECTED_BRAND || "";
    const allowMissing = process.env.ALLOW_MISSING_BRAND === "1";
    const validBrands = new Set(["seal", "lapin"]);
    const sanitize = (v) => String(v).replace(/[\r\n\x00-\x1f]/g, "").slice(0, 64);
    // A manually built or pre-profile bundle may not have a brand marker.
    if (!expected) {
      if (data.brand === undefined) {
        process.stdout.write("legacy");
        process.exit(0);
      }
      if (typeof data.brand !== "string" || !validBrands.has(data.brand)) {
        process.stdout.write(sanitize(data.brand));
        process.exit(2);
      }
      process.stdout.write(data.brand);
      process.exit(0);
    }
    if (data.brand === undefined) {
      if (allowMissing) {
        process.stdout.write("legacy");
        process.exit(0);
      }
      process.stdout.write("<missing>");
      process.exit(2);
    }
    if (typeof data.brand !== "string" || data.brand !== expected) {
      process.stdout.write(sanitize(data.brand));
      process.exit(2);
    }
    process.stdout.write(data.brand);
    process.exit(0);
  ')" || check_rc=$?

  if [[ "$check_rc" -eq 2 ]]; then
    HEALTH_MISMATCH_BRAND="$reported_brand"
    HEALTH_REPORTED_BRAND=""
    return 2
  fi
  if [[ "$check_rc" -ne 0 ]]; then
    HEALTH_REPORTED_BRAND=""
    return 1
  fi

  HEALTH_MISMATCH_BRAND=""
  HEALTH_REPORTED_BRAND="$reported_brand"
  return 0
}

# After restoring the directory, Fastify must register the old hashed paths
# again. Check HTML, entry JS, referenced CSS, and favicon (when present) via HTTP.
check_restored_web() {
  node -e '
    const root = process.argv[1];
    const get = async (file, method) => {
      const response = await fetch(root + file, {
        method, redirect: "error", signal: AbortSignal.timeout(3000),
      });
      if (response.status !== 200) throw Error(file + " HTTP " + response.status);
      return response;
    };
    const isSafeLocalPath = (p, extRe) =>
      typeof p === "string" &&
      p.startsWith("/") &&
      !p.startsWith("//") &&
      !p.includes("..") &&
      !p.includes("\\") &&
      extRe.test(p);
    async function verify() {
      const html = await (await get("/", "GET")).text();
      const scripts = new Set();
      for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
        const srcMatch = tag.match(/\bsrc=(?:"([^"]+)"|\x27([^\x27]+)\x27|([^\s>]+))/i);
        const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "";
        if (src) {
          if (!isSafeLocalPath(src, /^\/assets\/[\w.-]+\.js$/i)) {
            throw Error("Invalid web entry script: " + src);
          }
          scripts.add(src);
        }
      }
      if (scripts.size === 0) throw Error("Missing web entry script");
      for (const js of scripts) {
        await get(js, "HEAD");
      }
      const stylesheets = new Set();
      const favicons = new Set();
      for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
        const relMatch = tag.match(/\brel=(?:"([^"]+)"|\x27([^\x27]+)\x27|([^\s>]+))/i);
        const hrefMatch = tag.match(/\bhref=(?:"([^"]+)"|\x27([^\x27]+)\x27|([^\s>]+))/i);
        const rel = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "").toLowerCase();
        const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
        const relTokens = rel.split(/\s+/).filter(Boolean);
        if (relTokens.includes("stylesheet")) {
          if (!isSafeLocalPath(href, /^\/[\w./-]+\.css$/i)) {
            throw Error("Invalid web stylesheet reference: " + (href || "<missing>"));
          }
          stylesheets.add(href);
        }
        if (relTokens.includes("icon") && isSafeLocalPath(href, /^\/favicon\.(?:svg|png)$/i)) {
          favicons.add(href);
        }
      }
      for (const css of stylesheets) {
        await get(css, "HEAD");
      }
      for (const icon of favicons) {
        await get(icon, "HEAD");
      }
    }
    verify().catch(err => { console.error(err.message); process.exitCode = 1; });
  ' "$1"
}

wait_for_hub_health() {
  local expected="$1" mode="${2:-deploy}" target="" url="" rc=1 mismatch_count=0
  local attempt=0 last_diag="" web_err=""
  HEALTH_MISMATCH_BRAND=""
  HEALTH_REPORTED_BRAND=""
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    rc=1
    if hub_health_target; then
      target="$HUB_TARGET_VALUE"
      url="${target#* }"
      rc=0
      check_hub_health_once "$url" "$expected" || rc=$?
      if [[ "$rc" -eq 0 ]]; then
        if [[ "$mode" == "restore" ]]; then
          if ! web_err="$(check_restored_web "$url" 2>&1)"; then
            last_diag="restored web check failed at ${url}: ${web_err}"
            rc=1
          fi
        fi
        if [[ "$rc" -eq 0 ]]; then
          # Discard responses from a process that exited or changed while probing.
          if hub_health_target && [[ "$HUB_TARGET_VALUE" == "$target" ]]; then
            log "Health check passed: ${url}/api/health (brand=${HEALTH_REPORTED_BRAND:-${expected:-legacy}})"
            return 0
          fi
          if [[ -n "$HUB_TARGET_DIAG" ]]; then
            last_diag="listener verification after HTTP probe failed: ${HUB_TARGET_DIAG}"
          else
            last_diag="service MainPID or listener changed during health verification (before: ${target}; after: ${HUB_TARGET_VALUE})"
          fi
        fi
      elif [[ "$rc" -ne 2 ]]; then
        last_diag="health probe failed at ${url}/api/health"
      fi
    else
      last_diag="$HUB_TARGET_DIAG"
    fi
    if [[ "$rc" -eq 2 ]]; then
      mismatch_count=$((mismatch_count + 1))
      if [[ "$mismatch_count" -ge 2 ]]; then
        err "Brand mismatch after restart: lapin-hub reported brand='${HEALTH_MISMATCH_BRAND}' at ${url}/api/health, expected '${expected:-seal|lapin}'. Check the unit EnvironmentFile for .print-hub-brand.env and run 'sudo systemctl daemon-reload'."
        return 1
      fi
    else
      mismatch_count=0
    fi
    if [[ "$attempt" -lt 10 ]]; then
      sleep 1
    fi
  done

  if [[ -n "$last_diag" ]]; then
    err "Could not verify the listener and health of ${HUB_SERVICE} after 10 attempts (${last_diag})"
  else
    err "Could not verify the listener and health of ${HUB_SERVICE} after 10 attempts"
  fi
  return 1
}

reconcile_serial_daemon_after_build() {
  if [[ "$ROLLBACK" -eq 1 && "$RESTART_SERIAL_DAEMON" -eq 0 ]]; then
    if [[ "$SERIAL_DAEMON_CHANGED" -eq 1 ]]; then
      log "WARNING: Rollback differs in serial-daemon/shared files, but keeping ${SERIAL_SERVICE} untouched to protect active USB prints. Run --restart-serial-daemon --skip-git --skip-npm-ci after USB jobs finish if needed."
    else
      log "Keeping ${SERIAL_SERVICE} untouched during rollback."
    fi
    return 0
  fi

  if [[ "$RESTART_SERIAL_DAEMON" -eq 1 || "$SERIAL_DAEMON_CHANGED" -eq 1 ]]; then
    if is_serial_daemon_stopped; then
      if [[ "$RESTART_SERIAL_DAEMON" -eq 1 ]]; then
        log "${SERIAL_SERVICE} is stopped; starting it as requested..."
        sudo systemctl start "$SERIAL_SERVICE"
      else
        log "${SERIAL_SERVICE} is stopped (MainPID=0); leaving it stopped (pass --restart-serial-daemon to start it)."
      fi
    else
      # Atomically lock out new jobs and shut down cleanly via POST /v1/shutdown (no TOCTOU / no SIGKILL).
      log "Requesting atomic graceful shutdown of ${SERIAL_SERVICE} via POST /v1/shutdown..."
      request_serial_daemon_graceful_shutdown
      log "Starting updated ${SERIAL_SERVICE}..."
      sudo systemctl start "$SERIAL_SERVICE"
    fi
  else
    log "Keeping ${SERIAL_SERVICE} untouched (active USB prints stay uninterrupted)"
  fi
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
      --rollback)
        ROLLBACK=1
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

  if [[ "$ROLLBACK" -eq 1 && "$CHECK_DAEMON_ONLY" -eq 1 ]]; then
    err "--rollback cannot be combined with --check-daemon-only"
    exit 2
  fi
  if [[ "$ROLLBACK" -eq 1 && "$SKIP_GIT" -eq 1 ]]; then
    err "--rollback cannot be combined with --skip-git"
    exit 2
  fi

  if [[ -n "${PRINT_HUB_BRAND+x}" ]]; then
    PROCESS_BRAND_SET=1
    PROCESS_BRAND_VALUE="${PRINT_HUB_BRAND}"
  fi

  if [[ -z "$ENV_FILE" ]]; then
    ENV_FILE="${REPO_DIR}/.env"
  fi

  load_safe_env_defaults "$ENV_FILE"

  if [[ "$CHECK_DAEMON_ONLY" -eq 1 ]]; then
    if ensure_serial_daemon_safe_to_restart; then
      exit 0
    fi
    exit 1
  fi

  require_cmd ss
  require_cmd curl
  require_cmd node
  resolve_and_export_brand
  log "Installation brand profile: ${PRINT_HUB_BRAND} (source: ${BRAND_SOURCE_LABEL})"

  if [[ ! -d "$REPO_DIR" ]]; then
    err "Repository directory does not exist: ${REPO_DIR}"
    exit 1
  fi

  cd "$REPO_DIR" || exit 1
  acquire_deploy_lock
  check_env_permissions "$ENV_FILE"

  # Fail fast before modifying the repository if serial-daemon restart was explicitly requested.
  if [[ "$RESTART_SERIAL_DAEMON" -eq 1 ]]; then
    log "Pre-checking ${SERIAL_SERVICE} before deploy..."
    ensure_serial_daemon_safe_to_restart
  fi

  if [[ "$ROLLBACK" -eq 1 ]]; then
    require_cmd git
    if [[ -n "$(git status --porcelain -- ':(exclude).deploy-last-good' ':(exclude).deploy-last-good.tmp' ':(exclude).deploy-current-good' ':(exclude).deploy-current-good.tmp' ':(exclude).deploy.lock' ':(exclude).deploy.lock.d')" ]]; then
      err "Working tree has uncommitted changes; aborting rollback"
      exit 1
    fi

    local current_head target_commit
    current_head="$(git rev-parse HEAD)"
    target_commit="$(read_last_good_commit)"

    if [[ -n "$(git diff --name-only "$current_head" "$target_commit" -- apps/serial-daemon packages/shared package-lock.json)" ]]; then
      SERIAL_DAEMON_CHANGED=1
    fi

    log "Rolling back working tree from ${current_head} to ${target_commit} (detached HEAD)..."
    git checkout --detach --quiet "$target_commit"
  elif [[ "$SKIP_GIT" -eq 0 ]]; then
    require_cmd git
    if [[ -n "$(git status --porcelain -- ':(exclude).deploy-last-good' ':(exclude).deploy-last-good.tmp' ':(exclude).deploy-current-good' ':(exclude).deploy-current-good.tmp' ':(exclude).deploy.lock' ':(exclude).deploy.lock.d')" ]]; then
      err "Working tree has uncommitted changes; aborting deploy"
      exit 1
    fi

    local current_branch
    current_branch="$(git rev-parse --abbrev-ref HEAD)"
    if [[ "$current_branch" == "HEAD" ]]; then
      err "Repository is in detached HEAD state (possibly after --rollback). Run 'git checkout main' before deploying again."
      exit 1
    fi

    local prev_head new_head upstream_ref remote_head current_good
    local recorded_last_good=0
    prev_head="$(git rev-parse HEAD)"
    current_good="$(read_current_good_commit_if_valid)"

    # Inspect incoming daemon/shared/lockfile changes BEFORE pulling or modifying node_modules.
    if upstream_ref="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)"; then
      log "Fetching latest commits from ${upstream_ref}..."
      git fetch --quiet
      remote_head="$(git rev-parse "$upstream_ref")"
      if [[ -n "$(git diff --name-only "$prev_head" "$upstream_ref" -- apps/serial-daemon packages/shared package-lock.json)" ]]; then
        SERIAL_DAEMON_CHANGED=1
        log "Incoming changes affect serial-daemon/shared/dependencies; checking ${SERIAL_SERVICE} safety before pull..."
        ensure_serial_daemon_safe_to_restart
      fi
      # A healthy process before restart may still serve an older build than HEAD.
      # Only promote a commit verified after restart, even on a legacy installation.
      if [[ -n "$current_good" && "$remote_head" != "$current_good" ]]; then
        record_last_good_commit "$current_good"
        recorded_last_good=1
      fi
    fi

    log "Pulling latest commits (fast-forward only)..."
    git pull --ff-only
    new_head="$(git rev-parse HEAD)"

    if [[ "$prev_head" != "$new_head" ]]; then
      if [[ "$recorded_last_good" -eq 0 && -n "$current_good" && "$new_head" != "$current_good" ]]; then
        record_last_good_commit "$current_good"
      fi
      if [[ "$SERIAL_DAEMON_CHANGED" -eq 0 ]]; then
        if [[ -n "$(git diff --name-only "$prev_head" "$new_head" -- apps/serial-daemon packages/shared package-lock.json)" ]]; then
          SERIAL_DAEMON_CHANGED=1
          log "Detected changes under apps/serial-daemon/packages/shared; checking ${SERIAL_SERVICE} safety..."
          ensure_serial_daemon_safe_to_restart
        fi
      fi
      if [[ -n "$(git diff --name-only "$prev_head" "$new_head" -- apps/hub/src/db/migrations)" ]]; then
        backup_sqlite_before_migration
      fi
    fi
  elif command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    local skip_git_head current_good_skip
    skip_git_head="$(git rev-parse HEAD)"
    current_good_skip="$(read_current_good_commit_if_valid)"
    if [[ -n "$current_good_skip" && "$skip_git_head" != "$current_good_skip" ]]; then
      record_last_good_commit "$current_good_skip"
    fi
  fi

  require_cmd npm
  if [[ "$SKIP_NPM_CI" -eq 0 ]]; then
    log "Installing workspace dependencies with npm ci..."
    npm ci --no-audit --no-fund
  fi

  build_workspaces_with_staged_web

  require_cmd systemctl
  reconcile_serial_daemon_after_build

  # Promote staged web build only after serial-daemon checks/shutdown succeed (prevents SPA/API skew).
  promote_staged_web_dist

  log "Restarting ${HUB_SERVICE}..."
  sudo systemctl restart "$HUB_SERVICE"

  if ! wait_for_hub_health "$PRINT_HUB_BRAND"; then
    restore_web_dist_backup || true
    if [[ "$ROLLBACK" -eq 0 ]]; then
      if [[ -f "${REPO_DIR}/.deploy-last-good" ]]; then
        err "Health check failed after restart. Automatic recovery only restores the web bundle; compiled Hub code remains on the new version. Roll back without touching active USB prints via: ./scripts/deploy-pi.sh --rollback"
      else
        err "Health check failed after restart. No verified previous release is recorded in .deploy-last-good; manual intervention is required to recover the service."
      fi
    fi
    exit 1
  fi

  DEPLOY_VERIFIED=1

  # Record the currently running commit as verified healthy ONLY AFTER wait_for_hub_health passes.
  if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    local deployed_head
    deployed_head="$(git rev-parse HEAD)"
    record_current_good_commit "$deployed_head"
  fi

  if [[ -n "$WEB_BACKUP_DIR" && -d "$WEB_BACKUP_DIR" ]]; then
    rm -rf "$WEB_BACKUP_DIR"
    WEB_BACKUP_DIR=""
  fi

  if [[ "$ROLLBACK" -eq 1 ]]; then
    log "Rollback finished cleanly. After fixing main, switch back with: git checkout main && ./scripts/deploy-pi.sh"
  else
    log "Deploy finished cleanly."
  fi
}

main "$@"
