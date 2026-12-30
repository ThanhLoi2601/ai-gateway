# Unified AI Provider (AI Gateway) — v1.3

A self-hosted **AI Gateway** built on **Node.js 22 LTS**, **TypeScript**, **Hono**, **Drizzle ORM**, **SQLite (WAL)**, and a built-in **React 19 Web UI Dashboard (`/ui`)**. It runs in a single Docker container and exposes both OpenAI-compatible (`/v1/chat/completions`, `/v1/models`) and Anthropic Messages (`/v1/messages`, `/v1/messages/count_tokens`) APIs in front of multiple official upstream providers and the optional Host CLI Bridge sidecar (`packages/cli-bridge`).

```text
Browser (/ui/) ── HttpOnly session cookie ────────────────────────┐
Clients (Cursor / OpenCode / OpenAI SDK) ── Bearer vkey_... ──┐  │
Claude Code / Anthropic SDK ── x-api-key vkey_... ─────────┐  │  │
                                                           ▼  ▼  ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  Hono Server (:8787)                                                      │
│   ├── /ui/*                 React 19 Dashboard (6 views incl. CLI Accts)  │
│   ├── /v1/messages          Fast-Path Pass-Through & Cross-Provider SSE   │
│   ├── /v1/chat/*            OpenAI Chat Completions (stream & tools)      │
│   ├── /admin/cli-bridge/*   Thin Admin Proxy -> Host CLI Bridge (:8790)   │
│   └── /admin/*              Dynamic Providers, AES-256-GCM Keys, Aliases  │
│                                                                           │
│  Core Pipeline: Atomic Runtime Snapshot -> Router -> KeyPool Cooldowns    │
│                 -> First-Byte Fallback -> Async SQLite WAL UsageQueue     │
└───────────────────────────────────────────────────────────────────────────┘
                                  │  Canonical IR + AbortSignal
                                  ▼
Upstreams: Anthropic | Google Gemini | OpenAI | OpenAI-Compatible
           (OpenCode Zen/Go, OpenRouter, Ollama, Host CLI Bridge :8790)
```

---

## 1. Key Features (v1.1 – v1.3)

- **Zero-YAML & Dynamic SQLite Config:** Boot cleanly without `config/gateway.yaml`. Create/edit providers, encrypted upstream keys (`AES-256-GCM`), and ordered fallback aliases directly in the Web UI with atomic hot-reload that **preserves KeyPool cooldowns** for unchanged keys.
- **Built-in Web UI Dashboard (`/ui/`):** 6 screens served directly by Hono on the same port:
  1. **Overview:** Timeframe (`24h`/`7d`/`30d`) & key/provider filters, 4 KPI metrics, Recharts timeline & model/key breakdown charts.
  2. **Virtual keys:** Create scoped keys (allowed models, RPM, monthly budget), one-time plaintext reveal with **Claude Code**, **OpenAI SDK / Cursor**, and **OpenCode** snippets, instant revoke.
  3. **Providers & routing:** 3 tabs — **Providers** (with **Add from preset** and custom provider editor), **Upstream keys** (realtime KeyPool health, 0-token **Test key**, secret **Rotate**), and **Model aliases** (ordered fallback priority editor).
  4. **CLI Accounts (v1.3):** Manage the 5 host CLIs (`agy`, `claude`, `gemini`, `codex`, `opencode`) through the `/admin/cli-bridge/*` admin proxy — 1-click npm install/update with live SSE logs (no Admin/UAC on Windows), isolated multi-account profiles, interactive login modal (browser URL, device code, stdin authorization code), status probe, and offline guidance banner.
  5. **Request logs:** Paginated metadata-only audit log filtered by time range, virtual key, provider, model, status, and source (`API` / `Playground`).
  6. **Chat playground:** Multi-turn streaming tester with protocol toggle (`OpenAI` / `Anthropic`), **Stop** button (`AbortController`), and per-response telemetry (`Provider`, `Resolved model`, `Fallbacks`, `TTFT`, `Latency`, `Tokens`, `Cost`).
- **Multi-Account Quota Rotation (v1.3):** Round-robin rotation across `authenticated` + `healthy` CLI profiles with pre-first-byte failover on `429` quota errors (60s exponential backoff up to 15m) and `401` expired sessions, pinned `<driver>@<label>[/<model>]` targeting, and transparent fallback to the host's system default profile when 0 accounts exist.
- **Inbound Anthropic Messages API (`/v1/messages` & `/v1/messages/count_tokens`):** Plug **Claude Code** directly into the gateway with Fast-Path Pass-Through on Claude targets (preserving `anthropic-beta`, `cache_control`, extended `thinking` + `signature`) and strict SSE cross-provider translation fallback to Gemini/OpenAI.
- **Hardened Admin Auth:** Web UI authenticates via `POST /admin/auth/login` issuing an HMAC-signed `HttpOnly; SameSite=Strict` session cookie (with brute-force rate limiting and `X-Requested-With: fetch` CSRF enforcement on mutations). `ADMIN_MASTER_KEY` is never saved in `localStorage`/`sessionStorage`, and `CLI_BRIDGE_API_KEY` is never exposed to the browser.

---

## 2. Prerequisites

- **Local run:** Node.js **22 LTS+**, `pnpm` (v10+ or via `corepack`).
- **Docker run:** Docker Engine / Docker Desktop with Docker Compose v2.
- At least one upstream API key (or a local Ollama instance).

---

## 3. Quick Start (Zero-YAML Mode)

You can start `ai-gateway` with **only `.env`** — no `config/gateway.yaml` file is required.

### 3.1 Install dependencies

**Windows PowerShell:**
```powershell
corepack.cmd pnpm install
```

**macOS / Linux:**
```bash
corepack enable
pnpm install
```

### 3.2 Create `.env`

**Windows PowerShell:**
```powershell
Copy-Item .env.example .env
# Generate ADMIN_MASTER_KEY (at least 32 chars)
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
# Generate ENCRYPTION_MASTER_KEY (64-char hex, required for storing upstream keys in SQLite)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**macOS / Linux:**
```bash
cp .env.example .env
openssl rand -hex 24   # -> ADMIN_MASTER_KEY
openssl rand -hex 32   # -> ENCRYPTION_MASTER_KEY (required for DB upstream keys)
```

Set `ADMIN_MASTER_KEY` and `ENCRYPTION_MASTER_KEY` in `.env`. If you also want YAML baseline config alongside DB overrides, copy `config/gateway.example.yaml` to `config/gateway.yaml` (DB records always take precedence over YAML).

### 3.3 Build & start the gateway

**Windows PowerShell:**
```powershell
corepack.cmd pnpm build   # builds dist/ (server) and web/dist/ (dashboard)
corepack.cmd pnpm start
```

**macOS / Linux:**
```bash
pnpm build && pnpm start
```

Open **`http://localhost:8787/`** (redirects `302` to **`/ui/`**) and sign in with your `ADMIN_MASTER_KEY`.

### 3.4 Frontend + backend dev mode (hot reload)

Run backend and Vite dev server in two terminals (`web/vite.config.ts` proxies `/admin` and `/healthz` to `http://localhost:8787`):

```bash
# Terminal 1 (backend :8787)
pnpm dev

# Terminal 2 (Vite UI :5173)
pnpm dev:web
```

---

## 4. Setting Up Providers via Web UI Presets

### OpenCode Go / Zen Preset
1. Open **`http://localhost:8787/ui/providers`**.
2. Click **Add from preset**.
3. Select **OpenCode Zen** (`https://opencode.ai/zen/v1`, `openai_compat`) or **OpenCode Go** (adjust `baseUrl` if your plan uses a different endpoint).
4. Save the provider, switch to the **Upstream keys** tab, click **Add key**, paste your OpenCode API key (encrypted with AES-256-GCM), and click **Test key** to verify connectivity (`HTTP 200`, latency, model count).
5. Switch to **Model aliases**, click **Create alias** (for example `smart` or `code`), and order your primary and fallback targets.

### Plugging an External Proxy / Bridge (`host.docker.internal`)
`ai-gateway` intentionally keeps its core clean of reverse-engineered OAuth cookies or CLI subprocess hacks. When you run an external local HTTP proxy or bridge on the host machine:
1. Go to **Providers → Add from preset**.
2. Choose **External Bridge (OpenAI-compat)** (`http://host.docker.internal:8080/v1`) or **External Bridge (Anthropic)** (`http://host.docker.internal:8080`).
   - Inside Docker, `docker-compose.yml` configures `extra_hosts: ["host.docker.internal:host-gateway"]` so the container reaches your host port automatically.
   - When running directly on your machine (outside Docker), change `host.docker.internal` to `127.0.0.1` (same applies to **Ollama (Local)**).
3. Attach the bridge's token (or placeholder key if the bridge does not require auth) under **Upstream keys** and reference it in any alias or call `<provider>/<model>` directly.

### Host CLI Bridge & CLI Accounts (v1.2 – v1.3)
`packages/cli-bridge` (`@ai-gateway/cli-bridge`) is a standalone sidecar that runs directly on your host machine (Windows / macOS / Linux) to wrap officially installed and signed-in CLIs (**`agy`**, **`claude`**, **`gemini`**, **`codex`**, **`opencode`**) behind an OpenAI-compatible HTTP API and admin management endpoints. Core `ai-gateway` never spawns CLI subprocesses or reads host credentials — it only exposes a thin HTTP proxy under `/admin/cli-bridge/*`.

1. **Start the sidecar on the host (zero-YAML works out of the box):**
   - Windows PowerShell:
     ```powershell
     corepack.cmd pnpm dev:bridge
     ```
   - macOS / Linux:
     ```bash
     pnpm dev:bridge
     ```
   - Optional configuration: copy `packages/cli-bridge/cli-bridge.example.yaml` to `packages/cli-bridge/cli-bridge.yaml` (or pass `CLI_BRIDGE_CONFIG_PATH`), or override with env vars (`CLI_BRIDGE_HOST`, `CLI_BRIDGE_PORT`, `CLI_BRIDGE_API_KEY`, `CLI_BRIDGE_TOOLS_DIR`, `CLI_BRIDGE_PROFILES_DIR`, `CLI_BRIDGE_MAX_CONCURRENCY`, `CLI_BRIDGE_AGY_BIN`, `CLI_BRIDGE_CLAUDE_BIN`, `CLI_BRIDGE_GEMINI_BIN`, `CLI_BRIDGE_CODEX_BIN`, `CLI_BRIDGE_OPENCODE_BIN`). Leading `~` is expanded automatically in `toolsDir` and `profilesDir`.
   - On `ai-gateway`, `/admin/cli-bridge/*` resolves the target bridge from `CLI_BRIDGE_URL` (and optional `CLI_BRIDGE_API_KEY`), falling back to the active `host-cli-bridge` provider record or `http://127.0.0.1:8790`.
2. **1-click CLI install & update from the Web UI (`/ui/cli-accounts`):**
   - Open **CLI Accounts** in the sidebar to inspect all 5 drivers (`agy`, `claude`, `gemini`, `codex`, `opencode`), their installed version, pool health (`healthy / total`), and copyable suggested model string.
   - If `cli-bridge` is not running, the page displays an offline guidance card with the attempted `targetUrl`, a copyable `corepack.cmd pnpm dev:bridge` command, and **Retry connection**.
   - Click **Install** or **Update** on `claude`, `gemini`, `codex`, or `opencode` to run `node.exe <npm-cli.js> install --prefix <toolsDir>` with `shell: false` (avoiding Windows PowerShell `npm.ps1` execution policy errors and requiring **no Admin/UAC**). Live SSE logs stream into the **Install Log Drawer** with a **Cancel install** button, and the driver registry refreshes automatically upon success.
   - **`agy`** is distributed outside npm (`installMethod: 'manual'`); when missing, the card links to the official install guide.
3. **Multi-account profile isolation & interactive login:**
   - Click **Add account**, choose a driver, and enter a label (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$`, e.g. `personal`, `work-2`). Each account receives an isolated `profileDir` under `<profilesDir>/<driver>/<id>`. Metadata in `accounts.json` **never** stores passwords, API keys, or OAuth tokens.
   - Click **Login** / **Re-login** to open the **Interactive Login Modal**, which streams the CLI's official login flow (`agy login --no-browser`, `claude auth login`, `codex login --device-auth`, `gemini`, `opencode auth login`):
     - Click **Open sign-in page** when an `auth_url` is captured.
     - Copy the displayed `device_code` if the CLI uses device authorization.
     - Paste the authorization code into **Paste authorization code** and click **Send code** (cleared immediately from the input; never logged or echoed back over SSE).
   - Use **Check status** to run the driver's real status probe (`agy login --status`, etc.), toggle accounts **Active/Inactive**, or delete accounts (cleaning up `profileDir`).
   - **Windows `agy` Credential Manager note (`single-or-isolated`):** `agy` is marked `single-or-isolated`. If `agy.exe` on Windows stores tokens relative to `APPDATA`, multiple isolated accounts work independently; if it writes to a single global Windows Credential Manager entry, use at least 1 active `agy` account (or rely on separate providers/official API fallbacks).
4. **Model syntax & automatic `429`/`401` quota rotation:**
   - **Auto-rotation (default):** `<driver>` or `<driver>/<model>` (e.g. `agy`, `claude/sonnet`, `opencode/anthropic/claude-sonnet-4-5`).
     - With ≥ 1 configured account, `cli-bridge` round-robins across `isActive && status === 'authenticated'` accounts not in cooldown.
     - Pre-first-byte **`429` / quota** errors apply a **60s cooldown** (exponential backoff up to **15 minutes**) and rotate to the next healthy account.
     - Pre-first-byte **`401` / auth expired** errors mark the account `expired` and rotate to the next healthy account.
     - Post-first-byte errors never rotate silently; they emit a clean SSE error and close the stream.
     - With **0 configured accounts**, the driver falls back to the host's **System Default Profile** (100% compatible with v1.2).
   - **Pinned account:** `<driver>@<label>` or `<driver>@<label>/<model>` (e.g. `claude@work/sonnet`, `agy@personal`). Runs that exact account without rotating (`404` if missing, `503` if paused/unauthenticated, `429` if cooling down).
   - Observability headers returned on `/v1/chat/completions`: `X-Cli-Bridge-Driver`, `X-Cli-Bridge-Account` (`<label>` or `system-default`), and `X-Cli-Bridge-Rotations`.
5. **Connect it in the Web UI via the `Host CLI Bridge` preset:**
   - Open **Providers → Add from preset** and pick **Host CLI Bridge (agy / claude / gemini / codex / opencode)** (`type: openai_compat`).
   - **Local `ai-gateway` (outside Docker):** keep `http://127.0.0.1:8790/v1`.
   - **Dockerized `ai-gateway`:** change `baseUrl` to `http://host.docker.internal:8790/v1`, then start the host bridge with `CLI_BRIDGE_HOST=0.0.0.0` **and** a `CLI_BRIDGE_API_KEY` of at least **16 characters** (the bridge refuses to boot on non-loopback hosts without one). Add that same token as the provider's upstream key (or any placeholder string if running loopback-only without `CLI_BRIDGE_API_KEY`).
   - Reference models as `<driver>`, `<driver>/<model-id>`, or `<driver>@<label>/<model-id>` in **Model aliases** alongside official API fallbacks.
6. **Verify detected CLIs (optional CLI check):**
   ```bash
   curl -s http://127.0.0.1:8790/healthz
   curl -s http://127.0.0.1:8790/healthz?refresh=1   # rate-limited rescan
   curl -s http://127.0.0.1:8790/v1/models
   ```
   Missing CLIs are reported cleanly as `"status": "missing"` without crashing startup; calling a missing driver returns HTTP `503` (`cli_driver_unavailable`) so `ai-gateway` can fall back automatically to an official API provider.
7. **Safety & ToS Notes:**
   - Only use official CLIs that you personally installed and authenticated, in accordance with each provider's Terms of Service.
   - `cli-bridge` enforces `shell: false`, passes all prompts exclusively via `stdin`, runs every request inside an isolated empty temp `cwd` cleaned up on exit, strips gateway/bridge secrets from subprocess env, rejects client-side `tools`/`functions`/`tool_calls` (`400 tools_not_supported`), limits concurrency (`429 rate_limit_error`), and kills the full process tree on timeout or client disconnect (`AbortSignal`).
   - `packages/cli-bridge` is excluded from the `ai-gateway` Docker image via `.dockerignore`.

---

## 5. Connecting Clients

First create a Virtual Key (`vkey_...`) under **Virtual keys → Create key** (or via CLI: `pnpm cli -- key create --name claude-code`).

### Claude Code (`/v1/messages`)
Set **`ANTHROPIC_BASE_URL` without a `/v1` suffix** — Claude Code appends `/v1/messages` automatically:

**macOS / Linux:**
```bash
export ANTHROPIC_BASE_URL="http://localhost:8787"
export ANTHROPIC_API_KEY="vkey_..."
export ANTHROPIC_MODEL="smart"   # or claude-sonnet-4-5 / anthropic/claude-sonnet-4-5
claude
```

**Windows PowerShell:**
```powershell
$env:ANTHROPIC_BASE_URL = "http://localhost:8787"
$env:ANTHROPIC_API_KEY = "vkey_..."
$env:ANTHROPIC_MODEL = "smart"
claude
```

- When the resolved target is `anthropic`, `/v1/messages` runs **Fast-Path Pass-Through**, forwarding `anthropic-version` and `anthropic-beta`, preserving prompt caching (`cache_control`), extended thinking (`thinking` + `signature`), and tapping cache token usage without buffering SSE.
- When an alias falls back (or resolves) to `gemini` / `openai` / `openai_compat`, the gateway translates requests and emits strict Anthropic SSE block sequencing (`content_block_stop` before opening the next block).
- `POST /v1/messages/count_tokens` forwards to Anthropic directly or returns a deterministic heuristic count (`X-Gateway-Token-Count-Mode: heuristic`) for non-Anthropic targets.

### Cursor
1. Open **Settings → Models → OpenAI API Key**.
2. Set **OpenAI API Key** to your `vkey_...`.
3. Enable **Override OpenAI Base URL** and set it to `http://localhost:8787/v1`.
4. Add custom model names matching your aliases (e.g. `smart`, `fast`, `code`) or direct prefix routes (e.g. `anthropic/claude-sonnet-4-5`, `gemini/gemini-2.5-pro`).

### OpenCode
Add an OpenAI-compatible provider entry in `opencode.json`:
```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ai-gateway": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Unified AI Gateway",
      "options": {
        "baseURL": "http://localhost:8787/v1",
        "apiKey": "{env:AI_GATEWAY_VIRTUAL_KEY}"
      },
      "models": {
        "smart": { "name": "Gateway Smart" },
        "code": { "name": "Gateway Code" }
      }
    }
  }
}
```

### OpenAI SDK (Node.js / Python)
Point `baseURL` / `base_url` at `http://localhost:8787/v1` and pass `apiKey` / `api_key` as your `vkey_...`.

---

## 6. Docker Compose (Single-Container Multi-stage Build)

The 3-stage `Dockerfile` builds `web/dist` (`web-builder`), compiles the TypeScript server and prunes dev dependencies (`server-builder`), and copies `dist/`, `drizzle/`, and `web/dist/` into a minimal non-root `node:22-slim` image (`runner`).

1. Prepare `.env` with `ADMIN_MASTER_KEY` and `ENCRYPTION_MASTER_KEY`.
2. For **Zero-YAML mode** in Docker, remove or comment out the `./config/gateway.yaml:/app/config/gateway.yaml:ro` bind mount in `docker-compose.yml` (or keep it if using a YAML baseline).
3. Build and start:
   ```bash
   docker compose up -d --build
   docker compose ps
   docker compose logs -f
   ```
4. Verify:
   ```bash
   curl -s http://localhost:8787/healthz
   curl -I http://localhost:8787/        # 302 Location: /ui/
   ```
5. CLI inside the running container:
   ```bash
   docker compose exec ai-gateway node dist/cli/index.js key create --name cursor --models smart,code
   docker compose exec ai-gateway node dist/cli/index.js key list
   docker compose exec ai-gateway node dist/cli/index.js usage --days 7
   ```

### Linux Native Deployment & Operations (Multi-Distro)

For full Linux installation & operations across **Ubuntu/Debian, Fedora/RHEL/Rocky, Arch, openSUSE, Alpine (non-systemd), WSL2, and headless VPS** — including `scripts/linux/` (`install.sh`, `start.sh`, `stop.sh`, `status.sh`, `update.sh`), production `deploy/systemd/` units, SSE-optimized `deploy/reverse-proxy/` templates (Caddy / Nginx), SSH tunnel access, and Docker-on-Linux + Host CLI Bridge setup — see **[docs/linux-deploy.md](docs/linux-deploy.md)**.

---

## 7. Security & Architecture Invariants

- **Virtual Keys:** Stored solely as SHA-256 hex hashes; plaintext shown once at creation; revocation takes effect immediately (`401`). Monthly budget is checked before RPM consumption.
- **Admin Session Auth:** Constant-time comparison (`crypto.timingSafeEqual` on SHA-256 digests), HMAC-signed `HttpOnly; SameSite=Strict` cookie (`ai_gw_session`, 12h TTL), IP brute-force rate limit (`429 Retry-After`), and `X-Requested-With: fetch` CSRF header check on cookie-authenticated mutations. Bearer token remains supported for CLI/scripts.
- **Encryption at rest:** `provider_credentials.encrypted_secret` uses AES-256-GCM (`ENCRYPTION_MASTER_KEY`). `GET /admin/credentials` reads only `key_hint` and **never decrypts secrets**.
- **Header-only upstream auth & log redaction:** Gemini keys use `x-goog-api-key` (never URL query params). Sensitive headers, tokens, prompts, and completions are redacted from logs by default.
- **Strict first-byte fallback & `AbortSignal`:** Retries/fallbacks occur only before the first byte is emitted. Client disconnects cancel upstream streams immediately and halt fallback loops.
- **SQLite WAL & async usage queue:** Writes are batched asynchronously via `UsageQueue` and flushed on `SIGTERM`/`SIGINT`.

---

## 8. HTTP API Reference

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /` | Public | Redirects `302` to `/ui/` |
| `GET /ui/*` | Public | Serves Web UI SPA (`web/dist`) with `index.html` fallback |
| `GET /healthz` | Public | SQLite liveness check, uptime, loaded provider count |
| `GET /v1/models` | `Bearer vkey_...` | List aliases and direct models allowed for the key |
| `POST /v1/chat/completions` | `Bearer vkey_...` | OpenAI chat completions (non-stream, SSE, tools) |
| `POST /v1/messages` | `x-api-key` or `Bearer vkey_...` | Anthropic Messages API (Fast-Path or translated SSE) |
| `POST /v1/messages/count_tokens` | `x-api-key` or `Bearer vkey_...` | Token counting (upstream forward or heuristic) |
| `POST /admin/auth/login` | Public (rate-limited) | Exchange `ADMIN_MASTER_KEY` for `HttpOnly` session cookie |
| `POST /admin/auth/logout` | Cookie / Bearer | Clear session cookie |
| `GET /admin/auth/me` | Cookie / Bearer | Inspect current auth session |
| `GET /admin/presets` | Cookie / Bearer | Provider preset catalog |
| `GET/POST/PATCH/DELETE /admin/providers` | Cookie / Bearer | Dynamic providers CRUD (`409` if referenced unless `?force=true`) |
| `GET/POST/PATCH/DELETE /admin/credentials` | Cookie / Bearer | Encrypted upstream keys CRUD (never decrypts on list) |
| `POST /admin/credentials/:id/test` | Cookie / Bearer | 0-token upstream connectivity & key probe |
| `GET/POST/PATCH/DELETE /admin/aliases` | Cookie / Bearer | Model aliases & ordered fallback targets CRUD |
| `GET/POST/DELETE /admin/virtual-keys` | Cookie / Bearer | Virtual key lifecycle |
| `GET /admin/usage` | Cookie / Bearer | Aggregated requests, tokens, latency, TTFT, and cost |
| `GET /admin/logs` | Cookie / Bearer | Paginated metadata-only request logs |
| `POST /admin/playground/chat` | Cookie / Bearer | Streaming / non-stream test chat (`source=playground`) |
| `GET /admin/cli-bridge/healthz` | Cookie / Bearer | Proxy to Host CLI Bridge health check (`503 cli_bridge_offline` when down) |
| `GET /admin/cli-bridge/clis` | Cookie / Bearer | List 5 CLI runtimes, versions, install status, and account pool counts |
| `POST /admin/cli-bridge/clis/refresh` | Cookie / Bearer | Rescan host CLI binaries |
| `POST /admin/cli-bridge/clis/:driver/install` | Cookie / Bearer | Start whitelisted npm install/update job (`claude`/`gemini`/`codex`/`opencode`) |
| `GET /admin/cli-bridge/clis/jobs/:jobId/stream` | Cookie / Bearer | SSE stream for install job logs, status, and completion |
| `POST /admin/cli-bridge/clis/jobs/:jobId/cancel` | Cookie / Bearer | Cancel an active CLI install job |
| `GET/POST /admin/cli-bridge/accounts` | Cookie / Bearer | List (optional `?driver=`) or create isolated CLI account profiles |
| `PATCH/DELETE /admin/cli-bridge/accounts/:id` | Cookie / Bearer | Update label/active state or delete account + `profileDir` |
| `POST /admin/cli-bridge/accounts/:id/status` | Cookie / Bearer | Probe real CLI auth status for an account |
| `POST /admin/cli-bridge/accounts/:id/login/start` | Cookie / Bearer | Start interactive CLI login session |
| `GET /admin/cli-bridge/accounts/:id/login/:sessionId/stream` | Cookie / Bearer | SSE stream for login output, `auth_url`, `device_code`, and `done` |
| `POST /admin/cli-bridge/accounts/:id/login/:sessionId/input` | Cookie / Bearer | Forward authorization code to login process `stdin` (never logged) |
| `POST /admin/cli-bridge/accounts/:id/login/:sessionId/cancel` | Cookie / Bearer | Cancel an active interactive login session |

---

## 9. Development Verification Commands

```bash
pnpm typecheck   # tsc --noEmit (server + web/ + packages/cli-bridge/)
pnpm lint        # biome check . (server + web/ + packages/cli-bridge/)
pnpm test        # vitest run (root + packages/cli-bridge/)
pnpm test:bridge # vitest run packages/cli-bridge/tests
pnpm build       # builds dist/ (server), web/dist/ (web/), and packages/cli-bridge/dist/
pnpm build:bridge # builds packages/cli-bridge/dist/
pnpm dev         # Hono backend watch mode (:8787)
pnpm dev:web     # Vite dev server (:5173, proxies /admin -> :8787)
pnpm dev:bridge  # Host CLI Bridge sidecar watch mode (:8790)
```

On Windows PowerShell without global `pnpm` shim, prefix commands with `corepack.cmd pnpm`.
