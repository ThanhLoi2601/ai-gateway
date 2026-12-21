# Unified AI Provider (AI Gateway)

A headless, self-hosted **AI Gateway** built on **Node.js 22 LTS**, **TypeScript**, **Hono**, **Drizzle ORM**, and **SQLite (WAL)**. It exposes a single OpenAI-compatible API (`POST /v1/chat/completions`, `GET /v1/models`) in front of multiple official upstream providers using a Hub-and-Spoke Canonical IR.

```text
Clients (Cursor / OpenCode / n8n / OpenAI SDK)
   │  Authorization: Bearer vkey_...
   ▼
[Inbound: OpenAI Chat Completions]
   │
   ▼
[Core Pipeline: Auth -> Alias Router -> Key Pool / Circuit Breaker -> First-Byte Fallback -> Async Usage Queue]
   │  Canonical IR + AbortSignal
   ▼
[Upstreams: Anthropic | Google Gemini | OpenAI | OpenAI-Compatible (OpenCode Zen, OpenRouter, Ollama, vLLM)]
```

---

## 1. Prerequisites

- **Local run:** Node.js **22 LTS+**, `pnpm` (v9+ or via `corepack`).
- **Docker run:** Docker Engine / Docker Desktop with Docker Compose v2.
- At least one upstream API key (or a local Ollama instance).

---

## 2. Local Quick Start (Windows PowerShell & macOS/Linux)

### 2.1 Install dependencies

**Windows PowerShell:**
```powershell
corepack.cmd pnpm install
```

**macOS / Linux:**
```bash
corepack enable
pnpm install
```

### 2.2 Create `.env`

**Windows PowerShell:**
```powershell
Copy-Item .env.example .env
# Generate ADMIN_MASTER_KEY (at least 32 chars)
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
# Optional: generate ENCRYPTION_MASTER_KEY (64-char hex for AES-256-GCM DB secrets)
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**macOS / Linux:**
```bash
cp .env.example .env
openssl rand -hex 24   # -> ADMIN_MASTER_KEY
openssl rand -hex 32   # -> ENCRYPTION_MASTER_KEY (optional)
```

Fill in `ADMIN_MASTER_KEY` and the upstream API keys you plan to use (e.g. `ANTHROPIC_KEY_1`, `GEMINI_KEY_1`, `OPENAI_KEY_1`).

### 2.3 Create `config/gateway.yaml`

**Windows PowerShell:**
```powershell
Copy-Item config/gateway.example.yaml config/gateway.yaml
```

**macOS / Linux:**
```bash
cp config/gateway.example.yaml config/gateway.yaml
```

Important notes:
- Every active `env:VAR_NAME` reference in `config/gateway.yaml` **must** be set in `.env` — startup fails fast if a referenced variable is missing or empty. Remove or comment out providers you do not use (and remove them from `aliases.*.targets`).
- For local Ollama outside Docker, change `ollama-local.baseUrl` from `http://host.docker.internal:11434/v1` to `http://127.0.0.1:11434/v1`.

### 2.4 Migrate SQLite & start the server

Migrations also run automatically on server startup, and can be executed explicitly at any time:

**Windows PowerShell:**
```powershell
corepack.cmd pnpm db:migrate
corepack.cmd pnpm dev        # watch mode
# or production build:
corepack.cmd pnpm build
corepack.cmd pnpm start
```

**macOS / Linux:**
```bash
pnpm db:migrate
pnpm dev                     # watch mode
# or production build:
pnpm build && pnpm start
```

### 2.5 Create a Virtual Key via CLI

The plaintext `apiKey` (`vkey_...`) is printed **once** — only its SHA-256 hash is stored in SQLite.

**Windows PowerShell:**
```powershell
corepack.cmd pnpm cli -- key create --name cursor --models smart,fast
```

**macOS / Linux:**
```bash
pnpm cli -- key create --name cursor --models smart,fast
```

### 2.6 Verify endpoints

**Windows PowerShell:**
```powershell
Invoke-RestMethod http://localhost:8787/healthz

$headers = @{ Authorization = "Bearer $env:ADMIN_MASTER_KEY" }
Invoke-RestMethod http://localhost:8787/admin/usage -Headers $headers
Invoke-RestMethod http://localhost:8787/admin/providers/status -Headers $headers
```

**macOS / Linux:**
```bash
curl -s http://localhost:8787/healthz
curl -s http://localhost:8787/admin/usage -H "Authorization: Bearer $ADMIN_MASTER_KEY"
curl -s http://localhost:8787/admin/providers/status -H "Authorization: Bearer $ADMIN_MASTER_KEY"
```

---

## 3. Docker Compose Deployment

1. Prepare `.env` and `config/gateway.yaml` (same steps as §2.2–§2.3).
   - Keep `ollama-local.baseUrl` as `http://host.docker.internal:11434/v1` — `docker-compose.yml` configures `extra_hosts: ["host.docker.internal:host-gateway"]` so the container can reach Ollama running on the host.
   - `docker-compose.yml` mounts `./config/gateway.yaml:/app/config/gateway.yaml:ro` (read-only) and persists SQLite in the named Docker volume `ai_gateway_data` mapped to `/app/data`.
2. Build and start:
   ```bash
   docker compose up -d --build
   docker compose ps
   docker compose logs -f
   ```
3. Manage Virtual Keys and inspect usage inside the running container (no `tsx` required):
   ```bash
   docker compose exec ai-gateway node dist/cli/index.js key create --name cursor --models smart,fast
   docker compose exec ai-gateway node dist/cli/index.js key list
   docker compose exec ai-gateway node dist/cli/index.js usage --days 7
   ```
4. Verify health:
   ```bash
   curl -s http://localhost:8787/healthz
   ```

The container runs as the non-root `node` user on `node:22-slim`, includes a built-in Node 22 `HEALTHCHECK` against `/healthz`, and uses `stop_grace_period: 15s` so `SIGTERM` drains in-flight requests and flushes the async usage queue before exit.

---

## 4. Client Configuration Examples

Use the gateway base URL `http://localhost:8787/v1` (or your host/LAN IP) and a Virtual Key (`vkey_...`).

### Cursor
1. Open **Settings → Models → OpenAI API Key**.
2. Set **OpenAI API Key** to your `vkey_...`.
3. Enable **Override OpenAI Base URL** and set it to `http://localhost:8787/v1`.
4. Add custom model names matching your configured aliases (e.g. `smart`, `fast`, `code`) or direct prefix models (e.g. `anthropic/claude-sonnet-4-5`, `gemini/gemini-2.5-pro`).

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
        "fast": { "name": "Gateway Fast" },
        "code": { "name": "Gateway Code" }
      }
    }
  }
}
```

### n8n
1. Create a new **OpenAI** credential in n8n.
2. Set **API Key** to your `vkey_...`.
3. Set **Base URL** to `http://localhost:8787/v1`.
4. In your OpenAI Chat Model / HTTP Request node, select or enter a model alias such as `smart`, `fast`, or `code`.
   - If n8n runs inside Docker alongside `ai-gateway`, use `http://host.docker.internal:8787/v1` (or the shared Docker network service name `http://ai-gateway:8787/v1`).

### OpenAI SDK (Node.js / TypeScript)
```ts
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:8787/v1',
  apiKey: process.env.AI_GATEWAY_VIRTUAL_KEY,
});

// Non-stream
const completion = await client.chat.completions.create({
  model: 'smart',
  messages: [{ role: 'user', content: 'Summarize SQLite WAL mode in one sentence.' }],
});
console.log(completion.choices[0]?.message.content);

// Streaming with usage
const stream = await client.chat.completions.create({
  model: 'fast',
  stream: true,
  stream_options: { include_usage: true },
  messages: [{ role: 'user', content: 'Say hi!' }],
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
}
```

### OpenAI SDK (Python)
```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8787/v1",
    api_key=os.environ["AI_GATEWAY_VIRTUAL_KEY"],
)

# Non-stream
resp = client.chat.completions.create(
    model="smart",
    messages=[{"role": "user", "content": "Hello from Python!"}],
)
print(resp.choices[0].message.content)

# Streaming with usage
stream = client.chat.completions.create(
    model="fast",
    stream=True,
    stream_options={"include_usage": True},
    messages=[{"role": "user", "content": "Count 1 to 3."}],
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
```

---

## 5. Model Aliases, Fallback & Key Rotation

- **Model aliases:** Map friendly names (`smart`, `fast`, `code`) to an ordered list of `{ provider, model }` targets in `config/gateway.yaml`.
- **Direct provider prefix:** When `allowDirectProviderPrefix: true`, clients can also call `<provider>/<model>` directly (e.g. `gemini/gemini-2.5-pro`, `anthropic/claude-sonnet-4-5`).
- **Round-robin key rotation & cooldowns:**
  - `429 Too Many Requests`: rotates to the next healthy key and places the limited key on cooldown using `Retry-After` (or exponential backoff starting at `rateLimitCooldownMs`, capped at `maxCooldownMs`).
  - `5xx` / timeout / network errors: retries up to 1 additional key on the same provider before falling back to the next target; after `consecutiveErrorsToTrip` consecutive errors, opens the circuit for `circuitOpenMs`.
  - `401` / `403` (or Gemini `API_KEY_INVALID`/`API_KEY_EXPIRED`): rotates to the next key/target and cools down the failing key for 10 minutes with a `WARN` log (key value never logged).
- **Strict first-byte fallback boundary:**
  - Retries and fallbacks happen **only before the first byte / SSE event** is sent to the client.
  - Client errors (`400`, `413`, `422`) are returned immediately without fallback.
  - Post-first-byte streaming failures emit a clean SSE `event: error` frame and close the stream (never silently switching providers mid-stream).
  - Client disconnects propagate `AbortSignal` end-to-end to cancel upstream requests immediately and halt fallbacks.
- **Diagnostic response headers:** Every `/v1/chat/completions` response includes `X-Request-Id`, `X-Gateway-Provider`, `X-Gateway-Model`, and `X-Gateway-Fallback-Count`.

---

## 6. Security Hardening

- **Virtual Keys:** Stored exclusively as SHA-256 hex hashes (`key_hash`); plaintext keys are returned once at creation and soft revocation takes effect immediately (`401`).
- **Admin Auth:** Constant-time comparison via `crypto.timingSafeEqual` on SHA-256 digests (`ADMIN_MASTER_KEY`, minimum 32 characters).
- **Encryption at rest:** `src/security/crypto.ts` provides AES-256-GCM encryption (`v1:<iv>:<tag>:<ciphertext>`) for DB-stored secrets in `provider_credentials` (`ENCRYPTION_MASTER_KEY`).
- **Header-only upstream auth:** Gemini keys are sent via `x-goog-api-key` (never URL query strings).
- **Recursive log redaction:** Structured JSON logger redacts sensitive headers (`Authorization`, `x-api-key`, `x-goog-api-key`, `Cookie`, etc.), inline token patterns (`Bearer ...`, `vkey_...`, `sk-ant-...`, `sk-...`, `AIza...`), and prompt/completion/reasoning/tool payload fields by default. Error responses are also passed through `redactString`.
- **SQLite WAL & graceful shutdown:** WAL mode with `synchronous = NORMAL`, `busy_timeout = 5000`, `foreign_keys = ON`. Usage logs are batched asynchronously via `UsageQueue` and flushed synchronously (`flushNow()`) on `SIGTERM`/`SIGINT` after active HTTP/SSE requests finish.
- **Hardened container:** Multi-stage `node:22-slim` image, pruned production `node_modules`, non-root `node` user, read-only config mount, built-in Node 22 healthcheck.

---

## 7. CLI & Admin API Reference

### Admin CLI
Run locally with `pnpm cli -- ...` (Windows: `corepack.cmd pnpm cli -- ...`) or in Docker with `docker compose exec ai-gateway node dist/cli/index.js ...`:

| Command | Description |
|---|---|
| `key create --name <name> [--models <m1,m2>] [--rpm <int>] [--budget <usd>] [--json] [--db <path>]` | Create a Virtual Key (prints `apiKey` once) |
| `key list [--json] [--db <path>]` | List Virtual Key metadata (never prints `keyHash` or `apiKey`) |
| `key revoke <id> [--json] [--db <path>]` | Soft-revoke a Virtual Key immediately |
| `usage [--days <int>] [--provider <id>] [--key <id>] [--json] [--db <path>]` | Show aggregated token, latency, TTFT, and cost summary |
| `--help` | Show CLI help |

### HTTP Endpoints

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /healthz` | Public | SQLite liveness check (`SELECT 1`), uptime, and loaded provider count |
| `GET /v1/models` | `Bearer vkey_...` | List aliases and direct models allowed for the Virtual Key |
| `POST /v1/chat/completions` | `Bearer vkey_...` | OpenAI-compatible chat completions (non-stream, SSE, tools) |
| `POST /admin/virtual-keys` | `Bearer ADMIN_MASTER_KEY` | Create a Virtual Key (`201`, returns `apiKey` once) |
| `GET /admin/virtual-keys` | `Bearer ADMIN_MASTER_KEY` | List Virtual Keys (metadata only) |
| `DELETE /admin/virtual-keys/:id` | `Bearer ADMIN_MASTER_KEY` | Soft-revoke a Virtual Key |
| `GET /admin/usage?from=&to=&virtualKeyId=&provider=` | `Bearer ADMIN_MASTER_KEY` | Query usage, latency, TTFT, and cost breakdowns |
| `GET /admin/providers/status` | `Bearer ADMIN_MASTER_KEY` | Inspect key pool health, cooldowns, and error counts (no secrets) |

---

## 8. Development Verification

```bash
pnpm typecheck   # tsc --noEmit
pnpm lint        # biome check .
pnpm test        # vitest run
pnpm build       # tsc -p tsconfig.build.json
```
