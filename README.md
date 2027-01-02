<div align="center">

<img src="docs/assets/branding/banner.jpg" alt="AI Gateway — One Unified Local-First Gateway for Every AI Model & CLI" width="100%" />

<br />
<br />

[![Release v1.4.0](https://img.shields.io/badge/release-v1.4.0-0ea5e9?style=flat-square)](https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.4.0)
[![CI](https://github.com/ThanhLoi2601/ai-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/ThanhLoi2601/ai-gateway/actions/workflows/ci.yml)
[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22%20LTS-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://www.sqlite.org/wal.html)
[![Self-Hosted](https://img.shields.io/badge/license-Self--Hosted-6366f1?style=flat-square)](#documentation-hub)

<p>
  <a href="#which-path-do-i-need"><strong>Quick Start</strong></a> ·
  <a href="docs/user-guide.md"><strong>User Guide</strong></a> ·
  <a href="docs/client-guides.md"><strong>Client Guides</strong></a> ·
  <a href="docs/linux-deploy.md"><strong>Linux Deploy</strong></a> ·
  <a href="CHANGELOG.md"><strong>Changelog</strong></a>
</p>

</div>

---

**Unified AI Gateway (`ai-gateway`)** is a local-first, self-hosted AI control plane built on **Node.js 22 LTS**, **TypeScript**, **Hono**, **SQLite (WAL)**, and a built-in **React 19 Web UI (`/ui/`)**. Point every coding agent, IDE, and SDK to **one local endpoint** (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) to route across **OpenAI**, **Anthropic**, **Google Gemini**, **OpenAI-compatible APIs**, and **5 Pro CLI subscriptions** (`agy`, `claude`, `gemini`, `codex`, `opencode`) — complete with OpenAI `tool_calls`, multi-account quota rotation, pre-first-byte fallback, and encrypted key storage.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/branding/architecture-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/branding/architecture-light.svg" />
    <img src="docs/assets/branding/architecture-dark.svg" alt="AI Gateway Architecture Overview — Clients to Core (:8787) to Cloud APIs and Host CLI Bridge (:8790)" width="100%" />
  </picture>
</p>

---

## Visual Web UI Showcase

Manage providers, encrypted keys, 1-click CLI accounts, 3-dropdown model aliases, virtual keys, live chat testing, and request logs from **`http://localhost:8787/ui/`** — zero YAML required.

<p align="center">
  <img src="docs/assets/demo/ai-gateway-demo.gif" alt="AI Gateway Live Control Plane Walkthrough — Overview, 1-Click CLI Accounts, 3-Dropdown Alias Routing, Chat Playground & Request Logs" width="100%" />
  <br />
  <em><strong>Live Control Plane Walkthrough (v1.4):</strong> Overview metrics &rarr; 5 Pro CLI accounts &rarr; 3-dropdown alias routing &rarr; live Markdown Playground &rarr; Request Logs.</em>
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/assets/screenshots/02-overview.png">
        <img src="docs/assets/screenshots/02-overview.png" alt="Dashboard Overview — Usage, Cost & Latency" width="100%" />
      </a>
      <br />
      <strong>Dashboard Overview</strong> — Real-time requests, tokens, cost &amp; latency
    </td>
    <td width="50%" align="center">
      <a href="docs/assets/screenshots/04-cli-accounts.png">
        <img src="docs/assets/screenshots/04-cli-accounts.png" alt="CLI Accounts — 1-Click Install, Sign-In & Multi-Account Pool" width="100%" />
      </a>
      <br />
      <strong>CLI Accounts (1-Click)</strong> — Install, sign in &amp; rotate Pro CLI accounts
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/assets/screenshots/03-providers-routing.png">
        <img src="docs/assets/screenshots/03-providers-routing.png" alt="Providers & Routing — 3-Dropdown Alias Picker & Fallback" width="100%" />
      </a>
      <br />
      <strong>Providers &amp; 3-Dropdown Alias Picker</strong> — Encrypted keys &amp; fallback chains
    </td>
    <td width="50%" align="center">
      <a href="docs/assets/screenshots/06-playground.png">
        <img src="docs/assets/screenshots/06-playground.png" alt="Chat Playground — Streaming Markdown & Tool Testing" width="100%" />
      </a>
      <br />
      <strong>Chat Playground</strong> — Streaming Markdown, temperature &amp; live latency
    </td>
  </tr>
</table>

<p align="center">
  <em>See all 7 live screens &amp; step-by-step walkthroughs in the <a href="docs/user-guide.md"><strong>Visual User Guide (docs/user-guide.md)</strong></a>.</em>
</p>

---

## Which path do I need?

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/branding/paths-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/branding/paths-light.svg" />
    <img src="docs/assets/branding/paths-dark.svg" alt="Choose your deployment path: Local Desktop, Any Linux & VPS, or Docker Compose" width="100%" />
  </picture>
</p>

| Path | Best for | Setup |
| :--- | :--- | :--- |
| **[Path 1: Local Desktop](#path-1-local-desktop-windows--macos)** | Daily coding on Windows / macOS with Web UI + Host CLI Bridge (`agy`, `claude`, `gemini`, `codex`, `opencode`) | 3 commands |
| **[Path 2: Linux & VPS](#path-2-linux--vps-all-distros)** | Ubuntu, Debian, Fedora, Arch, Alpine, WSL2, or headless VPS with `systemd` & Caddy/Nginx | 1 command |
| **[Path 3: Docker Compose](#path-3-docker-compose)** | Isolated containerized deployment with persistent SQLite volume | 1 command |

> **Zero-YAML out of the box:** No `config/gateway.yaml` is required. Start the server, open `http://localhost:8787/ui/`, and configure everything visually.

### Path 1: Local Desktop (Windows / macOS)

Prerequisites: **Node.js 22 LTS+** with `corepack` / `pnpm`.

```powershell
# 1. Install dependencies & configure .env (set ADMIN_MASTER_KEY & ENCRYPTION_MASTER_KEY)
corepack.cmd pnpm install && Copy-Item .env.example .env

# 2. Build & start the AI Gateway (:8787)
corepack.cmd pnpm build && corepack.cmd pnpm start

# 3. (Optional) Start Host CLI Bridge (:8790) in a second terminal for 5 Pro CLIs
corepack.cmd pnpm dev:bridge
```

*(On macOS/Linux bash, use `pnpm` instead of `corepack.cmd pnpm` and `cp .env.example .env`. See [docs/getting-started.md](docs/getting-started.md) for key generation commands.)*

### Path 2: Linux & VPS (All Distros)

Supports Ubuntu/Debian, Fedora/RHEL/Rocky, Arch, openSUSE, Alpine (non-systemd), and WSL2:

```bash
./scripts/linux/install.sh --systemd-user
```

Full lifecycle commands (`start.sh`, `stop.sh`, `status.sh`, `update.sh`), `systemd` units, and SSE-ready Caddy/Nginx configs are in **[docs/linux-deploy.md](docs/linux-deploy.md)**.

### Path 3: Docker Compose

```bash
cp .env.example .env   # Set ADMIN_MASTER_KEY (>=32 chars) & ENCRYPTION_MASTER_KEY (64-char hex)
docker compose up -d --build
```

Verify health: `curl -s http://localhost:8787/healthz`, then open **`http://localhost:8787/ui/`**.

---

## Client Integration Matrix

Create a Virtual Key (`vkey_...`) in the Web UI and connect any client in 3 steps:

| Client / Tool | Endpoint Used | Highlights | Setup Guide |
| :--- | :--- | :--- | :--- |
| **OpenCode / Orca** | `/v1/responses` & `/v1/chat/completions` | Full v1.4 CLI Bridge `tool_calls` + Responses API | [OpenCode / Orca](docs/client-guides.md#1-opencode--orca) |
| **OpenAI Codex CLI** | `/v1/responses` | Native Responses API pass-through (SSE & JSON) | [Codex CLI](docs/client-guides.md#2-openai-codex-cli) |
| **GitHub Copilot (VS Code)** | `/v1/chat/completions` | Bring-Your-Own-Key (BYOK) custom models | [Copilot BYOK](docs/client-guides.md#3-github-copilot-trên-vs-code-byok) |
| **Claude Code** | `/v1/messages` | Anthropic Fast-Path + Cross-Provider SSE translation | [Claude Code](docs/client-guides.md#4-claude-code-v1messages) |
| **Cursor** | `/v1/chat/completions` | Custom OpenAI Base URL with alias routing | [Cursor](docs/client-guides.md#5-cursor) |
| **Cline / Roo Code** | `/v1/chat/completions` | Streaming tool calls + per-key budget caps | [Cline / Roo Code](docs/client-guides.md#6-cline--roo-code-vs-code) |
| **Continue.dev** | `/v1/chat/completions` | Autocomplete & chat routed via model aliases | [Continue.dev](docs/client-guides.md#7-continuedev) |
| **OpenAI & Anthropic SDK / cURL** | `/v1/chat/completions`, `/v1/responses`, `/v1/messages` | Drop-in `baseURL` swap for Node.js, Python & CLI | [SDKs](docs/client-guides.md#8-openai--anthropic-sdk-nodejs--python) · [cURL](docs/client-guides.md#9-curl-examples--debugging-headers) |

---

## Feature Highlights (`v1.0` → `v1.4`)

| Release | Key Capabilities |
| :--- | :--- |
| **v1.4** | Full OpenAI `tools` / `tool_calls` (parallel calls + SSE streaming) in **Host CLI Bridge** across all 5 CLI drivers (`agy`, `claude`, `gemini`, `codex`, `opencode`) with 3-layer native-tool suppression & pre-first-byte repair. |
| **v1.3** | 1-click CLI installer & Multi-Account quota rotation (`429`/`401` failover, pinned `<driver>@<label>`); 3-dropdown Alias Picker; multi-distro Linux deploy scripts (`scripts/linux/`); `POST /v1/responses` pass-through; per-provider `timeoutMs`; Playground Markdown. |
| **v1.2** | Standalone **Host CLI Bridge** sidecar (`packages/cli-bridge`) wrapping 5 official host CLIs behind an OpenAI-compatible API with hardened `shell: false` + `stdin`-only execution. |
| **v1.1** | Zero-YAML dynamic SQLite config with atomic hot-reload (preserving KeyPool cooldowns); AES-256-GCM encrypted upstream keys; React 19 Web UI (`/ui/`); HMAC `HttpOnly` session auth + CSRF guard; inbound Anthropic `/v1/messages`. |
| **v1.0** | Headless Node 22 + SQLite WAL gateway; OpenAI/Anthropic/Gemini/OpenAI-compat adapters; SHA-256 Virtual Keys (allowlists, RPM, monthly budget); KeyPool circuit breaker; strict pre-first-byte fallback; end-to-end `AbortSignal`; async `UsageQueue`. |

---

## Documentation Hub

### User Documentation

| Document | Description |
| :--- | :--- |
| **[Visual User Guide (`docs/user-guide.md`)](docs/user-guide.md)** | Step-by-step visual guide with 7 live Web UI screenshots (Login, Overview, Providers/Keys, CLI Accounts 1-click, 3-Dropdown Alias & Fallback, Virtual Keys, Playground, Request Logs, Troubleshooting). |
| **[Getting Started (`docs/getting-started.md`)](docs/getting-started.md)** | Detailed installation on Windows, Linux & Docker, `.env` reference table, starting Host CLI Bridge, and HTTP API reference. |
| **[Client Integration Guides (`docs/client-guides.md`)](docs/client-guides.md)** | Copy-paste 3-step configs for OpenCode / Orca, Codex CLI, GitHub Copilot, Claude Code, Cursor, Cline / Roo Code, Continue.dev, OpenAI/Anthropic SDKs, and cURL. |
| **[Linux Deployment & Operations (`docs/linux-deploy.md`)](docs/linux-deploy.md)** | Multi-distro Linux installation, `scripts/linux/` lifecycle commands, `systemd` units, Caddy/Nginx SSE reverse proxy templates, SSH tunneling, and Docker + CLI Bridge. |

### Technical Specs & Releases

| Document | Description |
| :--- | :--- |
| **[docs/spec.md](docs/spec.md)** | v1.0 MVP Architecture & Core Invariants |
| **[docs/spec-v1.1.md](docs/spec-v1.1.md)** | v1.1 Dynamic DB Config, Anthropic Messages API & Web UI |
| **[docs/spec-v1.2.md](docs/spec-v1.2.md)** | v1.2 Host CLI Bridge Sidecar |
| **[docs/spec-v1.3.md](docs/spec-v1.3.md)** | v1.3 CLI Installer & Multi-Account Manager |
| **[docs/spec-v1.4.md](docs/spec-v1.4.md)** | v1.4 OpenAI `tools` / `tool_calls` for Host CLI Bridge |
| **[Releasing & Versioning (`docs/releasing.md`)](docs/releasing.md)** | SemVer & Conventional Commits rules, monorepo version bump checklist, `pnpm release:check`, GitHub Actions tag release flow, and hotfix process. |
| **[CHANGELOG.md](CHANGELOG.md)** | Release history following Keep a Changelog (`v1.0.0` → `v1.4.0`). |

---

## Development & Verification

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
