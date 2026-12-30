#!/usr/bin/env bash
# Start ai-gateway (8787) and cli-bridge (8790) in background without systemd.
# Writes PIDs to .run/*.pid and logs to .run/logs/*.log.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "${SCRIPT_DIR}/_common.sh"

START_GATEWAY="true"
START_BRIDGE="true"

usage() {
  cat <<'EOF'
Usage: ./scripts/linux/start.sh [OPTIONS]

Options:
  --no-bridge     Start only ai-gateway (skip cli-bridge sidecar)
  --only-bridge   Start only cli-bridge sidecar (useful with Dockerized ai-gateway)
  -h, --help      Show this help message
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --no-bridge)
      if [[ "$START_GATEWAY" != "true" ]]; then
        log_error "--no-bridge and --only-bridge are mutually exclusive."
        exit 1
      fi
      START_BRIDGE="false"
      shift
      ;;
    --only-bridge)
      if [[ "$START_BRIDGE" != "true" ]]; then
        log_error "--no-bridge and --only-bridge are mutually exclusive."
        exit 1
      fi
      START_GATEWAY="false"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_error "Unknown option: $1"
      usage >&2
      exit 1
      ;;
  esac
done

check_node_version
load_dotenv_file "$ENV_FILE"

if [[ "$START_GATEWAY" == "true" && ! -f "${REPO_ROOT}/dist/index.js" ]]; then
  log_error "Missing ${REPO_ROOT}/dist/index.js. Run './scripts/linux/install.sh' or 'pnpm build' first."
  exit 1
fi

if [[ "$START_BRIDGE" == "true" && ! -f "${REPO_ROOT}/packages/cli-bridge/dist/index.js" ]]; then
  log_error "Missing ${REPO_ROOT}/packages/cli-bridge/dist/index.js. Run './scripts/linux/install.sh' or 'pnpm build' first."
  exit 1
fi

(
  umask 077
  mkdir -p "$RUN_DIR" "$LOG_DIR" "${REPO_ROOT}/data"
)
chmod 700 "$RUN_DIR" "$LOG_DIR" 2>/dev/null || true

start_service() {
  local name="$1"
  local entrypoint="$2"
  local health_url="$3"
  local extra_path="${4:-}"

  local pid_file="${RUN_DIR}/${name}.pid"
  local log_file="${LOG_DIR}/${name}.log"

  if [[ -f "$pid_file" ]]; then
    local existing_pid
    existing_pid="$(tr -d '[:space:]' < "$pid_file")"
    if is_pid_running "$existing_pid"; then
      log_info "${name} is already running (PID ${existing_pid})."
      return 0
    fi
    rm -f "$pid_file"
  fi

  log_info "Starting ${name}..."
  (
    umask 077
    cd "$REPO_ROOT"
    export NODE_ENV="${NODE_ENV:-production}"
    if [[ -n "$extra_path" ]]; then
      export PATH="$extra_path"
    fi
    nohup "$NODE_BIN" "$entrypoint" >> "$log_file" 2>&1 < /dev/null &
    printf '%s\n' "$!" > "$pid_file"
  )

  local pid
  pid="$(tr -d '[:space:]' < "$pid_file")"

  # Poll up to 10 wall-clock seconds for /healthz while confirming process stays alive.
  local deadline=$((SECONDS + 10))
  while (( SECONDS < deadline )); do
    if ! is_pid_running "$pid"; then
      log_error "${name} exited prematurely. Recent logs (${log_file}):"
      tail -n 30 "$log_file" >&2 || true
      rm -f "$pid_file"
      return 1
    fi
    if http_health_check "$health_url"; then
      log_ok "${name} started (PID ${pid}) — healthy at ${health_url}"
      return 0
    fi
    sleep_short
  done

  if is_pid_running "$pid"; then
    log_warn "${name} started (PID ${pid}), but ${health_url} did not respond within timeout. Check ${log_file}."
    return 0
  fi

  log_error "${name} failed to start. Check ${log_file}."
  rm -f "$pid_file"
  return 1
}

GW_PORT="${PORT:-8787}"
GW_HOST="$(normalize_probe_host "${HOST:-127.0.0.1}")"
BRIDGE_PORT="${CLI_BRIDGE_PORT:-8790}"
BRIDGE_HOST="$(normalize_probe_host "${CLI_BRIDGE_HOST:-127.0.0.1}")"

if [[ "$START_GATEWAY" == "true" ]]; then
  start_service "ai-gateway" "${REPO_ROOT}/dist/index.js" "http://${GW_HOST}:${GW_PORT}/healthz"
fi

if [[ "$START_BRIDGE" == "true" ]]; then
  BRIDGE_HOME="${HOME:-/root}"
  BRIDGE_PATH="$(build_bridge_path "$BRIDGE_HOME" "$NODE_BIN_DIR")"
  start_service \
    "cli-bridge" \
    "${REPO_ROOT}/packages/cli-bridge/dist/index.js" \
    "http://${BRIDGE_HOST}:${BRIDGE_PORT}/healthz" \
    "$BRIDGE_PATH"
fi

log_info "Logs: ${LOG_DIR}/"
if [[ "$START_GATEWAY" == "true" ]]; then
  log_info "Web UI: http://${GW_HOST}:${GW_PORT}/ui/"
fi
