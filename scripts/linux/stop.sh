#!/usr/bin/env bash
# Gracefully stop ai-gateway and cli-bridge processes managed under .run/*.pid.
# Sends SIGTERM and waits for graceful drain (UsageQueue flush) before SIGKILL fallback.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "${SCRIPT_DIR}/_common.sh"

TIMEOUT_SEC=15
STOP_GATEWAY="true"
STOP_BRIDGE="true"

usage() {
  cat <<'EOF'
Usage: ./scripts/linux/stop.sh [OPTIONS]

Options:
  --timeout <sec>   Seconds to wait for graceful SIGTERM drain before SIGKILL (default: 15)
  --only-gateway    Stop only ai-gateway
  --only-bridge     Stop only cli-bridge
  -h, --help        Show this help message
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --timeout)
      if (( $# < 2 )) || [[ ! "$2" =~ ^[0-9]+$ ]]; then
        log_error "--timeout requires a non-negative integer (seconds)."
        exit 1
      fi
      TIMEOUT_SEC="$2"
      shift 2
      ;;
    --only-gateway)
      STOP_BRIDGE="false"
      shift
      ;;
    --only-bridge)
      STOP_GATEWAY="false"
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

stop_service() {
  local name="$1"
  local pid_file="${RUN_DIR}/${name}.pid"

  if [[ ! -f "$pid_file" ]]; then
    log_info "${name} is not running (no PID file)."
    return 0
  fi

  local pid
  pid="$(tr -d '[:space:]' < "$pid_file")"
  if ! is_pid_running "$pid"; then
    log_info "${name} is not running (removing stale PID file for PID ${pid:-unknown})."
    rm -f "$pid_file"
    return 0
  fi

  log_info "Stopping ${name} (PID ${pid}) with SIGTERM (waiting up to ${TIMEOUT_SEC}s for graceful drain)..."
  kill -TERM "$pid" 2>/dev/null || true

  local waited=0
  local max_ticks=$((TIMEOUT_SEC * 4))
  while is_pid_running "$pid" && (( waited < max_ticks )); do
    sleep_short
    waited=$((waited + 1))
  done

  if is_pid_running "$pid"; then
    log_warn "${name} (PID ${pid}) did not exit after ${TIMEOUT_SEC}s; sending SIGKILL."
    kill -KILL "$pid" 2>/dev/null || true
    sleep_short
  fi

  rm -f "$pid_file"
  log_ok "${name} stopped."
}

if [[ "$STOP_BRIDGE" == "true" ]]; then
  stop_service "cli-bridge"
fi

if [[ "$STOP_GATEWAY" == "true" ]]; then
  stop_service "ai-gateway"
fi
