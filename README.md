# Unified AI Provider (`ai-gateway`)

A self-hosted **AI Gateway** built on **Node.js 22 LTS**, **TypeScript**, **Hono**, **Drizzle ORM**, **SQLite (WAL)**, and a built-in **React 19 Web UI Dashboard (`/ui/`)**. Run it natively on Windows/Linux or in a single Docker container to expose OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), and Anthropic Messages (`/v1/messages`) behind one resilient, auditable control plane.

```text
Browser (/ui/) ── HttpOnly session cookie ────────────────────────────┐
OpenCode / Orca / Cursor / SDKs ── Bearer vkey_... ──────────────┐    │
Claude Code / Anthropic SDK ── x-api-key vkey_... ──────────┐    │    │
                                                            ▼    ▼    ▼
┌────────────────────────────────────────────────────────────────────────────┐
│  Hono Server (:8787)                                                       │
│   ├── /ui/*                 React 19 Dashboard (6 views incl. CLI Accts)   │
│   ├── /v1/chat/completions  OpenAI Chat Completions (SSE, tools, reasoning)│
│   ├── /v1/responses         OpenAI Responses Pass-Through (SSE & JSON)     │
│   ├── /v1/messages          Anthropic Fast-Path & Cross-Provider SSE       │
│   ├── /admin/cli-bridge/*   Thin Admin Proxy -> Host CLI Bridge (:8790)    │
│   └── /admin/*              Dynamic Providers, AES-256-GCM Keys, Aliases   │
│                                                                            │
│  Core Pipeline: Atomic Runtime Snapshot -> Router -> KeyPool Cooldowns     │
│                 -> Pre-First-Byte Fallback -> Async SQLite WAL UsageQueue  │
└────────────────────────────────────────────────────────────────────────────┘
                                   │  Canonical IR + AbortSignal
                                   ▼
Upstreams: OpenAI | Anthropic | Google Gemini | OpenAI-Compatible
           (OpenCode Zen/Go, OpenRouter, Ollama, Host CLI Bridge :8790)
```

---

## Feature Highlights (`v1.0` → `v1.3`)

| Release | Key Capabilities |
| :--- | :--- |
| **v1.0** | Headless gateway on Node 22 + SQLite WAL; OpenAI/Anthropic/Gemini/OpenAI-compat upstream adapters; SHA-256 Virtual Keys (model allowlists, RPM, monthly budget); KeyPool round-robin & circuit breaker; strict pre-first-byte fallback; end-to-end `AbortSignal`; async `UsageQueue`; Docker Compose. |
| **v1.1** | Zero-YAML dynamic SQLite config with atomic hot-reload (preserving KeyPool cooldowns); AES-256-GCM encrypted upstream keys & 0-token key probe; React 19 Web UI (`/ui/`) with analytics, Virtual Keys, Providers/Aliases, Request Logs, and Chat Playground; HMAC `HttpOnly` session auth + CSRF guard; inbound Anthropic `/v1/messages` & `/v1/messages/count_tokens`. |
| **v1.2** | Standalone **Host CLI Bridge** sidecar (`packages/cli-bridge`) wrapping 5 official host CLIs (`agy`, `claude`, `gemini`, `codex`, `opencode`) behind an OpenAI-compatible API with hardened `shell: false` + `stdin`-only execution and `host-cli-bridge` preset. |
| **v1.3** | 1-click CLI installer & Multi-Account quota rotation (`429`/`401` failover, pinned `<driver>@<label>`) with 1-click sign-in & 3-dropdown Alias Picker; multi-distro Linux deploy scripts (`scripts/linux/`), `systemd` & Caddy/Nginx templates; `POST /v1/responses` pass-through; `reasoning_effort` auto-`none` for tool calls; per-provider `timeoutMs` (`60s`/`120s`); `gpt-6` pricing; Playground Markdown & Temperature Default (`min 1.0`). |

---

## 3-Minute Quick Start

Prerequisites: **Node.js 22 LTS+** (with `pnpm` / `corepack`) or **Docker Compose v2**. No `config/gateway.yaml` is required (**Zero-YAML mode** works out of the box).

### Windows (PowerShell)

```powershell
corepack.cmd pnpm install
Copy-Item .env.example .env
# Generate and paste into .env:
node -e "console.log('ADMIN_MASTER_KEY=' + require('crypto').randomBytes(24).toString('hex'))"
node -e "console.log('ENCRYPTION_MASTER_KEY=' + require('crypto').randomBytes(32).toString('hex'))"

corepack.cmd pnpm build
corepack.cmd pnpm start
```

### Linux (Multi-Distro Installer)

```bash
./scripts/linux/install.sh --systemd-user
grep "^ADMIN_MASTER_KEY=" .env
```

Supports Ubuntu/Debian, Fedora/RHEL/Rocky, Arch, openSUSE, Alpine (non-systemd), and WSL2 — see [docs/linux-deploy.md](docs/linux-deploy.md).

### Docker Compose

```bash
cp .env.example .env
# Set ADMIN_MASTER_KEY (>=32 chars) and ENCRYPTION_MASTER_KEY (64-char hex) in .env
docker compose up -d --build
curl -s http://localhost:8787/healthz
```

Open **`http://localhost:8787/`** (redirects to **`/ui/`**), sign in with `ADMIN_MASTER_KEY`, add a provider + key, create a Virtual Key, and connect your AI tools.

---

## Documentation Hub

| Document | Description |
| :--- | :--- |
| **[Getting Started](docs/getting-started.md)** | Full installation for Windows, Linux & Docker, `.env` reference, first Web UI login, Providers/Aliases/Virtual Keys, Host CLI Bridge, and HTTP API reference. |
| **[Client Integration Guides](docs/client-guides.md)** | Copy-paste setups for **OpenCode / Orca** (Responses API vs Chat Completions), **Claude Code**, **Cursor**, **OpenAI SDK**, and **cURL**. |
| **[Linux Deployment & Operations](docs/linux-deploy.md)** | Multi-distro setup, `scripts/linux/` lifecycle commands, `systemd` units, Caddy/Nginx SSE reverse proxy templates, SSH tunneling, and Docker-on-Linux + CLI Bridge. |
| **[Releasing & Versioning](docs/releasing.md)** | SemVer & Conventional Commits rules, monorepo version bump checklist, `pnpm release:check`, GitHub Actions tag release flow, and hotfix process. |
| **[CHANGELOG.md](CHANGELOG.md)** | Release history following Keep a Changelog (`v1.0.0` → `v1.3.0` & `Unreleased`). |

### Architecture & Technical Specifications

- [docs/spec.md](docs/spec.md) — v1.0 MVP Architecture & Core Invariants
- [docs/spec-v1.1.md](docs/spec-v1.1.md) — v1.1 Dynamic DB Config, Anthropic Messages API & Web UI
- [docs/spec-v1.2.md](docs/spec-v1.2.md) — v1.2 Host CLI Bridge Sidecar
- [docs/spec-v1.3.md](docs/spec-v1.3.md) — v1.3 CLI Installer & Multi-Account Manager

---

## Development & Verification Commands

```bash
pnpm dev            # Backend Hono watch mode (:8787)
pnpm dev:web        # Vite Web UI dev server (:5173, proxies /admin -> :8787)
pnpm dev:bridge     # Host CLI Bridge sidecar watch mode (:8790)
pnpm release:check  # Verify monorepo versions, CHANGELOG.md, and Linux script LF endings
pnpm typecheck      # tsc --noEmit across server, web/, and packages/cli-bridge/
pnpm lint           # biome check . across the monorepo
pnpm test           # vitest run (unset CODEX_HOME if set in your environment)
pnpm build          # Build dist/, web/dist/, and packages/cli-bridge/dist/
```

On Windows PowerShell without a global `pnpm` shim, prefix commands with `corepack.cmd pnpm`.
