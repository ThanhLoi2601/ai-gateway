# Changelog

All notable changes to **Unified AI Provider (`ai-gateway`)** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.4.1] - 2027-01-02

### Added
- **Branding, Light/Dark Diagrams & Live Demo Showcase:** Added the new App Icon, Hero Banner, 4 Light/Dark SVG architecture & routing diagrams, 7 refreshed Web UI demo screenshots, and a 0.60 MB animated Web UI Demo GIF in `README.md`.
- **Open-Source Community & Governance Files:** Added MIT `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, GitHub Issue templates (`.github/ISSUE_TEMPLATE/`), and `.github/PULL_REQUEST_TEMPLATE.md`.

### Fixed
- **Host CLI Bridge `codex` Tool Calling & Native-Tool Repair (`packages/cli-bridge`):** Preserved multi-item `codex` output, hardened native-tool suppression flags, added automatic native-tool suppression repair, and bounded `heldAutoEvents` buffering during streaming.

## [1.4.0] - 2027-01-01

### Added
- **Host CLI Bridge `tool_calls` & Function Calling (`packages/cli-bridge` — PR 11 & PR 12):**
  - Core tool-calling translation engine supporting OpenAI `tools`, `tool_choice`, structured tool-call extraction, argument validation, and multi-turn `tool` role message bridging.
  - Wired native-tool suppression across all 5 CLI drivers (`agy`, `claude`, `gemini`, `codex`, `opencode`), streaming SSE `tool_calls` deltas, automatic 1-turn malformed-call repair, and full integration test coverage.
- **Visual User Guide & Expanded Client Integration Guides ([docs/user-guide.md](docs/user-guide.md), [docs/client-guides.md](docs/client-guides.md)):**
  - Step-by-step visual onboarding guide with 7 live Web UI screenshots covering Login, Overview, Providers & Routing, CLI Accounts, Virtual Keys, Chat Playground, and Request Logs.
  - Expanded client setup instructions for **OpenCode / Orca**, **Codex CLI**, **GitHub Copilot (VS Code)**, **Claude Code**, **Cursor**, and **Cline / Roo Code**.

### Fixed
- **Linux CI & Cross-Platform Reliability (`packages/cli-bridge`):**
  - Fixed Linux POSIX shebang handling in the CLI installer probe and enforced monotonic `createdAt` ordering for CLI account pools on Ubuntu CI.
  - Resolved Windows abort cleanup race condition, same-chunk NDJSON error handling, and `accountPool` tracking edge cases.

## [1.3.0] - 2026-12-30

### Added
- **1-Click CLI Installer & Multi-Account Manager (`packages/cli-bridge`, `/admin/cli-bridge/*`, `/ui/cli-accounts`):**
  - 1-click npm install/update for `claude`, `gemini`, `codex`, and `opencode` with live SSE logs and cancellation (`shell: false`, no Admin/UAC required on Windows), plus official install guidance for `agy`.
  - Isolated per-account `profileDir` management (`accounts.json` stores metadata only, never tokens/secrets) and simplified 1-click interactive sign-in modal with `auth_url`, device code, and stdin authorization code support.
  - Round-robin multi-account quota rotation across `authenticated` + `healthy` profiles with pre-first-byte `429` exponential backoff (`60s` up to `15m`) and `401` expiry failover, pinned `<driver>@<label>[/<model>]` targeting, and transparent fallback to the host system default profile when 0 accounts exist.
- **Visual 3-Dropdown Alias Picker:** Select CLI driver, account (`Auto-rotate` or pinned label), and model directly in the Web UI alias editor, plus a quick **Use in alias** shortcut from CLI Accounts.
- **Multi-Distro Linux Deployment & Operations Suite:**
  - Portable `scripts/linux/` lifecycle scripts (`install.sh`, `start.sh`, `stop.sh`, `status.sh`, `update.sh`) supporting Ubuntu/Debian, Fedora/RHEL/Rocky, Arch, openSUSE, Alpine (non-systemd), WSL2, and headless VPS.
  - Production-hardened `deploy/systemd/` unit templates and SSE-optimized `deploy/reverse-proxy/` templates for Caddy and Nginx, documented in [docs/linux-deploy.md](docs/linux-deploy.md).
- **OpenAI Responses API Pass-Through (`POST /v1/responses`):**
  - Streaming SSE and non-streaming JSON pass-through for `openai` and `openai_compat` providers (excluding `host-cli-bridge`), with pre-first-byte fallback, `AbortSignal` propagation, Virtual Key RPM/budget enforcement, and async usage/cost logging.
- **Per-Provider `timeoutMs` Configuration:**
  - Configurable `timeoutMs` (`1,000`–`600,000` ms) per provider across YAML, SQLite/Admin API, and the Web UI.
  - Default global `connectTimeoutMs` increased to `60s`, and the `host-cli-bridge` preset defaults to `120s`.
- **GPT-6 Default Pricing Rules:** Added default USD per-1M-token pricing entries for `gpt-6-luna` and `gpt-6.1-sol`.
- **Release Standardization & Docs Hub:** Synchronized monorepo version (`1.3.0`), `scripts/release-check.mjs`, GitHub Actions CI & Release workflows, `CHANGELOG.md`, and restructured documentation under `docs/`.

### Changed
- **Chat Playground UX:**
  - Assistant responses render safely as GitHub-Flavored Markdown (`react-markdown` + `remark-gfm`).
  - Temperature now defaults to unset (**Default**, omitted from the request payload) and enforces a minimum of `1.0` when explicitly provided.
- **OpenAI Chat Completions `reasoning_effort` & `max_completion_tokens`:**
  - Forwards explicit `reasoning_effort` and automatically sends `reasoning_effort: "none"` on newer OpenAI reasoning models when `tools` are supplied without an explicit effort level.
  - Sends `max_completion_tokens` for OpenAI and newer model families.

## [1.2.0] - 2026-12-24

### Added
- **Host CLI Bridge Sidecar (`packages/cli-bridge` / `@ai-gateway/cli-bridge`):**
  - Standalone host sidecar wrapping 5 official locally installed CLIs (`agy`, `claude`, `gemini`, `codex`, `opencode`) behind an OpenAI-compatible HTTP API (`/v1/chat/completions`, `/v1/models`, `/healthz`).
  - Hardened subprocess execution (`shell: false`, prompts exclusively via `stdin`, isolated temporary `cwd` cleaned up on exit, secret env stripping, concurrency limits, full process-tree termination on timeout or client abort).
  - Live `stream-json` event parsing for `agy` stdin mode and built-in **Host CLI Bridge** provider preset in `ai-gateway`.

## [1.1.0] - 2026-12-22

### Added
- **Zero-YAML Dynamic SQLite Config & Atomic Hot-Reload:**
  - Manage providers, AES-256-GCM encrypted upstream credentials, and ordered fallback model aliases directly in SQLite via `/admin/*`, with atomic `GatewayRuntime` snapshot swaps that preserve `KeyPool` cooldowns for unchanged keys.
  - Provider preset catalog (`GET /admin/presets`) and 0-token upstream key connectivity probe (`POST /admin/credentials/:id/test`).
- **Built-in React 19 Web UI Dashboard (`/ui/`):**
  - Overview analytics (Recharts timelines & breakdowns), Virtual Key management with client config snippets, Providers/Keys/Aliases editor, paginated metadata-only Request Logs, and interactive streaming Chat Playground (`OpenAI` & `Anthropic` protocols).
  - Hardened HMAC-signed `HttpOnly; SameSite=Strict` admin session cookie auth with IP brute-force rate limiting and `X-Requested-With: fetch` CSRF enforcement (while keeping `Authorization: Bearer` compatibility for CLI/scripts).
- **Inbound Anthropic Messages API (`/v1/messages` & `/v1/messages/count_tokens`):**
  - Fast-Path Pass-Through on native Anthropic targets preserving `anthropic-version`, `anthropic-beta`, prompt caching (`cache_control`), and extended `thinking` + `signature`.
  - Cross-provider canonical translation with strict Anthropic SSE block sequencing (`content_block_stop` before opening the next block) and heuristic token counting for non-Anthropic targets.

## [1.0.0] - 2026-12-21

### Added
- **MVP Headless AI Gateway (`ai-gateway`):**
  - Hub-and-Spoke Canonical IR architecture on Node.js 22 LTS, TypeScript (strict), Hono, Drizzle ORM, and SQLite WAL.
  - Inbound OpenAI Chat Completions (`/v1/chat/completions`, `/v1/models`) and upstream adapters for **OpenAI**, **OpenAI-Compatible**, **Anthropic**, and **Google Gemini** (with schema sanitization and multi-turn tool calling).
  - Virtual Keys (SHA-256 hashed, scoped allowed models, RPM limits, monthly USD budgets), `KeyPool` round-robin & circuit breaker cooldowns, strict pre-first-byte retry/fallback, and end-to-end `AbortSignal` cancellation.
  - Asynchronous batched `UsageQueue` with graceful `SIGTERM`/`SIGINT` flush, AES-256-GCM encryption helpers, log redaction, Admin CLI (`pnpm cli`), and multi-stage Docker Compose deployment.

[Unreleased]: https://github.com/ThanhLoi2601/ai-gateway/compare/v1.4.1...HEAD
[1.4.1]: https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.4.1
[1.4.0]: https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.4.0
[1.3.0]: https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.3.0
[1.2.0]: https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.2.0
[1.1.0]: https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.1.0
[1.0.0]: https://github.com/ThanhLoi2601/ai-gateway/releases/tag/v1.0.0
