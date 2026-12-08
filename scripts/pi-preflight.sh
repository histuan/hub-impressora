#!/usr/bin/env bash
# Objective post-install / post-deploy preflight check for Raspberry Pi 4 (LAPIN Print Hub).
# Verifies .env permissions (600), real write access in data/ and data/gcodes/,
# dialout/video group membership, systemd service health, serial-daemon IPC socket,
# Hub /api/health endpoint, and ss -tlnp port exposure (blocking eth0/0.0.0.0 leaks).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE=""
SERVICE_USER=""
ALLOW_EXPOSED_PORT=0
HUB_SERVICE="lapin-hub.service"
SERIAL_SERVICE="lapin-serial-daemon.service"
DEFAULT_IPC_PATH="/run/lapin-serial-daemon/ipc.sock"

PASS_COUNT=0
WARN_COUNT=0
FAIL_COUNT=0

usage() {
  cat <<'EOF'
Usage: scripts/pi-preflight.sh [options]

Options:
  --repo-dir <path>         Repository directory (default: parent of scripts/)
  --env-file <path>         Path to .env file (default: <repo-dir>/.env)
  --service-user <user>     Linux user running the services (default: histuan if root, else current user)
  --allow-exposed-port      Downgrade non-loopback Hub port binding from FAIL to WARN
                            (use only when an explicit firewall restricts port 3000 off eth0)
  -h, --help                Show this help message
EOF
}

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[preflight] PASS: %s\n' "$*"
}

warn() {
  WARN_COUNT=$((WARN_COUNT + 1))
  printf '[preflight] WARN: %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[preflight] FAIL: %s\n' "$*" >&2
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
    if [[ "$line" =~ ^[[:space:]]*(LAPIN_HUB_HOST|LAPIN_HUB_PORT|LAPIN_DB_PATH|LAPIN_GCODE_DIR|LAPIN_SERIAL_IPC_PATH|LAPIN_SERIAL_DAEMON_URL|LAPIN_SERIAL_IPC_TOKEN|LAPIN_COOKIE_SECURE)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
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

resolve_repo_path() {
  local raw="$1"
  if [[ "$raw" == /* ]]; then
    printf '%s\n' "$raw"
  else
    printf '%s/%s\n' "$REPO_DIR" "${raw#./}"
  fi
}

resolve_health_host() {
  local host="${LAPIN_HUB_HOST:-127.0.0.1}"
  case "$host" in
    ""|"0.0.0.0"|"::"|"[::]"|"localhost"|"127.0.0.1"|"::1"|"[::1]")
      printf '127.0.0.1\n'
      ;;
    *)
      if [[ "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        printf '%s\n' "$host"
      else
        printf '127.0.0.1\n'
      fi
      ;;
  esac
}

check_env_file() {
  if [[ ! -f "$ENV_FILE" ]]; then
    fail "Environment file not found: ${ENV_FILE}"
    return
  fi

  if ! command -v stat >/dev/null 2>&1; then
    fail "Required command not found: stat (cannot verify ${ENV_FILE} permissions)"
    return
  fi

  local perms=""
  perms="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
  perms="${perms%$'\r'}"
  if [[ "$perms" == "600" || "$perms" == "400" ]]; then
    pass "${ENV_FILE} exists with restricted permissions (${perms})"
  else
    fail "${ENV_FILE} permissions are '${perms:-unknown}'; expected 600 (run: chmod 600 ${ENV_FILE})"
  fi

  local cookie_secure="${LAPIN_COOKIE_SECURE:-false}"
  if [[ "$cookie_secure" != "true" && "$cookie_secure" != "1" ]]; then
    warn "LAPIN_COOKIE_SECURE is '${cookie_secure}' (set LAPIN_COOKIE_SECURE=true before exposing via Tailscale Serve or Funnel)"
  fi
}

probe_writable_dir() {
  local label="$1"
  local dir="$2"
  if [[ ! -d "$dir" ]]; then
    fail "${label} directory missing: ${dir} (run: sudo systemd-tmpfiles --create /etc/tmpfiles.d/lapin-print-hub.conf)"
    return
  fi

  local probe=""
  if ! probe="$(mktemp "${dir}/.lapin-preflight.XXXXXX" 2>/dev/null)"; then
    fail "${label} directory is not writable: ${dir}"
    return
  fi
  rm -f "$probe"
  pass "${label} directory is writable: ${dir}"
}

check_data_directories() {
  local db_path gcode_dir data_dir
  db_path="$(resolve_repo_path "${LAPIN_DB_PATH:-./data/lapin-hub.db}")"
  data_dir="$(dirname "$db_path")"
  gcode_dir="$(resolve_repo_path "${LAPIN_GCODE_DIR:-./data/gcodes}")"

  probe_writable_dir "Data" "$data_dir"
  probe_writable_dir "G-code storage" "$gcode_dir"

  if [[ "$REPO_DIR" == "/opt/lapin-print-hub" && ! -f "/etc/tmpfiles.d/lapin-print-hub.conf" ]]; then
    warn "/etc/tmpfiles.d/lapin-print-hub.conf not installed; directories may fail ProtectSystem=strict after reboot"
  fi
}

check_user_groups() {
  if ! command -v id >/dev/null 2>&1; then
    fail "Required command not found: id"
    return
  fi

  local target_user="$SERVICE_USER"
  if [[ -z "$target_user" ]]; then
    local uid=""
    uid="$(id -u 2>/dev/null || true)"
    if [[ "$uid" == "0" ]] && id histuan >/dev/null 2>&1; then
      target_user="histuan"
    else
      target_user="$(id -un 2>/dev/null || true)"
    fi
  fi

  local groups_output=""
  if [[ -n "$target_user" ]]; then
    groups_output="$(id -nG "$target_user" 2>/dev/null || true)"
  else
    groups_output="$(id -nG 2>/dev/null || true)"
  fi
  groups_output="${groups_output%$'\r'}"

  if [[ -z "$groups_output" ]]; then
    fail "Could not read Linux groups for user '${target_user:-current}'"
    return
  fi

  local padded=" ${groups_output} "
  if [[ "$padded" == *" dialout "* ]]; then
    pass "User '${target_user:-current}' belongs to dialout group (USB serial access)"
  else
    fail "User '${target_user:-current}' is missing dialout group (run: sudo usermod -aG dialout,video ${target_user:-histuan})"
  fi

  if [[ "$padded" == *" video "* ]]; then
    pass "User '${target_user:-current}' belongs to video group (USB webcam / uStreamer access)"
  else
    fail "User '${target_user:-current}' is missing video group (run: sudo usermod -aG dialout,video ${target_user:-histuan})"
  fi
}

check_systemd_services() {
  if ! command -v systemctl >/dev/null 2>&1; then
    fail "Required command not found: systemctl"
    return
  fi

  if systemctl is-active --quiet "$HUB_SERVICE"; then
    pass "${HUB_SERVICE} is active"
  else
    fail "${HUB_SERVICE} is not active"
  fi

  if systemctl is-active --quiet "$SERIAL_SERVICE"; then
    pass "${SERIAL_SERVICE} is active"
  else
    fail "${SERIAL_SERVICE} is not active"
  fi
}

check_serial_ipc() {
  if ! command -v curl >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
    fail "Required commands curl and node are needed for serial-daemon IPC check"
    return
  fi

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
  local sock_perms=""
  if [[ -n "$ipc_path" ]]; then
    if [[ ! -S "$ipc_path" ]]; then
      fail "Serial daemon UNIX socket not found or not a socket: ${ipc_path}"
      return
    fi
    if command -v stat >/dev/null 2>&1; then
      sock_perms="$(stat -c '%a' "$ipc_path" 2>/dev/null || true)"
      sock_perms="${sock_perms%$'\r'}"
      if [[ "$sock_perms" != "600" ]]; then
        fail "Serial daemon UNIX socket ${ipc_path} has permissions '${sock_perms:-unknown}'; expected 600"
        return
      fi
    fi
    curl_args+=(--unix-socket "$ipc_path")
    target_url="http://localhost/v1/status"
  elif [[ -n "$daemon_url" ]]; then
    if [[ ! "$daemon_url" =~ ^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/.*)?$ ]]; then
      fail "LAPIN_SERIAL_DAEMON_URL must target local loopback (127.0.0.1, localhost, or [::1])"
      return
    fi
    target_url="${daemon_url%/}/v1/status"
  else
    ipc_path="$DEFAULT_IPC_PATH"
    if [[ ! -S "$ipc_path" ]]; then
      fail "Serial daemon UNIX socket not found: ${ipc_path}"
      return
    fi
    if command -v stat >/dev/null 2>&1; then
      sock_perms="$(stat -c '%a' "$ipc_path" 2>/dev/null || true)"
      sock_perms="${sock_perms%$'\r'}"
      if [[ "$sock_perms" != "600" ]]; then
        fail "Serial daemon UNIX socket ${ipc_path} has permissions '${sock_perms:-unknown}'; expected 600"
        return
      fi
    fi
    curl_args+=(--unix-socket "$ipc_path")
    target_url="http://localhost/v1/status"
  fi

  local response=""
  local curl_status=0
  if [[ -n "$ipc_token" ]]; then
    local header_cfg=""
    header_cfg="$(IPC_TOKEN="$ipc_token" node -e 'process.stdout.write("header = " + JSON.stringify("X-Lapin-Ipc-Token: " + process.env.IPC_TOKEN) + "\n")')"
    response="$(printf '%s' "$header_cfg" | curl "${curl_args[@]}" --config - "$target_url")" || curl_status=$?
  else
    response="$(curl "${curl_args[@]}" "$target_url")" || curl_status=$?
  fi

  if [[ "$curl_status" -ne 0 ]]; then
    fail "Failed to reach serial daemon /v1/status (curl exit ${curl_status})"
    return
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
    fail "Serial daemon /v1/status returned HTTP ${http_code} (expected 200)"
    return
  fi

  if printf '%s' "$body" | node -e '
    const fs = require("node:fs");
    let data;
    try { data = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
    if (!data || typeof data !== "object" || data.ok !== true || typeof data.hasActiveJobs !== "boolean") {
      process.exit(1);
    }
  '; then
    pass "Serial daemon IPC responded HTTP 200 (ok=true)"
  else
    fail "Serial daemon /v1/status returned unexpected JSON payload"
  fi
}

check_hub_health() {
  if ! command -v curl >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
    fail "Required commands curl and node are needed for /api/health check"
    return
  fi

  local port="${LAPIN_HUB_PORT:-3000}"
  local host
  host="$(resolve_health_host)"
  local url="http://${host}:${port}/api/health"

  local response=""
  local curl_status=0
  response="$(curl --silent --show-error --max-time 3 --connect-timeout 2 --output - --write-out $'\n%{http_code}' "$url")" || curl_status=$?

  if [[ "$curl_status" -ne 0 ]]; then
    fail "Hub health endpoint unreachable at ${url} (curl exit ${curl_status})"
    return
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
    fail "Hub /api/health returned HTTP ${http_code} (expected 200)"
    return
  fi

  if printf '%s' "$body" | node -e '
    const fs = require("node:fs");
    let data;
    try { data = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(1); }
    if (!data || typeof data !== "object" || data.status !== "ok") {
      process.exit(1);
    }
  '; then
    pass "Hub /api/health responded HTTP 200 (status=ok) at ${url}"
  else
    fail "Hub /api/health returned unexpected JSON payload"
  fi
}

check_listening_ports() {
  if ! command -v ss >/dev/null 2>&1; then
    fail "Required command not found: ss (cannot audit exposed TCP ports)"
    return
  fi
  if ! command -v node >/dev/null 2>&1; then
    fail "Required command not found: node (cannot parse ss -tlnp output)"
    return
  fi

  local ss_output=""
  if ! ss_output="$(ss -tlnp 2>/dev/null)"; then
    fail "Failed to execute ss -tlnp"
    return
  fi

  local hub_port="${LAPIN_HUB_PORT:-3000}"
  local audit_lines=""
  audit_lines="$(printf '%s\n' "$ss_output" | LAPIN_AUDIT_HUB_PORT="$hub_port" LAPIN_ALLOW_EXPOSED="$ALLOW_EXPOSED_PORT" node -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(0, "utf8");
    const hubPort = process.env.LAPIN_AUDIT_HUB_PORT || "3000";
    const allowExposed = process.env.LAPIN_ALLOW_EXPOSED === "1";

    const isLoopback = (host) => {
      const clean = host.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
      return clean === "127.0.0.1" || clean === "::1" || clean === "::ffff:127.0.0.1";
    };

    const hubListeners = [];
    const internalExposed = [];

    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.startsWith("LISTEN")) continue;
      const cols = line.split(/\s+/);
      if (cols.length < 4) continue;
      const localAddr = cols[3];
      const proc = cols.slice(5).join(" ");
      const lastColon = localAddr.lastIndexOf(":");
      if (lastColon <= 0) continue;
      const host = localAddr.slice(0, lastColon);
      const port = localAddr.slice(lastColon + 1);

      if (port === hubPort) {
        hubListeners.push({ localAddr, host, loopback: isLoopback(host), proc });
      }
      if ((/ustreamer|serial-daemon/i.test(proc) || port === "8081") && !isLoopback(host)) {
        internalExposed.push({ localAddr, proc });
      }
    }

    if (hubListeners.length === 0) {
      console.log("FAIL|Hub TCP port " + hubPort + " is not listening in ss -tlnp");
    } else {
      const exposedHub = hubListeners.filter((entry) => !entry.loopback);
      if (exposedHub.length > 0) {
        const list = exposedHub.map((e) => e.localAddr).join(", ");
        if (allowExposed) {
          console.log("WARN|Hub TCP port " + hubPort + " is bound to non-loopback (" + list + "); ensure firewall blocks eth0");
        } else {
          console.log("FAIL|Hub TCP port " + hubPort + " is exposed on non-loopback (" + list + "); set LAPIN_HUB_HOST=127.0.0.1 and use tailscale serve --bg " + hubPort);
        }
      } else {
        const list = hubListeners.map((e) => e.localAddr).join(", ");
        console.log("PASS|Hub TCP port " + hubPort + " is isolated on loopback (" + list + ")");
      }
    }

    if (internalExposed.length > 0) {
      const list = internalExposed.map((e) => e.localAddr + (e.proc ? " " + e.proc : "")).join(", ");
      console.log("FAIL|Internal webcam/IPC service exposed on non-loopback address: " + list);
    } else {
      console.log("PASS|No uStreamer or serial-daemon TCP socket exposed on non-loopback interfaces");
    }
  ')"

  local line level msg
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "$line" ]] && continue
    level="${line%%|*}"
    msg="${line#*|}"
    case "$level" in
      PASS) pass "$msg" ;;
      WARN) warn "$msg" ;;
      FAIL) fail "$msg" ;;
    esac
  done <<< "$audit_lines"
}

main() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --repo-dir)
        if [[ $# -lt 2 ]]; then
          fail "--repo-dir requires a value"
          exit 2
        fi
        REPO_DIR="$2"
        shift 2
        ;;
      --env-file)
        if [[ $# -lt 2 ]]; then
          fail "--env-file requires a value"
          exit 2
        fi
        ENV_FILE="$2"
        shift 2
        ;;
      --service-user)
        if [[ $# -lt 2 ]]; then
          fail "--service-user requires a value"
          exit 2
        fi
        SERVICE_USER="$2"
        shift 2
        ;;
      --allow-exposed-port)
        ALLOW_EXPOSED_PORT=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        fail "Unknown option: $1"
        usage >&2
        exit 2
        ;;
    esac
  done

  if [[ -z "$ENV_FILE" ]]; then
    ENV_FILE="${REPO_DIR}/.env"
  fi

  load_safe_env_defaults "$ENV_FILE"

  check_env_file
  check_data_directories
  check_user_groups
  check_systemd_services
  check_serial_ipc
  check_hub_health
  check_listening_ports

  printf '[preflight] Summary: %d passed, %d warnings, %d failed\n' "$PASS_COUNT" "$WARN_COUNT" "$FAIL_COUNT"
  if [[ "$FAIL_COUNT" -gt 0 ]]; then
    exit 1
  fi
  exit 0
}

main "$@"
