#!/usr/bin/env bash
# Check ai-gateway (8787) and cli-bridge (8790) process state and /healthz endpoints.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "${SCRIPT_DIR}/_common.sh"

usage() {
  cat <<'EOF'
Usage: ./scripts/linux/status.sh

Inspects systemd (system/user) or .run/*.pid process status and probes /healthz
for both ai-gateway and cli-bridge.
EOF
}

if (( $# > 0 )); then
  case "$1" in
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
fi

load_dotenv_file "$ENV_FILE"

GW_PORT="${PORT:-8787}"
GW_HOST="$(normalize_probe_host "${HOST:-127.0.0.1}")"
BRIDGE_PORT="${CLI_BRIDGE_PORT:-8790}"
BRIDGE_HOST="$(normalize_probe_host "${CLI_BRIDGE_HOST:-127.0.0.1}")"

inspect_service() {
  local name="$1"
  local health_url="$2"
  local required="$3"

  local mode="stopped"
  local pid_info="-"

  if has_systemd && systemctl is-active --quiet "${name}.service" 2>/dev/null; then
    mode="systemd-system"
    pid_info="$(systemctl show -p MainPID --value "${name}.service" 2>/dev/null || echo '-')"
  elif has_systemd && systemctl --user is-active --quiet "${name}.service" 2>/dev/null; then
    mode="systemd-user"
    pid_info="$(systemctl --user show -p MainPID --value "${name}.service" 2>/dev/null || echo '-')"
  elif [[ -f "${RUN_DIR}/${name}.pid" ]]; then
    local pid
    pid="$(tr -d '[:space:]' < "${RUN_DIR}/${name}.pid")"
    if is_pid_running "$pid"; then
      mode="pid-file"
      pid_info="$pid"
    else
      mode="stale-pid"
      pid_info="${pid:-unknown}"
    fi
  fi

  local health="unhealthy"
  if http_health_check "$health_url"; then
    health="healthy"
  fi

  printf '%-12s mode=%-14s pid=%-8s health=%-10s url=%s\n' \
    "$name" "$mode" "$pid_info" "$health" "$health_url"

  if [[ "$required" == "true" && "$health" != "healthy" ]]; then
    return 1
  fi
  if [[ "$mode" != "stopped" && "$health" != "healthy" ]]; then
    return 1
  fi
  return 0
}

exit_code=0
if ! inspect_service "ai-gateway" "http://${GW_HOST}:${GW_PORT}/healthz" "true"; then
  exit_code=1
fi
if ! inspect_service "cli-bridge" "http://${BRIDGE_HOST}:${BRIDGE_PORT}/healthz" "false"; then
  exit_code=1
fi

exit "$exit_code"
