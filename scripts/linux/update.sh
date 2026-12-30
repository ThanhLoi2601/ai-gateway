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

restart_detected_services() {
  # 1. System-level systemd services
  if has_systemd && [[ -f /etc/systemd/system/ai-gateway.service ]] && \
     (systemctl is-active --quiet ai-gateway.service 2>/dev/null || systemctl is-enabled --quiet ai-gateway.service 2>/dev/null); then
    local sudo_cmd=()
    if (( EUID != 0 )); then
      sudo_cmd=("sudo")
    fi
    log_info "Restarting system systemd service: ai-gateway.service"
    "${sudo_cmd[@]}" systemctl restart ai-gateway.service

    if [[ "$NO_BRIDGE" != "true" && -f /etc/systemd/system/cli-bridge.service ]] && \
       (systemctl is-active --quiet cli-bridge.service 2>/dev/null || systemctl is-enabled --quiet cli-bridge.service 2>/dev/null); then
      log_info "Restarting system systemd service: cli-bridge.service"
      "${sudo_cmd[@]}" systemctl restart cli-bridge.service
    fi
    log_ok "System systemd services restarted."
    return 0
  fi

  # 2. User-level systemd services
  local user_unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  if has_systemd && [[ -f "${user_unit_dir}/ai-gateway.service" ]] && \
     (systemctl --user is-active --quiet ai-gateway.service 2>/dev/null || systemctl --user is-enabled --quiet ai-gateway.service 2>/dev/null); then
    log_info "Restarting user systemd service: ai-gateway.service"
    systemctl --user restart ai-gateway.service

    if [[ "$NO_BRIDGE" != "true" && -f "${user_unit_dir}/cli-bridge.service" ]] && \
       (systemctl --user is-active --quiet cli-bridge.service 2>/dev/null || systemctl --user is-enabled --quiet cli-bridge.service 2>/dev/null); then
      log_info "Restarting user systemd service: cli-bridge.service"
      systemctl --user restart cli-bridge.service
    fi
    log_ok "User systemd services restarted."
    return 0
  fi

  # 3. Portable .run/ PID mode
  local gw_pid="" bridge_running="false"
  if [[ -f "${RUN_DIR}/ai-gateway.pid" ]]; then
    gw_pid="$(tr -d '[:space:]' < "${RUN_DIR}/ai-gateway.pid")"
  fi
  if [[ -f "${RUN_DIR}/cli-bridge.pid" ]]; then
    local bridge_pid
    bridge_pid="$(tr -d '[:space:]' < "${RUN_DIR}/cli-bridge.pid")"
    if is_pid_running "$bridge_pid"; then
      bridge_running="true"
    fi
  fi

  if [[ -n "$gw_pid" ]] && is_pid_running "$gw_pid"; then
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

  log_info "Update & build complete. No active systemd or .run/ service was detected to restart."
  log_info "Start manually with: ./scripts/linux/start.sh"
}

restart_detected_services
