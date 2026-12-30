#!/usr/bin/env bash
# Unified AI Provider (ai-gateway) — Multi-distro Linux Installer
# Supports Ubuntu/Debian, Fedora/RHEL/Rocky, Arch, openSUSE, Alpine, WSL2, and headless VPS.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_common.sh
source "${SCRIPT_DIR}/_common.sh"

SYSTEMD_MODE="none"   # none | user | system
NO_BRIDGE="false"
NON_INTERACTIVE="false"
SERVICE_USER=""

usage() {
  cat <<'EOF'
Usage: ./scripts/linux/install.sh [OPTIONS]

Options:
  --systemd-user     Install & enable user-level systemd services (no root required)
  --systemd-system   Install & enable system-level systemd services in /etc/systemd/system/ (uses sudo)
  --user <name>      Linux user for --systemd-system (default: $SUDO_USER or current user)
  --no-bridge        Install/enable only ai-gateway (skip cli-bridge sidecar service)
  --non-interactive  Run without interactive prompts
  -h, --help         Show this help message
EOF
}

while (( $# > 0 )); do
  case "$1" in
    --systemd-user)
      if [[ "$SYSTEMD_MODE" == "system" ]]; then
        log_error "--systemd-user and --systemd-system are mutually exclusive."
        exit 1
      fi
      SYSTEMD_MODE="user"
      shift
      ;;
    --systemd-system)
      if [[ "$SYSTEMD_MODE" == "user" ]]; then
        log_error "--systemd-user and --systemd-system are mutually exclusive."
        exit 1
      fi
      SYSTEMD_MODE="system"
      shift
      ;;
    --user)
      if (( $# < 2 )); then
        log_error "--user requires a Linux username."
        exit 1
      fi
      SERVICE_USER="$2"
      shift 2
      ;;
    --no-bridge)
      NO_BRIDGE="true"
      shift
      ;;
    --non-interactive)
      NON_INTERACTIVE="true"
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

check_native_build_tools() {
  local pm="$1"
  local missing=()
  command -v python3 >/dev/null 2>&1 || missing+=("python3")
  command -v make >/dev/null 2>&1 || missing+=("make")
  if ! command -v g++ >/dev/null 2>&1 && ! command -v c++ >/dev/null 2>&1; then
    missing+=("g++")
  fi

  if (( ${#missing[@]} > 0 )); then
    log_warn "Missing optional native build tools for better-sqlite3 fallback compilation: ${missing[*]}"
    log_warn "If prebuilt binaries are unavailable for your libc/arch (e.g. exotic arch), install them with:"
    print_build_tools_hint "$pm"
  else
    log_ok "Native build toolchain detected (python3, make, g++/c++)"
  fi
}

bootstrap_env_file() {
  if [[ -f "$ENV_FILE" ]]; then
    log_info "Existing ${ENV_FILE} preserved."
    local perms
    perms="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || true)"
    if [[ -n "$perms" && "$perms" != "600" ]]; then
      chmod 600 "$ENV_FILE" 2>/dev/null || log_warn "Could not set chmod 600 on ${ENV_FILE} (current mode: ${perms})."
    fi
    return 0
  fi

  local example_file="${REPO_ROOT}/.env.example"
  if [[ ! -f "$example_file" ]]; then
    log_error "Missing ${example_file}; cannot initialize .env."
    return 1
  fi

  # Generate secrets directly inside Node (never via CLI argv / /proc/<pid>/cmdline)
  # inside a subshell with umask 077 so umask never leaks to later steps.
  (
    umask 077
    "$NODE_BIN" -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const [examplePath, envPath] = process.argv.slice(1);
const adminKey = crypto.randomBytes(32).toString("hex");
const encKey = crypto.randomBytes(32).toString("hex");
let text = fs.readFileSync(examplePath, "utf8");
const replaceOrAppend = (src, key, val) => {
  const re = new RegExp(`^${key}=.*$`, "m");
  if (re.test(src)) return src.replace(re, `${key}=${val}`);
  return src.endsWith("\n") ? `${src}${key}=${val}\n` : `${src}\n${key}=${val}\n`;
};
text = replaceOrAppend(text, "ADMIN_MASTER_KEY", adminKey);
text = replaceOrAppend(text, "ENCRYPTION_MASTER_KEY", encKey);
fs.writeFileSync(envPath, text, { encoding: "utf8", mode: 0o600 });
' "$example_file" "$ENV_FILE"
  )
  chmod 600 "$ENV_FILE"

  log_ok "Created ${ENV_FILE} (chmod 600) with newly generated ADMIN_MASTER_KEY and ENCRYPTION_MASTER_KEY."
  log_info "Keys are NOT printed to stdout to avoid leaking secrets into logs."
  log_info "To view your Admin login key once:"
  printf '  grep "^ADMIN_MASTER_KEY=" "%s"\n' "$ENV_FILE"
}

resolve_user_home() {
  local user="$1"
  local home_dir=""
  if command -v getent >/dev/null 2>&1; then
    home_dir="$(getent passwd "$user" | awk -F: '{print $6}' || true)"
  fi
  if [[ -z "$home_dir" ]]; then
    home_dir="$(awk -F: -v u="$user" '$1 == u {print $6}' /etc/passwd 2>/dev/null || true)"
  fi
  if [[ -z "$home_dir" ]]; then
    home_dir="${HOME:-/root}"
  fi
  echo "$home_dir"
}

render_systemd_unit() {
  local template_path="$1"
  local output_path="$2"
  local mode="$3" # user | system
  local target_user="$4"
  local target_home="$5"

  "$NODE_BIN" -e '
const fs = require("node:fs");
const [tplPath, outPath, mode, installDir, nodeBin, nodeBinDir, user, home] = process.argv.slice(1);
const escapePercent = (v) => v.replaceAll("%", "%%");
const escapeQuoted = (v) => v.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("%", "%%");

const replaceTokens = (line, esc) =>
  line
    .replaceAll("__INSTALL_DIR__", esc(installDir))
    .replaceAll("__NODE_BIN__", esc(nodeBin))
    .replaceAll("__NODE_BIN_DIR__", esc(nodeBinDir))
    .replaceAll("__USER__", esc(user))
    .replaceAll("__HOME__", esc(home));

let lines = fs.readFileSync(tplPath, "utf8").split("\n").map((line) => {
  if (/^(?:ExecStart|Environment)=/.test(line)) {
    return replaceTokens(line, escapeQuoted);
  }
  return replaceTokens(line, escapePercent);
});

if (mode === "user") {
  // User systemd instances run unprivileged: omit User=, mount-namespace directives
  // (PrivateTmp=true fails with 226/NAMESPACE on unprivileged user managers), and
  // system-only network-online.target refs; bind WantedBy to default.target.
  lines = lines
    .filter(
      (line) =>
        !/^User=/.test(line) &&
        !/^PrivateTmp=/.test(line) &&
        !/^(?:After|Wants)=network-online\.target$/.test(line),
    )
    .map((line) => (line === "WantedBy=multi-user.target" ? "WantedBy=default.target" : line));
}

fs.writeFileSync(outPath, lines.join("\n"), { encoding: "utf8", mode: 0o644 });
' "$template_path" "$output_path" "$mode" "$REPO_ROOT" "$NODE_BIN" "$NODE_BIN_DIR" "$target_user" "$target_home"
}

install_systemd_user() {
  if ! has_systemd; then
    log_warn "systemd is not active on this host (common on Alpine, containers, OpenRC, or WSL2 without systemd)."
    log_info "Dependencies and build are ready. Start the services without systemd using:"
    printf '  ./scripts/linux/start.sh%s\n' "$([[ "$NO_BRIDGE" == "true" ]] && echo ' --no-bridge' || echo '')"
    return 0
  fi

  local current_user current_home
  current_user="$(resolve_current_user)"
  current_home="${HOME:-$(resolve_user_home "$current_user")}"
  local unit_dir="${XDG_CONFIG_HOME:-${current_home}/.config}/systemd/user"
  mkdir -p "$unit_dir"

  render_systemd_unit \
    "${REPO_ROOT}/deploy/systemd/ai-gateway.service" \
    "${unit_dir}/ai-gateway.service" \
    "user" \
    "$current_user" \
    "$current_home"
  log_ok "Rendered ${unit_dir}/ai-gateway.service"

  local units=("ai-gateway.service")
  if [[ "$NO_BRIDGE" != "true" ]]; then
    render_systemd_unit \
      "${REPO_ROOT}/deploy/systemd/cli-bridge.service" \
      "${unit_dir}/cli-bridge.service" \
      "user" \
      "$current_user" \
      "$current_home"
    log_ok "Rendered ${unit_dir}/cli-bridge.service"
    units+=("cli-bridge.service")
  fi

  if systemctl --user daemon-reload && systemctl --user enable --now "${units[@]}"; then
    log_ok "Enabled and started user systemd services: ${units[*]}"
    log_info "To keep user services running after SSH logout and across reboots, run:"
    printf '  sudo loginctl enable-linger "%s"\n' "$current_user"
  else
    log_warn "systemctl --user could not connect to the user D-Bus session (common over non-login SSH or containers)."
    log_info "Ensure XDG_RUNTIME_DIR=/run/user/$(id -u) is set and lingering is enabled, or run without systemd:"
    printf '  ./scripts/linux/start.sh%s\n' "$([[ "$NO_BRIDGE" == "true" ]] && echo ' --no-bridge' || echo '')"
  fi
}

install_systemd_system() {
  if ! has_systemd; then
    log_warn "systemd is not active on this host (common on Alpine, containers, OpenRC, or WSL2 without systemd)."
    log_info "Dependencies and build are ready. Start the services without systemd using:"
    printf '  ./scripts/linux/start.sh%s\n' "$([[ "$NO_BRIDGE" == "true" ]] && echo ' --no-bridge' || echo '')"
    return 0
  fi

  local sudo_cmd=()
  if (( EUID != 0 )); then
    if command -v sudo >/dev/null 2>&1; then
      sudo_cmd=("sudo")
    else
      log_error "--systemd-system requires root privileges (run as root or install sudo)."
      exit 1
    fi
  fi

  local current_user target_user target_group target_home
  current_user="$(resolve_current_user)"
  target_user="${SERVICE_USER:-${SUDO_USER:-$current_user}}"

  if ! id "$target_user" >/dev/null 2>&1; then
    log_error "Target service user '${target_user}' does not exist."
    exit 1
  fi
  if [[ "$target_user" == "root" ]]; then
    log_warn "Installing system services as root. Prefer passing --user <non-root-user> for least privilege."
  fi

  target_group="$(id -gn "$target_user")"
  target_home="$(resolve_user_home "$target_user")"

  # Ensure .env (0600), data/, and (when run under root/sudo) build/install outputs
  # are owned by target_user so non-root services and subsequent update.sh never hit EACCES.
  if [[ "$target_user" != "$current_user" ]]; then
    log_info "Aligning ownership of .env and data/ to ${target_user}:${target_group}..."
    if [[ -f "$ENV_FILE" ]]; then
      "${sudo_cmd[@]}" chown "${target_user}:${target_group}" "$ENV_FILE"
      "${sudo_cmd[@]}" chmod 600 "$ENV_FILE"
    fi
    "${sudo_cmd[@]}" chown -R "${target_user}:${target_group}" "${REPO_ROOT}/data"
    if (( EUID == 0 )); then
      local artifact_dir
      for artifact_dir in \
        "${REPO_ROOT}/dist" \
        "${REPO_ROOT}/web/dist" \
        "${REPO_ROOT}/packages/cli-bridge/dist" \
        "${REPO_ROOT}/node_modules" \
        "${REPO_ROOT}/web/node_modules" \
        "${REPO_ROOT}/packages/cli-bridge/node_modules" \
        "${RUN_DIR}"; do
        if [[ -e "$artifact_dir" ]]; then
          "${sudo_cmd[@]}" chown -R "${target_user}:${target_group}" "$artifact_dir"
        fi
      done
    fi
  fi

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN

  render_systemd_unit \
    "${REPO_ROOT}/deploy/systemd/ai-gateway.service" \
    "${tmp_dir}/ai-gateway.service" \
    "system" \
    "$target_user" \
    "$target_home"
  "${sudo_cmd[@]}" install -m 0644 "${tmp_dir}/ai-gateway.service" /etc/systemd/system/ai-gateway.service
  log_ok "Installed /etc/systemd/system/ai-gateway.service (User=${target_user})"

  local units=("ai-gateway.service")
  if [[ "$NO_BRIDGE" != "true" ]]; then
    render_systemd_unit \
      "${REPO_ROOT}/deploy/systemd/cli-bridge.service" \
      "${tmp_dir}/cli-bridge.service" \
      "system" \
      "$target_user" \
      "$target_home"
    "${sudo_cmd[@]}" install -m 0644 "${tmp_dir}/cli-bridge.service" /etc/systemd/system/cli-bridge.service
    log_ok "Installed /etc/systemd/system/cli-bridge.service (User=${target_user})"
    units+=("cli-bridge.service")
  fi

  "${sudo_cmd[@]}" systemctl daemon-reload
  "${sudo_cmd[@]}" systemctl enable --now "${units[@]}"
  log_ok "Enabled and started system systemd services: ${units[*]}"
}

main() {
  local pm
  pm="$(detect_pkg_manager)"
  log_info "Starting ai-gateway Linux installation in ${REPO_ROOT} (package manager: ${pm})"

  check_node_version
  resolve_pnpm
  check_native_build_tools "$pm"

  cd "$REPO_ROOT"
  mkdir -p "${REPO_ROOT}/data"

  log_info "Installing dependencies (pnpm install --frozen-lockfile)..."
  if ! run_pnpm install --frozen-lockfile; then
    log_error "pnpm install failed."
    log_info "If better-sqlite3 failed to compile natively, install the build toolchain and retry:"
    print_build_tools_hint "$pm"
    exit 1
  fi

  # Verify better-sqlite3 native binding loads cleanly (standard Linux glibc/musl x64/arm64
  # ship bundled prebuilds). On exotic architectures, attempt building from source.
  if ! "$NODE_BIN" -e "import('better-sqlite3').then((m) => { const db = new m.default(':memory:'); db.close(); })" >/dev/null 2>&1; then
    log_warn "better-sqlite3 prebuilt binary did not load; attempting native build from source..."
    local sqlite_dir="${REPO_ROOT}/node_modules/better-sqlite3"
    if [[ -d "$sqlite_dir" ]] && command -v npm >/dev/null 2>&1; then
      npm --prefix "$sqlite_dir" run build-release || true
    else
      run_pnpm rebuild better-sqlite3 || true
    fi
    if ! "$NODE_BIN" -e "import('better-sqlite3').then((m) => { const db = new m.default(':memory:'); db.close(); })" >/dev/null 2>&1; then
      log_error "Failed to load or build better-sqlite3 native addon. Install build tools and retry:"
      print_build_tools_hint "$pm"
      exit 1
    fi
  fi

  log_info "Building server, Web UI, and cli-bridge (pnpm build)..."
  run_pnpm build

  bootstrap_env_file

  case "$SYSTEMD_MODE" in
    user)
      install_systemd_user
      ;;
    system)
      install_systemd_system
      ;;
    none)
      if ! has_systemd; then
        log_warn "systemd was not detected on this host (Alpine, container, OpenRC, or WSL2 without systemd)."
        log_info "Use the portable process scripts instead:"
        printf '  ./scripts/linux/start.sh%s\n' "$([[ "$NO_BRIDGE" == "true" ]] && echo ' --no-bridge' || echo '')"
        printf '  ./scripts/linux/status.sh\n'
        printf '  ./scripts/linux/stop.sh\n'
      else
        log_info "Installation complete! Choose how to run:"
        printf '  # Quick background start without systemd:\n'
        printf '  ./scripts/linux/start.sh%s\n' "$([[ "$NO_BRIDGE" == "true" ]] && echo ' --no-bridge' || echo '')"
        printf '  # Or install & enable systemd user service (recommended, no root):\n'
        printf '  ./scripts/linux/install.sh --systemd-user%s\n' "$([[ "$NO_BRIDGE" == "true" ]] && echo ' --no-bridge' || echo '')"
        printf '  # Or install & enable systemd system service (uses sudo only for unit install):\n'
        printf '  ./scripts/linux/install.sh --systemd-system%s\n' "$([[ "$NO_BRIDGE" == "true" ]] && echo ' --no-bridge' || echo '')"
      fi
      ;;
  esac

  local gw_port bridge_port
  gw_port="$(read_env_value "$ENV_FILE" "PORT" "8787")"
  bridge_port="$(read_env_value "$ENV_FILE" "CLI_BRIDGE_PORT" "8790")"

  log_ok "Ready! Web UI: http://127.0.0.1:${gw_port}/ui/"
  if [[ "$NO_BRIDGE" != "true" ]]; then
    log_info "Host CLI Bridge health: http://127.0.0.1:${bridge_port}/healthz"
  fi
  if [[ "$NON_INTERACTIVE" == "true" ]]; then
    log_info "Completed in --non-interactive mode."
  fi
}

main
