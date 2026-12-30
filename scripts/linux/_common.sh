#!/usr/bin/env bash
# Shared helpers for Unified AI Provider (ai-gateway) Linux scripts.
# Sourced by install.sh, start.sh, stop.sh, status.sh, and update.sh.

set -euo pipefail

LINUX_SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${LINUX_SCRIPTS_DIR}/../.." && pwd)"
RUN_DIR="${REPO_ROOT}/.run"
LOG_DIR="${RUN_DIR}/logs"
ENV_FILE="${REPO_ROOT}/.env"

log_info() {
  printf '[ai-gateway] %s\n' "$*"
}

log_ok() {
  printf '[ai-gateway] OK: %s\n' "$*"
}

log_warn() {
  printf '[ai-gateway] WARN: %s\n' "$*" >&2
}

log_error() {
  printf '[ai-gateway] ERROR: %s\n' "$*" >&2
}

resolve_current_user() {
  if [[ -n "${USER:-}" ]]; then
    echo "$USER"
  else
    id -un
  fi
}

detect_pkg_manager() {
  if command -v apt-get >/dev/null 2>&1; then
    echo "apt"
  elif command -v dnf >/dev/null 2>&1; then
    echo "dnf"
  elif command -v yum >/dev/null 2>&1; then
    echo "yum"
  elif command -v pacman >/dev/null 2>&1; then
    echo "pacman"
  elif command -v zypper >/dev/null 2>&1; then
    echo "zypper"
  elif command -v apk >/dev/null 2>&1; then
    echo "apk"
  else
    echo "unknown"
  fi
}

print_node_install_hint() {
  local pm="$1"
  cat >&2 <<'EOF'
Node.js 22 LTS (or newer) is required. Install it using your distro or a version manager (nvm/fnm):
EOF
  case "$pm" in
    apt)
      cat >&2 <<'EOF'
  # Ubuntu / Debian (NodeSource Node.js 22 LTS):
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
EOF
      ;;
    dnf)
      cat >&2 <<'EOF'
  # Fedora / RHEL 9+ / Rocky / AlmaLinux:
  curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
  sudo dnf install -y nodejs
EOF
      ;;
    yum)
      cat >&2 <<'EOF'
  # RHEL / CentOS / Amazon Linux:
  curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
  sudo yum install -y nodejs
EOF
      ;;
    pacman)
      cat >&2 <<'EOF'
  # Arch Linux / Manjaro / EndeavourOS:
  sudo pacman -S --needed nodejs npm
EOF
      ;;
    zypper)
      cat >&2 <<'EOF'
  # openSUSE Leap / Tumbleweed:
  sudo zypper install -y nodejs22 npm22
EOF
      ;;
    apk)
      cat >&2 <<'EOF'
  # Alpine Linux:
  sudo apk add --no-cache nodejs npm bash
EOF
      ;;
    *)
      cat >&2 <<'EOF'
  # Generic Linux (nvm or fnm):
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
  nvm install 22
EOF
      ;;
  esac
}

print_build_tools_hint() {
  local pm="$1"
  case "$pm" in
    apt)
      echo "  sudo apt-get update && sudo apt-get install -y python3 make g++" >&2
      ;;
    dnf)
      echo "  sudo dnf install -y python3 make gcc-c++" >&2
      ;;
    yum)
      echo "  sudo yum install -y python3 make gcc-c++" >&2
      ;;
    pacman)
      echo "  sudo pacman -S --needed base-devel python" >&2
      ;;
    zypper)
      echo "  sudo zypper install -y python3 make gcc-c++" >&2
      ;;
    apk)
      echo "  sudo apk add --no-cache python3 make g++" >&2
      ;;
    *)
      echo "  Install python3, make, and g++ using your distribution package manager." >&2
      ;;
  esac
}

check_node_version() {
  local pm
  pm="$(detect_pkg_manager)"

  if ! command -v node >/dev/null 2>&1; then
    log_error "Node.js was not found in PATH."
    print_node_install_hint "$pm"
    return 1
  fi

  local version_raw major
  version_raw="$(node -v 2>/dev/null || true)"
  major="${version_raw#v}"
  major="${major%%.*}"

  if [[ ! "$major" =~ ^[0-9]+$ ]] || (( major < 22 )); then
    log_error "Node.js >= 22 is required, found '${version_raw:-unknown}' at $(command -v node)."
    print_node_install_hint "$pm"
    return 1
  fi

  NODE_BIN="$(command -v node)"
  NODE_BIN_DIR="$(dirname "$NODE_BIN")"
  export NODE_BIN NODE_BIN_DIR
  log_ok "Found Node.js ${version_raw} (${NODE_BIN})"
}

PNPM_CMD=()

resolve_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    PNPM_CMD=("$(command -v pnpm)")
    log_ok "Found pnpm $("${PNPM_CMD[0]}" --version 2>/dev/null || echo '')"
    return 0
  fi

  if command -v corepack >/dev/null 2>&1; then
    log_info "pnpm not found in PATH; attempting 'corepack enable'..."
    if corepack enable >/dev/null 2>&1 && command -v pnpm >/dev/null 2>&1; then
      PNPM_CMD=("$(command -v pnpm)")
      log_ok "Enabled pnpm via corepack (${PNPM_CMD[0]})"
      return 0
    fi
    PNPM_CMD=("$(command -v corepack)" "pnpm")
    log_ok "Using pnpm via 'corepack pnpm'"
    return 0
  fi

  log_error "Neither 'pnpm' nor 'corepack' was found in PATH."
  cat >&2 <<'EOF'
Install pnpm (v10+) via one of:
  npm install -g pnpm
  # or:
  curl -fsSL https://get.pnpm.io/install.sh | sh -
EOF
  return 1
}

run_pnpm() {
  if (( ${#PNPM_CMD[@]} == 0 )); then
    resolve_pnpm
  fi
  "${PNPM_CMD[@]}" "$@"
}

has_systemd() {
  command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]
}

# Safely load KEY=VALUE pairs from .env without evaluating arbitrary shell expressions.
# Existing environment variables take precedence (matching dotenv override: false).
load_dotenv_file() {
  local file="${1:-$ENV_FILE}"
  [[ -f "$file" ]] || return 0

  local raw_line line key val
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    line="${raw_line%$'\r'}"
    # Trim leading whitespace
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "${line:0:1}" == "#" ]] && continue
    [[ "$line" == export[[:space:]]* ]] && line="${line#export}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ "$line" != *"="* ]] && continue

    key="${line%%=*}"
    val="${line#*=}"
    # Trim trailing whitespace on key
    key="${key%"${key##*[![:space:]]}"}"
    [[ ! "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && continue

    # Strip matching surrounding quotes
    if [[ "$val" =~ ^\"(.*)\"$ ]]; then
      val="${BASH_REMATCH[1]}"
    elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
      val="${BASH_REMATCH[1]}"
    fi

    if [[ -z "${!key+x}" ]]; then
      export "${key}=${val}"
    fi
  done < "$file"
}

read_env_value() {
  local file="$1"
  local target_key="$2"
  local default_val="${3:-}"
  [[ -f "$file" ]] || { echo "$default_val"; return 0; }

  local raw_line line key val found=""
  while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
    line="${raw_line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "${line:0:1}" == "#" ]] && continue
    [[ "$line" == export[[:space:]]* ]] && line="${line#export}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ "$line" != *"="* ]] && continue

    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    if [[ "$key" == "$target_key" ]]; then
      if [[ "$val" =~ ^\"(.*)\"$ ]]; then
        val="${BASH_REMATCH[1]}"
      elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
        val="${BASH_REMATCH[1]}"
      fi
      found="$val"
    fi
  done < "$file"

  if [[ -n "$found" ]]; then
    echo "$found"
  else
    echo "$default_val"
  fi
}

normalize_probe_host() {
  local host="${1:-127.0.0.1}"
  case "$host" in
    0.0.0.0|::|"[::]"|"")
      echo "127.0.0.1"
      ;;
    \[*\])
      echo "$host"
      ;;
    *:*)
      echo "[${host}]"
      ;;
    *)
      echo "$host"
      ;;
  esac
}

http_health_check() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 3 "$url" >/dev/null 2>&1
    return $?
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- -T 3 "$url" >/dev/null 2>&1
    return $?
  elif command -v node >/dev/null 2>&1; then
    node -e "fetch(process.argv[1], { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));" "$url" >/dev/null 2>&1
    return $?
  else
    return 127
  fi
}

is_pid_running() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
}

sleep_short() {
  sleep 0.25 2>/dev/null || sleep 1
}

build_bridge_path() {
  local home_dir="${1:-$HOME}"
  local node_dir="${2:-$NODE_BIN_DIR}"
  printf '%s:%s:%s:%s:%s:%s' \
    "${home_dir}/.ai-gateway/cli-tools/node_modules/.bin" \
    "${home_dir}/.ai-gateway/cli-tools/bin" \
    "${home_dir}/.local/bin" \
    "${home_dir}/.npm-global/bin" \
    "${node_dir}" \
    "${PATH:-/usr/local/bin:/usr/bin:/bin}"
}
