# Getting Started

This guide walks you through installing **Unified AI Provider (`ai-gateway`)** on Windows, Linux, or Docker, configuring `.env`, signing in to the Web UI for the first time, and creating your first Provider, Model Alias, and Virtual Key.

---

## 1. Prerequisites

- **Local run:** Node.js **22 LTS+** and `pnpm` (v10+, auto-managed via `corepack`).
- **Docker run:** Docker Engine / Docker Desktop with Docker Compose v2.
- At least one upstream API key (OpenAI, Anthropic, Gemini, OpenRouter, OpenCode Zen/Go, local Ollama, or locally authenticated CLIs via Host CLI Bridge).

> **Zero-YAML Mode:** `ai-gateway` boots cleanly with **only `.env`** — no `config/gateway.yaml` is required. If you also provide `config/gateway.yaml`, database records managed through the Web UI always take precedence over YAML.

---

## 2. Installation

### 2.1 Windows (PowerShell)

1. Install dependencies using Corepack (`corepack.cmd pnpm` avoids missing global `pnpm` shim issues):

   ```powershell
   corepack.cmd pnpm install
   ```

2. Create `.env` and generate strong random keys:

   ```powershell
   Copy-Item .env.example .env
   node -e "console.log('ADMIN_MASTER_KEY=' + require('crypto').randomBytes(24).toString('hex'))"
   node -e "console.log('ENCRYPTION_MASTER_KEY=' + require('crypto').randomBytes(32).toString('hex'))"
   ```

   Paste the generated values into `.env`.

3. Build and start the gateway (builds server `dist/`, dashboard `web/dist/`, and sidecar `packages/cli-bridge/dist/`):

   ```powershell
   corepack.cmd pnpm build
   corepack.cmd pnpm start
   ```

4. *(Optional)* Start the **Host CLI Bridge** sidecar in a second terminal if you want to manage and route through local CLIs (`agy`, `claude`, `gemini`, `codex`, `opencode`):

   ```powershell
   corepack.cmd pnpm dev:bridge
   ```

5. *(Optional)* Frontend + backend hot-reload development mode:

   ```powershell
   # Terminal 1 — Backend API (:8787)
   corepack.cmd pnpm dev

   # Terminal 2 — Vite Web UI (:5173, proxies /admin and /healthz -> :8787)
   corepack.cmd pnpm dev:web
   ```

### 2.2 Linux (Multi-Distro Native & VPS)

For native Linux installations across **Ubuntu/Debian, Fedora/RHEL/Rocky, Arch, openSUSE, Alpine (non-systemd), WSL2, and headless VPS**, use the multi-distro installer:

```bash
./scripts/linux/install.sh --systemd-user
grep "^ADMIN_MASTER_KEY=" .env
```

For full distro prerequisites, system-level `systemd` units, Caddy/Nginx SSE reverse proxy templates, SSH tunneling, and Docker-on-Linux + Host CLI Bridge setup, follow **[Linux Deployment & Operations Guide](./linux-deploy.md)**.

### 2.3 Docker Compose

The multi-stage `Dockerfile` builds the Web UI (`web/dist`) and TypeScript server (`dist/`) into a non-root `node:22-slim` image (`packages/cli-bridge` is excluded via `.dockerignore`).

1. Prepare `.env`:

   ```bash
   cp .env.example .env
   openssl rand -hex 24   # -> ADMIN_MASTER_KEY
   openssl rand -hex 32   # -> ENCRYPTION_MASTER_KEY
   ```

2. For pure **Zero-YAML mode** in Docker, remove or comment out the `./config/gateway.yaml:/app/config/gateway.yaml:ro` bind mount in `docker-compose.yml` (or keep it if using a YAML baseline).

3. Build and start:

   ```bash
   docker compose up -d --build
   docker compose ps
   curl -s http://localhost:8787/healthz
   curl -I http://localhost:8787/        # 302 Location: /ui/
   ```

4. Running Admin CLI commands inside the container:

   ```bash
   docker compose exec ai-gateway node dist/cli/index.js key create --name cursor --models smart,code
   docker compose exec ai-gateway node dist/cli/index.js key list
   docker compose exec ai-gateway node dist/cli/index.js usage --days 7
   ```

> **Reaching host services from Docker:** `docker-compose.yml` maps `host.docker.internal:host-gateway`. Point Ollama or Host CLI Bridge base URLs to `http://host.docker.internal:<port>/v1` when `ai-gateway` runs in Docker, and `http://127.0.0.1:<port>/v1` when running directly on the host.

---

## 3. Environment Configuration (`.env`)

| Variable | Required | Default | Purpose |
| :--- | :---: | :--- | :--- |
| `ADMIN_MASTER_KEY` | Yes | — | Admin login key (minimum **32 characters**). Used for `/ui/` sign-in and `Authorization: Bearer` admin API calls. |
| `ENCRYPTION_MASTER_KEY` | Recommended | — | **64-char hex** (or 32-byte base64) key for AES-256-GCM encryption of upstream API keys stored in SQLite. Required to add keys via Web UI. |
| `PORT` | No | `8787` | HTTP listen port for `ai-gateway`. |
| `HOST` | No | `0.0.0.0` | Bind address (`127.0.0.1` recommended behind a local reverse proxy). |
| `DATABASE_PATH` | No | `./data/gateway.sqlite` | SQLite WAL database file path. |
| `CONFIG_PATH` | No | `./config/gateway.yaml` | Optional YAML baseline config path (skipped silently if absent). |
| `LOG_LEVEL` | No | `info` | `debug` \| `info` \| `warn` \| `error`. Secrets and prompt content are redacted by default. |
| `CLI_BRIDGE_URL` | No | `http://127.0.0.1:8790` | Host CLI Bridge target URL for `/admin/cli-bridge/*`. |
| `CLI_BRIDGE_API_KEY` | No | — | Shared secret for Host CLI Bridge (mandatory `>= 16` chars if the bridge binds non-loopback `0.0.0.0`). Never exposed to browsers. |
| `COOKIE_SECURE` | No | Auto | Set `true` when serving `/ui/` exclusively over HTTPS. |
| `TRUST_PROXY` | No | `false` | Set `true` behind Caddy/Nginx so client IPs and `X-Forwarded-Proto` are honored. |

---

## 4. First Login to the Web UI (`/ui/`)

1. Open **`http://localhost:8787/`** (redirects `302` to **`http://localhost:8787/ui/`**).
2. Enter your `ADMIN_MASTER_KEY` and sign in.
3. The gateway verifies the key in constant time (`crypto.timingSafeEqual`) and issues an HMAC-signed `HttpOnly; SameSite=Strict` session cookie (`ai_gw_session`, 12-hour TTL). Your master key is never stored in `localStorage` or `sessionStorage`.

---

## 5. Step-by-Step First Configuration

### Step 1 — Add a Provider

1. Navigate to **Providers & routing → Providers**.
2. Click **Add from preset** to choose from built-in presets:
   - **OpenAI** (`https://api.openai.com/v1`)
   - **Anthropic** (`https://api.anthropic.com`)
   - **Google Gemini** (`https://generativelanguage.googleapis.com`)
   - **OpenCode Zen** / **OpenCode Go** (`https://opencode.ai/zen/v1`)
   - **OpenRouter** (`https://openrouter.ai/api/v1`)
   - **Ollama (Local)** (`http://127.0.0.1:11434/v1` locally, or `http://host.docker.internal:11434/v1` in Docker)
   - **Host CLI Bridge** (`http://127.0.0.1:8790/v1`, default `timeoutMs: 120000`)
   - **External Bridge** (OpenAI-compat or Anthropic)
3. *(Optional)* Adjust **Connect timeout (`timeoutMs`)** per provider (`1,000`–`600,000` ms). Global default is **60s** (`60000` ms); slower reasoning or CLI bridge providers can use **120s** (`120000` ms) or higher.

### Step 2 — Add & Test Upstream Keys

1. Switch to the **Upstream keys** tab and click **Add key**.
2. Select the provider, give the key a label (e.g. `primary`, `backup-2`), and paste the upstream API key.
   - Keys are encrypted immediately with **AES-256-GCM**. Listing keys only reads `key_hint` and never decrypts secrets.
   - You can attach multiple keys per provider for automatic round-robin rotation and cooldown failover.
3. Click **Test key** to run a 0-token connectivity probe (`HTTP 200`, latency, model count).

### Step 3 — *(Optional)* Configure Host CLI Accounts

If you run `packages/cli-bridge`:

1. Open **CLI Accounts (`/ui/cli-accounts`)**.
2. Click **Install** / **Update** on `claude`, `gemini`, `codex`, or `opencode` (streams live SSE logs with no Admin/UAC on Windows), or follow the manual link for `agy`.
3. Click **Add account** → **Sign in** to create isolated multi-account profiles.
4. Click **Use in alias** to jump directly into the alias editor with the **3-dropdown Alias Picker** (`CLI` / `Account` / `Model`).

### Step 4 — Create Model Aliases (with Fallback Order)

1. Switch to **Providers & routing → Model aliases** and click **Create alias**.
2. Name the alias (for example `smart`, `fast`, or `code`) and add one or more ordered targets:
   - Primary target: e.g. `openai` → `gpt-6-luna` (or `anthropic` → `claude-sonnet-4-5`)
   - Fallback target: e.g. `gemini` → `gemini-2.5-pro`
3. Changes apply immediately via **atomic hot-reload** without dropping active `KeyPool` cooldowns.
4. You can also route directly to any provider without creating an alias using `<provider-id>/<model-name>` (e.g. `openai/gpt-4.1`, `anthropic/claude-sonnet-4-5`).

### Step 5 — Create a Virtual Key

1. Go to **Virtual keys** and click **Create key** (or run `pnpm cli -- key create --name dev --models smart,code`).
2. Optionally restrict **Allowed models**, **RPM limit**, and **Monthly budget (USD)**.
3. Copy the plaintext `vkey_...` immediately — it is shown **only once** and stored exclusively as a SHA-256 hash.

### Step 6 — Verify in Chat Playground

1. Open **Chat playground (`/ui/playground`)**.
2. Select a model alias or direct route, choose protocol (**OpenAI** or **Anthropic**), leave **Temperature** at **Default** (or set `>= 1.0` when needed), and send a test prompt.
3. Inspect the live Markdown response and telemetry badges (`Provider`, `Resolved model`, `Fallbacks`, `TTFT`, `Latency`, `Tokens`, `Cost`).

Next: connect **OpenCode / Orca**, **Claude Code**, **Cursor**, **OpenAI SDK**, or **cURL** using **[Client Integration Guides](./client-guides.md)**.

---

## 6. HTTP API Reference

| Method & Path | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /` | Public | Redirects `302` to `/ui/` |
| `GET /ui/*` | Public | Serves React 19 Web UI SPA |
| `GET /healthz` | Public | SQLite liveness check, uptime, loaded provider count |
| `GET /v1/models` | `Bearer vkey_...` | List aliases and models allowed for the Virtual Key |
| `POST /v1/chat/completions` | `Bearer vkey_...` | OpenAI Chat Completions (non-stream, SSE, tools, `reasoning_effort`) |
| `POST /v1/responses` | `Bearer vkey_...` | OpenAI Responses API pass-through (non-stream & SSE, `openai` / `openai_compat`) |
| `POST /v1/messages` | `x-api-key` or `Bearer vkey_...` | Anthropic Messages API (Fast-Path Pass-Through or translated SSE) |
| `POST /v1/messages/count_tokens` | `x-api-key` or `Bearer vkey_...` | Token counting (upstream forward or heuristic) |
| `POST /admin/auth/login` | Public (rate-limited) | Exchange `ADMIN_MASTER_KEY` for `HttpOnly` session cookie |
| `POST /admin/auth/logout` | Cookie / Bearer | Clear session cookie |
| `GET /admin/auth/me` | Cookie / Bearer | Inspect active admin session |
| `GET /admin/presets` | Cookie / Bearer | Provider preset catalog |
| `GET/POST/PATCH/DELETE /admin/providers` | Cookie / Bearer | Dynamic providers CRUD (`timeoutMs`, headers, base URL) |
| `GET/POST/PATCH/DELETE /admin/credentials` | Cookie / Bearer | Encrypted upstream keys CRUD (never decrypts on list) |
| `POST /admin/credentials/:id/test` | Cookie / Bearer | 0-token upstream connectivity & key probe |
| `GET/POST/PATCH/DELETE /admin/aliases` | Cookie / Bearer | Model aliases & ordered fallback targets CRUD |
| `GET/POST/DELETE /admin/virtual-keys` | Cookie / Bearer | Virtual key lifecycle |
| `GET /admin/usage` | Cookie / Bearer | Aggregated requests, tokens, latency, TTFT, and cost |
| `GET /admin/logs` | Cookie / Bearer | Paginated metadata-only request logs |
| `POST /admin/playground/chat` | Cookie / Bearer | Streaming / non-stream playground tester (`source=playground`) |
| `/admin/cli-bridge/*` | Cookie / Bearer | Thin admin proxy to Host CLI Bridge (health, CLIs, install jobs, accounts, login) |
