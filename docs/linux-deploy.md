# Linux Deployment & Operations Guide

Practical guide to installing, running, securing, and updating **Unified AI Provider (`ai-gateway` + Web UI)** and the optional **Host CLI Bridge (`packages/cli-bridge`)** on any Linux distribution: Ubuntu/Debian, Fedora/RHEL/Rocky/AlmaLinux, Arch, openSUSE, Alpine (non-systemd), WSL2, and headless VPS servers.

---

## 1. Prerequisites & Quick Install by Distro

Requirements:
- **Node.js 22 LTS+** and `pnpm` (v10+, auto-enabled via `corepack` if missing)
- **Git** and **Bash**
- Optional native build tools (`python3`, `make`, `g++`) in case `better-sqlite3` needs native compilation fallback (e.g. Alpine musl or uncommon architectures)

### 1.1 Install prerequisites for your distro

**Ubuntu / Debian:**
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git python3 make g++
```

**Fedora / RHEL 9+ / Rocky / AlmaLinux:**
```bash
curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
sudo dnf install -y nodejs git python3 make gcc-c++
```

**Arch Linux / Manjaro / EndeavourOS:**
```bash
sudo pacman -S --needed nodejs npm git base-devel python
```

**openSUSE Leap / Tumbleweed:**
```bash
sudo zypper install -y nodejs22 npm22 git python3 make gcc-c++
```

**Alpine Linux (non-systemd, musl):**
```bash
sudo apk add --no-cache nodejs npm bash git python3 make g++ curl
```

**WSL2 (Ubuntu / Debian / Arch / Alpine on Windows):**
- Install prerequisites using the distro command above.
- If systemd is enabled in `/etc/wsl.conf` (`[boot]\nsystemd=true`), `--systemd-user` works natively; otherwise `install.sh` automatically detects the absence of systemd and guides you to `./scripts/linux/start.sh`.

### 1.2 One-command install & build

Clone the repository and run the multi-distro installer:

```bash
git clone https://github.com/ThanhLoi2601/ai-gateway.git
cd ai-gateway

# Install deps, build server + Web UI + cli-bridge, generate .env (chmod 600),
# and install user-level systemd services (recommended, no root required):
./scripts/linux/install.sh --systemd-user
```

What `install.sh` does:
1. Checks Node.js >= 22, activates `pnpm` (or falls back to `corepack pnpm`), and warns with your distro's exact package manager command if native build tools are missing.
2. Runs `pnpm install --frozen-lockfile` and `pnpm build` (verifying `better-sqlite3` loads cleanly).
3. Creates `.env` from `.env.example` if missing, generates cryptographically random 32-byte hex `ADMIN_MASTER_KEY` and `ENCRYPTION_MASTER_KEY`, sets `chmod 600 .env`, and avoids dumping secrets to logs.
4. Optionally installs systemd services (`--systemd-user` or `--systemd-system`). Pass `--no-bridge` to install only `ai-gateway`, or `--non-interactive` for automated provisioning.

Reveal your generated admin login key once:
```bash
grep "^ADMIN_MASTER_KEY=" .env
```

---

## 2. Deployment Mode A: Native Linux

### Option A1 — Systemd User Service (Recommended, no root)

Runs under your normal Linux user account using `~/.config/systemd/user/` (ideal for single-user servers, workstations, and WSL2 with systemd):

```bash
./scripts/linux/install.sh --systemd-user

# Keep user services running after SSH logout and across reboots:
sudo loginctl enable-linger "$USER"

# Inspect status & logs:
./scripts/linux/status.sh
systemctl --user status ai-gateway cli-bridge
journalctl --user -u ai-gateway -f
```

### Option A2 — Systemd System Service (`/etc/systemd/system/`)

Installs production-hardened unit files (`NoNewPrivileges=true`, `PrivateTmp=true`, `UMask=0077`, `TimeoutStopSec=15`, `Restart=on-failure`) rendered from `deploy/systemd/ai-gateway.service` and `deploy/systemd/cli-bridge.service`.

Run as your normal user **without outer `sudo`** so dependencies, build artifacts, `data/`, and `.env` remain owned by your non-root account (`install.sh` invokes `sudo` only to install unit files and run `systemctl`):

```bash
./scripts/linux/install.sh --systemd-system

# (Optional) If running from a root shell or targeting a dedicated non-root user:
# sudo ./scripts/linux/install.sh --systemd-system --user ai-gateway

# Inspect status & logs:
sudo systemctl status ai-gateway cli-bridge
sudo journalctl -u ai-gateway -f
```

### Option A3 — Non-systemd Linux (Alpine, Containers, OpenRC, WSL2 without systemd)

Use the portable PID-based process scripts (PIDs in `.run/`, logs in `.run/logs/`):

```bash
./scripts/linux/install.sh
./scripts/linux/start.sh              # starts ai-gateway (:8787) + cli-bridge (:8790)
./scripts/linux/start.sh --no-bridge  # starts ai-gateway (:8787) only
./scripts/linux/status.sh             # checks PIDs + /healthz on 8787 & 8790
./scripts/linux/stop.sh               # graceful SIGTERM drain (15s) before SIGKILL
```

### Updating a Native Deployment

Pulls fast-forward commits, reinstalls frozen dependencies, rebuilds all packages, and automatically restarts whichever mode is active (systemd system, systemd user, or `.run/` PIDs):

```bash
./scripts/linux/update.sh
```

---

## 3. Deployment Mode B: Docker / Podman Compose on Linux + Native Host CLI Bridge

`docker-compose.yml` includes `extra_hosts: ["host.docker.internal:host-gateway"]` so Docker Engine and Podman on Linux reach host services cleanly without breaking Docker Desktop on Windows/macOS.

1. **Create `.env` and start `ai-gateway` in Docker/Podman:**
   - For **Zero-YAML mode**, comment out the `./config/gateway.yaml:/app/config/gateway.yaml:ro` line in `docker-compose.yml` (or copy `config/gateway.example.yaml` to `config/gateway.yaml`).
   ```bash
   cp .env.example .env
   # Fill ADMIN_MASTER_KEY and ENCRYPTION_MASTER_KEY in .env, then:
   chmod 600 .env
   docker compose up -d --build
   ```
2. **(Optional) Run `cli-bridge` natively on the Linux host so containerized `ai-gateway` can use host CLIs:**
   - Generate a strong bridge token (at least 16 characters — `cli-bridge` refuses to bind non-loopback without one):
     ```bash
     openssl rand -hex 24
     ```
   - Set in `.env` (for both the container's `/admin/cli-bridge/*` proxy and the host `cli-bridge` process):
     ```env
     CLI_BRIDGE_URL=http://host.docker.internal:8790
     CLI_BRIDGE_API_KEY=<your-generated-token>
     CLI_BRIDGE_HOST=0.0.0.0
     CLI_BRIDGE_PORT=8790
     ```
   - Start `cli-bridge` on the host (systemd or `./scripts/linux/install.sh` + `node packages/cli-bridge/dist/index.js`).
   - **Important firewall rule:** Restrict TCP port `8790` to loopback and the Docker bridge subnet (e.g. `docker0` / `172.16.0.0/12`) so `cli-bridge` is **never** exposed to the public internet (see Section 6).
   - In the Web UI (**Providers → Add from preset → Host CLI Bridge**), set `baseUrl` to `http://host.docker.internal:8790/v1` and add `CLI_BRIDGE_API_KEY` as its upstream key.

---

## 4. Headless Linux VPS (No Browser)

### 4.1 Open the Web UI securely over SSH tunnel (zero public ports)

Keep `HOST=127.0.0.1` in `.env` on the VPS, then run this from your local laptop/desktop:

```bash
ssh -N -L 8787:127.0.0.1:8787 user@your-vps-ip
```

Now open **`http://127.0.0.1:8787/ui/`** in your local browser. All traffic (including Admin login and SSE streams) travels encrypted over SSH.

### 4.2 OAuth login for CLIs on a headless server

You can authenticate `codex`, `claude`, `gemini`, `opencode`, and `agy` without a GUI on the server:

1. **Recommended — Interactive Login Modal in Web UI (`/ui/cli-accounts`):**
   - Connect to `/ui/` via the SSH tunnel above (or HTTPS reverse proxy).
   - Open **CLI Accounts**, click **Install** for `claude` / `gemini` / `codex` / `opencode` (installs into `~/.ai-gateway/cli-tools` with zero `sudo`), then **Add account → Login**.
   - The modal captures the `auth_url` and `device_code` over SSE: click **Open sign-in page** in your local browser, complete OAuth, and paste the authorization code back into the modal (sent directly to stdin, never logged).

2. **CLI-specific notes for headless servers:**
   - **`codex`**: Uses device authorization (`codex login --device-auth`) — works natively on headless servers with zero localhost callback needed.
   - **`claude`**: Prints an OAuth URL (`claude auth login`) and accepts the pasted authorization code in stdin.
   - **`gemini`**: Launches with `NO_BROWSER=true` and prints an authorization URL + code prompt.
   - **`opencode`**: Supports `opencode auth login` (provider API keys or device/OAuth flow).
   - **`agy`**: Uses `agy login --no-browser` and prints a sign-in URL + code prompt.
   - **If a CLI falls back to a localhost OAuth callback port** (e.g. `http://localhost:1455/callback` shown in the `redirect_uri=` query param), open a second SSH local forward for that port (`ssh -N -L 1455:127.0.0.1:1455 user@your-vps-ip`) before finishing the browser redirect.

---

## 5. HTTPS Reverse Proxy (SSE-Optimized)

When exposing the gateway on a domain, bind `ai-gateway` to loopback only (`HOST=127.0.0.1`) and enable proxy-aware security settings in `.env`:

```env
HOST=127.0.0.1
TRUST_PROXY=true
COOKIE_SECURE=true
```

- `TRUST_PROXY=true` ensures admin login rate limiting keys on the real client IP from `X-Forwarded-For` / `X-Real-IP` rather than bucketing all users under `127.0.0.1`.
- `COOKIE_SECURE=true` marks the `ai_gw_session` admin cookie as `Secure` over HTTPS.

Both sample configs disable response buffering so SSE streams (`/v1/chat/completions`, `/v1/messages`, Playground, CLI install/login logs) flush token-by-token immediately.

### Option 1 — Caddy (Automatic Let's Encrypt HTTPS)

Template: [`deploy/reverse-proxy/Caddyfile.example`](../deploy/reverse-proxy/Caddyfile.example) (uses `flush_interval -1`).

```bash
sudo cp deploy/reverse-proxy/Caddyfile.example /etc/caddy/Caddyfile
sudo sed -i 's/gateway.example.com/your-domain.com/g' /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

### Option 2 — Nginx + Certbot

Template: [`deploy/reverse-proxy/nginx.conf.example`](../deploy/reverse-proxy/nginx.conf.example) (uses `proxy_buffering off`, `proxy_cache off`, `proxy_read_timeout 600s`, `X-Accel-Buffering: no`, and HTTP/1.1 keepalive / WebSocket upgrade).

```bash
# Debian / Ubuntu:
sudo cp deploy/reverse-proxy/nginx.conf.example /etc/nginx/sites-available/ai-gateway.conf
sudo ln -sf /etc/nginx/sites-available/ai-gateway.conf /etc/nginx/sites-enabled/ai-gateway.conf

# Fedora / RHEL / Rocky / Arch / openSUSE / Alpine:
sudo cp deploy/reverse-proxy/nginx.conf.example /etc/nginx/conf.d/ai-gateway.conf

# Obtain TLS certificate, validate, and reload:
sudo certbot certonly --nginx -d your-domain.com
sudo nginx -t && sudo systemctl reload nginx
```

---

## 6. Security & Firewall Checklist

- **Bind locally behind reverse proxy / SSH tunnel:** Set `HOST=127.0.0.1` in `.env` so port `8787` is unreachable directly from the internet.
- **Never expose `cli-bridge` (port `8790`) publicly:** Keep `CLI_BRIDGE_HOST=127.0.0.1` for native setups. If using Docker + host bridge (`CLI_BRIDGE_HOST=0.0.0.0`), require a strong `CLI_BRIDGE_API_KEY` (>= 16 chars) and block external access to `8790/tcp` in the firewall.
- **Verify secret & profile file permissions:**
  - `.env`: `chmod 600 .env`
  - `data/cli-profiles` & `accounts.json`: automatically enforced to `0700` / `0600` on Linux
  - `.run/` & `.run/logs/`: created with `0700`
- **Firewall rules (UFW — Ubuntu/Debian):**
  ```bash
  sudo ufw default deny incoming
  sudo ufw default allow outgoing
  sudo ufw allow OpenSSH
  sudo ufw allow 80/tcp
  sudo ufw allow 443/tcp
  # Only if Docker container needs host cli-bridge:
  sudo ufw allow in on docker0 to any port 8790 proto tcp
  sudo ufw enable
  ```
- **Firewall rules (firewalld — Fedora/RHEL/Rocky/openSUSE):**
  ```bash
  sudo firewall-cmd --permanent --add-service=ssh
  sudo firewall-cmd --permanent --add-service=http
  sudo firewall-cmd --permanent --add-service=https
  # Only if Docker container needs host cli-bridge:
  sudo firewall-cmd --permanent --zone=trusted --add-interface=docker0
  sudo firewall-cmd --reload
  ```
