# Client Integration Guides

Ready-to-use, copy-paste configurations for connecting **OpenCode / Orca**, **Claude Code**, **Cursor**, **OpenAI SDKs**, and **cURL** to your `ai-gateway` instance (`http://localhost:8787`).

> **Before you start:** Create a Virtual Key (`vkey_...`) in **Web UI → Virtual keys** (or via `pnpm cli -- key create --name my-client`). Never commit real `vkey_...` values into Git — store them in environment variables or local secret managers.

---

## 1. OpenCode & Orca

For the best reasoning + tool-calling experience with OpenCode and Orca, configure **two separate providers** pointing to the same `ai-gateway` URL (`http://localhost:8787/v1`):

1. **Responses API provider (`@ai-sdk/openai`)** for reasoning models like **`gpt-6-luna`** and **`gpt-6.1-sol`** — calls `POST /v1/responses` pass-through natively so multi-turn reasoning and tool calls work cleanly without Chat Completions `reasoning_effort` restrictions.
2. **Chat Completions provider (`@ai-sdk/openai-compatible`)** for **`gpt-4.1*`**, Anthropic/Gemini cross-provider aliases (`smart`, `code`, `fast`), OpenRouter, Ollama, and Host CLI Bridge models — calls `POST /v1/chat/completions`.

> **Note:** `POST /v1/responses` supports `openai` and `openai_compat` upstreams (excluding `host-cli-bridge`). On `/v1/chat/completions`, `ai-gateway` automatically forwards `reasoning_effort` and sets `reasoning_effort: "none"` on newer reasoning models if tools are sent without an explicit effort level — using `@ai-sdk/openai` (`/v1/responses`) avoids disabling reasoning when calling tools.

### 1.1 Export your Virtual Key

**Windows PowerShell:**
```powershell
$env:AI_GATEWAY_VIRTUAL_KEY = "vkey_replace_with_your_virtual_key"
```

**macOS / Linux (Bash / Zsh):**
```bash
export AI_GATEWAY_VIRTUAL_KEY="vkey_replace_with_your_virtual_key"
```

### 1.2 `opencode.json` (Split Responses API & Chat Completions)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ai-gateway-responses": {
      "npm": "@ai-sdk/openai",
      "name": "AI Gateway (Responses API — Reasoning + Tools)",
      "options": {
        "baseURL": "http://localhost:8787/v1",
        "apiKey": "{env:AI_GATEWAY_VIRTUAL_KEY}"
      },
      "models": {
        "openai/gpt-6-luna": {
          "name": "GPT-6 Luna (Responses)",
          "reasoning": true,
          "tool_call": true
        },
        "openai/gpt-6.1-sol": {
          "name": "GPT-6.1 Sol (Responses)",
          "reasoning": true,
          "tool_call": true
        }
      }
    },
    "ai-gateway-chat": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "AI Gateway (Chat Completions)",
      "options": {
        "baseURL": "http://localhost:8787/v1",
        "apiKey": "{env:AI_GATEWAY_VIRTUAL_KEY}"
      },
      "models": {
        "openai/gpt-4.1": {
          "name": "GPT-4.1",
          "tool_call": true
        },
        "openai/gpt-4.1-mini": {
          "name": "GPT-4.1 Mini",
          "tool_call": true
        },
        "smart": {
          "name": "Gateway Alias: smart",
          "tool_call": true
        },
        "code": {
          "name": "Gateway Alias: code",
          "tool_call": true
        }
      }
    }
  }
}
```

> Replace `openai/gpt-6-luna`, `openai/gpt-6.1-sol`, or `openai/gpt-4.1` with your own alias names (e.g. `reasoning`, `fast`) if you defined custom aliases in **Web UI → Model aliases**.

---

## 2. Claude Code (`/v1/messages`)

Set **`ANTHROPIC_BASE_URL` without a `/v1` suffix** — Claude Code automatically appends `/v1/messages` and `/v1/messages/count_tokens`.

### macOS / Linux (Bash / Zsh)

```bash
export ANTHROPIC_BASE_URL="http://localhost:8787"
export ANTHROPIC_API_KEY="vkey_replace_with_your_virtual_key"
export ANTHROPIC_MODEL="smart"   # or anthropic/claude-sonnet-4-5
claude
```

### Windows (PowerShell)

```powershell
$env:ANTHROPIC_BASE_URL = "http://localhost:8787"
$env:ANTHROPIC_API_KEY = "vkey_replace_with_your_virtual_key"
$env:ANTHROPIC_MODEL = "smart"
claude
```

### How `/v1/messages` Routes Behind the Scenes

- **Native Anthropic target (Fast-Path Pass-Through):** Forwards whitelisted headers (`anthropic-version`, `anthropic-beta`), preserves prompt caching (`cache_control`) and extended thinking (`thinking` + `signature`), and streams SSE without buffering.
- **Non-Anthropic target or fallback (Cross-Provider Translation):** Translates cleanly to Gemini / OpenAI / OpenAI-Compatible with strict Anthropic SSE block sequencing (`content_block_stop` before opening the next block).
- **Token counting (`POST /v1/messages/count_tokens`):** Forwards directly to Anthropic or returns a deterministic heuristic count (`X-Gateway-Token-Count-Mode: heuristic`) for non-Anthropic targets.

---

## 3. Cursor

1. Open **Cursor Settings → Models → OpenAI API Key**.
2. Paste your Virtual Key (`vkey_replace_with_your_virtual_key`) into **OpenAI API Key**.
3. Toggle **Override OpenAI Base URL** on and set:
   ```text
   http://localhost:8787/v1
   ```
4. Add custom model names matching your gateway aliases (e.g. `smart`, `fast`, `code`) or direct routes (`anthropic/claude-sonnet-4-5`, `gemini/gemini-2.5-pro`, `openai/gpt-4.1`).
5. Click **Verify** to confirm connectivity.

---

## 4. OpenAI SDK (Node.js / TypeScript & Python)

### 4.1 Node.js / TypeScript (`openai` v4+)

```ts
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:8787/v1',
  apiKey: process.env.AI_GATEWAY_VIRTUAL_KEY, // vkey_...
});

// 1) Chat Completions API (/v1/chat/completions)
const chat = await client.chat.completions.create({
  model: 'openai/gpt-4.1', // or alias such as "smart"
  messages: [{ role: 'user', content: 'Summarize SQLite WAL mode in 2 sentences.' }],
});
console.log(chat.choices[0]?.message.content);

// 2) Responses API (/v1/responses — reasoning + tools)
const response = await client.responses.create({
  model: 'openai/gpt-6-luna',
  input: 'List three edge cases when parsing SSE streams.',
});
console.log(response.output_text);
```

### 4.2 Python (`openai` v1+)

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8787/v1",
    api_key=os.environ["AI_GATEWAY_VIRTUAL_KEY"],  # vkey_...
)

# 1) Chat Completions (/v1/chat/completions)
chat = client.chat.completions.create(
    model="openai/gpt-4.1",
    messages=[{"role": "user", "content": "Explain pre-first-byte fallback briefly."}],
)
print(chat.choices[0].message.content)

# 2) Responses API (/v1/responses)
resp = client.responses.create(
    model="openai/gpt-6.1-sol",
    input="Compare exponential backoff vs fixed cooldown for API rate limits.",
)
print(resp.output_text)
```

---

## 5. cURL Examples

Set a shell variable first so examples stay clean:

```bash
export GW_URL="http://localhost:8787"
export GW_KEY="vkey_replace_with_your_virtual_key"
```

### 5.1 List Available Models (`GET /v1/models`)

```bash
curl -s "${GW_URL}/v1/models" \
  -H "Authorization: Bearer ${GW_KEY}"
```

### 5.2 Chat Completions — Non-Stream (`POST /v1/chat/completions`)

```bash
curl -s "${GW_URL}/v1/chat/completions" \
  -H "Authorization: Bearer ${GW_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "smart",
    "messages": [
      { "role": "user", "content": "Reply with one word: pong" }
    ]
  }'
```

### 5.3 Chat Completions — Streaming SSE (`POST /v1/chat/completions`)

```bash
curl -N -s "${GW_URL}/v1/chat/completions" \
  -H "Authorization: Bearer ${GW_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai/gpt-4.1",
    "stream": true,
    "stream_options": { "include_usage": true },
    "messages": [
      { "role": "user", "content": "Count from 1 to 5." }
    ]
  }'
```

### 5.4 OpenAI Responses API — Non-Stream & Streaming (`POST /v1/responses`)

```bash
# Non-stream
curl -s "${GW_URL}/v1/responses" \
  -H "Authorization: Bearer ${GW_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai/gpt-6-luna",
    "input": "Explain why SHA-256 hashing is used for virtual API keys."
  }'

# Streaming SSE
curl -N -s "${GW_URL}/v1/responses" \
  -H "Authorization: Bearer ${GW_KEY}" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai/gpt-6.1-sol",
    "stream": true,
    "input": "Give 3 bullet tips for SSE reverse proxy tuning."
  }'
```

### 5.5 Anthropic Messages API (`POST /v1/messages`)

```bash
curl -s "${GW_URL}/v1/messages" \
  -H "x-api-key: ${GW_KEY}" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "smart",
    "max_tokens": 256,
    "messages": [
      { "role": "user", "content": "Hello from Anthropic Messages API!" }
    ]
  }'
```

---

## 6. Useful Response Headers for Debugging

Every `/v1/*` inference response includes observability headers:

| Header | Description |
| :--- | :--- |
| `X-Request-Id` | Unique gateway request ID (matches Request Logs in Web UI) |
| `X-Gateway-Provider` | Resolved upstream provider ID that served the request |
| `X-Gateway-Model` | Resolved upstream model ID |
| `X-Gateway-Fallback-Count` | Number of pre-first-byte retries/fallbacks performed (`0` = primary succeeded) |
| `X-Gateway-Token-Count-Mode` | Set to `heuristic` on `/v1/messages/count_tokens` for non-Anthropic targets |
