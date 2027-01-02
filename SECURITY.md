# Security Policy

## Supported Versions

Security fixes and patches are actively maintained for the latest minor release line:

| Version | Supported |
| :--- | :--- |
| `1.4.x` | Yes |
| `< 1.4.0` | No (please upgrade to `1.4.x`) |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, report vulnerabilities privately using **GitHub Security Advisories**:

- Submit a private report at: [https://github.com/ThanhLoi2601/ai-gateway/security/advisories/new](https://github.com/ThanhLoi2601/ai-gateway/security/advisories/new)

To help us triage and resolve the issue quickly, please include:

- Affected component (`src/` core gateway, `web/` dashboard, `packages/cli-bridge/`, or deployment scripts) and version.
- Clear reproduction steps or a minimal proof of concept.
- Potential impact (e.g., credential disclosure, SSRF, auth bypass, process execution).
- Any suggested mitigation or patch, if available.

We aim to acknowledge new reports within **72 hours** and coordinate disclosure once a fix is ready.

## Security Commitments & Design Principles

`ai-gateway` is built with a local-first, defense-in-depth security model:

1. **Zero Prompt & Secret Logging (Strict Redaction):**
   - Request/response logs never record `Authorization`, `x-api-key`, `x-goog-api-key`, Virtual Key values, prompt text, completion output, tool schemas, or tool arguments/results by default.
   - Upstream API keys are never transmitted in URL query strings (e.g., Gemini uses the `x-goog-api-key` header).
2. **Loopback-First Network Binding:**
   - Both the core AI Gateway (`:8787`) and the optional Host CLI Bridge sidecar (`:8790`) bind to loopback (`127.0.0.1`) by default so neither service is accidentally exposed to a LAN or public network.
   - When exposing the gateway remotely, place it behind a TLS-terminating reverse proxy (Caddy/Nginx) and keep the Host CLI Bridge on loopback.
3. **Credential Protection & Admin Authentication:**
   - Upstream provider secrets stored in SQLite (`provider_credentials`) are encrypted at rest with **AES-256-GCM** using `ENCRYPTION_MASTER_KEY`.
   - Virtual Keys are stored strictly as **SHA-256 hashes**; plaintext keys are displayed once at creation.
   - Admin API authentication uses constant-time comparison (`crypto.timingSafeEqual`). Web UI sessions use HMAC-signed `HttpOnly; SameSite=Strict` cookies with an `X-Requested-With: fetch` CSRF guard (never `localStorage`/`sessionStorage`).
4. **Hardened Sidecar Isolation:**
   - Core `src/` spawns zero subprocesses. Optional CLI execution lives strictly in `packages/cli-bridge/` using `shell: false`, `stdin`-only prompt passing, and per-request isolated temporary directories that are cleaned up on completion or `AbortSignal`.
