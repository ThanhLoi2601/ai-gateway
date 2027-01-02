# Contributing to Unified AI Gateway

Thank you for your interest in contributing to **Unified AI Gateway (`ai-gateway`)**! This guide covers local setup, architectural boundaries, required verification checks, and commit conventions.

## Prerequisites

- **Node.js 22 LTS** (`>= 22.0.0`; no Bun-specific APIs)
- **pnpm 9+** (managed via Corepack; `pnpm@10.11.0` in `package.json`)
- **Git** with LF line endings configured (`core.autocrlf = input` recommended)

> **Windows PowerShell note:** If `pnpm` is not on your `PATH`, prefix commands with `corepack.cmd pnpm` (e.g., `corepack.cmd pnpm install`).

## Local Setup

```bash
# 1. Install all monorepo dependencies
pnpm install

# 2. Create your local .env (generate strong ADMIN_MASTER_KEY & ENCRYPTION_MASTER_KEY)
cp .env.example .env

# 3. Start development servers (in separate terminals as needed)
pnpm dev          # Core AI Gateway (:8787)
pnpm dev:web      # React 19 Web UI (:5173, proxies /admin -> :8787)
pnpm dev:bridge   # Optional Host CLI Bridge sidecar (:8790)
```

## Monorepo Architecture & Boundaries

| Directory | Responsibility | Key Invariants |
| :--- | :--- | :--- |
| `src/` | Core AI Gateway (Hono, Drizzle + SQLite WAL, Hub-and-Spoke Canonical IR) | **Zero subprocesses in core `src/`.** Never spawn CLIs (`claude`, `codex`, `gemini`, `agy`, `opencode`) or add Pro/subscription cookie/OAuth hacks here. Inbound and upstream adapters communicate exclusively through `src/core/canonical.ts`. |
| `web/` | React 19 + Vite Web UI dashboard served at `/ui/` | Cookie-based admin auth (`HttpOnly; SameSite=Strict` + `X-Requested-With: fetch`); never store secrets in `localStorage`/`sessionStorage`. |
| `packages/cli-bridge/` | Standalone Host CLI Bridge sidecar (`:8790`) | Connects to core over HTTP as a standard OpenAI-compatible upstream. Uses `shell: false`, `stdin`-only prompts, and strict redaction. |

Additional engineering invariants:

- **End-to-end `AbortSignal`:** Propagate client cancellation to upstream `fetch` calls, retry loops, and sidecar child processes.
- **Pre-first-byte fallback:** Retry, rotate keys, or fall back only before the first response byte or SSE chunk is sent to the client.
- **No `any`:** Avoid `any` in `src/core/`, `src/adapters/`, and `src/security/`; use `unknown` with Zod or explicit type guards.
- **No secrets or DB files in Git:** Never commit `.env`, `.sqlite`, `.sqlite-wal`, `.sqlite-shm`, or real API keys.

## Required Checks Before Opening a PR

All 5 commands must pass with exit code `0`:

```bash
pnpm release:check   # Verify monorepo versions, CHANGELOG.md, and LF endings
pnpm typecheck       # tsc --noEmit across server, web/, and packages/cli-bridge/
pnpm lint            # biome check . across the monorepo
pnpm test            # Full Vitest suite (unset CODEX_HOME if set in your shell)
pnpm build           # Build dist/, web/dist/, and packages/cli-bridge/dist/
```

On Windows PowerShell 5.1, unset `CODEX_HOME` before running tests:

```powershell
$env:CODEX_HOME = $null; corepack.cmd pnpm test
```

## Commit & Pull Request Conventions

We follow **[Conventional Commits](https://www.conventionalcommits.org/)**:

- `feat(scope): add new capability`
- `fix(scope): fix bug or regression`
- `docs(scope): update documentation`
- `refactor(scope): restructure code without changing behavior`
- `test(scope): add or update tests`
- `chore(scope): tooling, build, or release maintenance`

Keep pull requests focused, include unit/integration tests for behavioral changes (and golden fixture tests for upstream adapters), and fill out the PR template with real verification output.

## Security Issues

If you discover a security vulnerability, please follow [SECURITY.md](SECURITY.md) and report it privately via GitHub Security Advisories instead of opening a public issue.
