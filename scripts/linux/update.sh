#!/usr/bin/env bash
# Update ai-gateway from Git, reinstall dependencies, rebuild, and restart active services.
# Automatically detects systemd system, systemd user, or .run/ PID mode.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "${SCRIPT_DIR}/_common.sh"

NO_PULL="false"
NO_BRIDGE="false"
NO_RESTART="false"

usage() {
  cat <<'EOF'
Usage: ./scripts/linux/update.sh [OPTIONS]

Options:
  --no-pull      Skip 'git pull --ff-only' (rebuild & restart current checkout)
  --no-bridge    Do not restart cli-bridge
  --no-restart   Build only; do not restart running services
  -h, --help     Show this help message
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --no-pull)
      NO_PULL="true"
      shift
      ;;
    --no-bridge)
      NO_BRIDGE="true"
      shift
      ;;
    --no-restart)
      NO_RESTART="true"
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
resolve_pnpm

cd "$REPO_ROOT"

if [[ "$NO_PULL" != "true" ]]; then
  if ! command -v git >/dev/null 2>&1; then
    log_error "git is required unless --no-pull is passed."
    exit 1
  fi
  if [[ -n "$(git status --porcelain)" ]]; then
    log_warn "Working tree has local changes; 'git pull --ff-only' may refuse to fast-forward."
  fi
  log_info "Pulling latest changes (git pull --ff-only)..."
  git pull --ff-only
fi

log_info "Installing dependencies (pnpm install --frozen-lockfile)..."
run_pnpm install --frozen-lockfile

log_info "Rebuilding server, Web UI, and cli-bridge (pnpm build)..."
run_pnpm build

if [[ "$NO_RESTART" == "true" ]]; then
  log_ok "Update & build complete (--no-restart set)."
  exit 0
fi

is_systemd_unit_managed() {
  local scope="$1" # system | user
  local unit="$2"
  if [[ "$scope" == "system" ]]; then
    [[ -f "/etc/systemd/system/${unit}" ]] && \
      (systemctl is-active --quiet "$unit" 2>/dev/null || systemctl is-enabled --quiet "$unit" 2>/dev/null)
  else
    local user_unit_dir="${XDG_CONFIG_HOME:-${HOME:-/root}/.config}/systemd/user"
    [[ -f "${user_unit_dir}/${unit}" ]] && \
      (systemctl --user is-active --quiet "$unit" 2>/dev/null || systemctl --user is-enabled --quiet "$unit" 2>/dev/null)
  fi
}

restart_detected_services() {
  # 1. System-level systemd services
  if has_systemd; then
    local sys_gw="false" sys_bridge="false"
    is_systemd_unit_managed "system" "ai-gateway.service" && sys_gw="true"
    if [[ "$NO_BRIDGE" != "true" ]]; then
      is_systemd_unit_managed "system" "cli-bridge.service" && sys_bridge="true"
    fi

    if [[ "$sys_gw" == "true" || "$sys_bridge" == "true" ]]; then
      local sudo_cmd=()
      if (( EUID != 0 )); then
        if command -v sudo >/dev/null 2>&1; then
          sudo_cmd=("sudo")
        else
          log_error "Restarting system systemd services requires root or sudo."
          exit 1
        fi
      fi
      if [[ "$sys_gw" == "true" ]]; then
        log_info "Restarting system systemd service: ai-gateway.service"
        "${sudo_cmd[@]}" systemctl restart ai-gateway.service
      fi
      if [[ "$sys_bridge" == "true" ]]; then
        log_info "Restarting system systemd service: cli-bridge.service"
        "${sudo_cmd[@]}" systemctl restart cli-bridge.service
      fi
      log_ok "System systemd services restarted."
      return 0
    fi

    # 2. User-level systemd services
    local user_gw="false" user_bridge="false"
    is_systemd_unit_managed "user" "ai-gateway.service" && user_gw="true"
    if [[ "$NO_BRIDGE" != "true" ]]; then
      is_systemd_unit_managed "user" "cli-bridge.service" && user_bridge="true"
    fi

    if [[ "$user_gw" == "true" || "$user_bridge" == "true" ]]; then
      if [[ "$user_gw" == "true" ]]; then
        log_info "Restarting user systemd service: ai-gateway.service"
        systemctl --user restart ai-gateway.service
      fi
      if [[ "$user_bridge" == "true" ]]; then
        log_info "Restarting user systemd service: cli-bridge.service"
        systemctl --user restart cli-bridge.service
      fi
      log_ok "User systemd services restarted."
      return 0
    fi
  fi

  # 3. Portable .run/ PID mode (handles gateway+bridge, gateway-only, and bridge-only)
  local gw_running="false" bridge_running="false"
  if [[ -f "${RUN_DIR}/ai-gateway.pid" ]]; then
    local gw_pid
    gw_pid="$(tr -d '[:space:]' < "${RUN_DIR}/ai-gateway.pid")"
    if is_pid_running "$gw_pid"; then
      gw_running="true"
    fi
  fi
  if [[ -f "${RUN_DIR}/cli-bridge.pid" ]]; then
    local bridge_pid
    bridge_pid="$(tr -d '[:space:]' < "${RUN_DIR}/cli-bridge.pid")"
    if is_pid_running "$bridge_pid"; then
      bridge_running="true"
    fi
  fi

  if [[ "$gw_running" == "true" ]]; then
    log_info "Restarting .run/ PID-managed services..."
    "${SCRIPT_DIR}/stop.sh"
    if [[ "$NO_BRIDGE" == "true" || "$bridge_running" != "true" ]]; then
      "${SCRIPT_DIR}/start.sh" --no-bridge
    else
      "${SCRIPT_DIR}/start.sh"
    fi
    log_ok "PID-managed services restarted."
    return 0
  fi

  if [[ "$bridge_running" == "true" && "$NO_BRIDGE" != "true" ]]; then
    log_info "Restarting .run/ PID-managed cli-bridge..."
    "${SCRIPT_DIR}/stop.sh" --only-bridge
    "${SCRIPT_DIR}/start.sh" --only-bridge
    log_ok "PID-managed cli-bridge restarted."
    return 0
  fi

  log_info "Update & build complete. No active systemd or .run/ service was detected to restart."
  log_info "Start manually with: ./scripts/linux/start.sh"
}

restart_detected_services
