# Client Integration Guides

Hướng dẫn copy-paste nhanh gọn để kết nối **Unified AI Provider (`ai-gateway`)** (`http://127.0.0.1:8787`) vào các công cụ lập trình và SDK phổ biến nhất:

- [1. OpenCode & Orca (Responses API, Chat Completions & v1.4 CLI Bridge `tool_calls`)](#1-opencode--orca)
- [2. OpenAI Codex CLI (`~/.codex/config.toml`)](#2-openai-codex-cli)
- [3. GitHub Copilot trên VS Code (BYOK)](#3-github-copilot-trên-vs-code-byok)
- [4. Claude Code (`/v1/messages`)](#4-claude-code-v1messages)
- [5. Cursor](#5-cursor)
- [6. Cline & Roo Code (VS Code)](#6-cline--roo-code-vs-code)
- [7. Continue.dev](#7-continuedev)
- [8. OpenAI & Anthropic SDK (Node.js & Python)](#8-openai--anthropic-sdk-nodejs--python)
- [9. cURL Examples & Debugging Headers](#9-curl-examples--debugging-headers)

> **Quy tắc bảo mật:** Mỗi ứng dụng nên dùng một **Virtual Key** riêng (`vkey_...`) tạo tại **Web UI → Virtual keys** (xem [Hướng dẫn sử dụng trực quan](./user-guide.md#5-tạo-virtual-key--kết-nối-vào-ứng-dụng)). **Tuyệt đối không commit** `vkey_...` thật vào Git — luôn truyền qua biến môi trường (`AI_GATEWAY_VIRTUAL_KEY`) hoặc secret store cục bộ.

---

## 1. OpenCode & Orca

Để có trải nghiệm **reasoning + tool calling** tốt nhất trên OpenCode / Orca, nên khai báo **2 provider** trỏ về cùng địa chỉ `http://127.0.0.1:8787/v1`:

1. **Responses API (`@ai-sdk/openai`)** cho các model reasoning như **`gpt-6-luna`**, **`gpt-6.1-sol`** — đi thẳng qua `POST /v1/responses` pass-through để giữ nguyên reasoning khi gọi tools.
2. **Chat Completions (`@ai-sdk/openai-compatible`)** cho **`gpt-4.1*`**, các alias đa provider (`smart`, `code`, `fast`) và **các model chạy qua Host CLI Bridge (v1.4)**.

> **Mới từ v1.4 (CLI Bridge `tool_calls`):** Host CLI Bridge (`packages/cli-bridge`) đã hỗ trợ đầy đủ OpenAI `tools` / `tool_calls` (kể cả parallel tool calls) trên cả 5 CLI driver (`agy`, `claude`, `gemini`, `codex`, `opencode`) với 3 lớp vô hiệu hóa native tools. Bạn chỉ cần bật **`"tool_call": true`** cho các model/alias CLI Bridge trong `opencode.json` (ví dụ `gemini-4-neon-high`, `gpt-6.2-sol`) để OpenCode đọc/sửa file và chạy lệnh trực tiếp trên workspace.

### Bước 1: Tạo Virtual Key & nạp biến môi trường

Tạo Virtual Key tên `orca-opencode` tại **Web UI → Virtual keys**, sau đó export vào shell:

```powershell
# Windows (PowerShell)
$env:AI_GATEWAY_VIRTUAL_KEY = "vkey_replace_with_your_virtual_key"
```

```bash
# macOS / Linux (Bash / Zsh)
export AI_GATEWAY_VIRTUAL_KEY="vkey_replace_with_your_virtual_key"
```

### Bước 2: Dán cấu hình vào `opencode.json`

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ai-gateway-responses": {
      "npm": "@ai-sdk/openai",
      "name": "AI Gateway (Responses API — Reasoning + Tools)",
      "options": {
        "baseURL": "http://127.0.0.1:8787/v1",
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
      "name": "AI Gateway (Chat Completions + v1.4 CLI Bridge Tools)",
      "options": {
        "baseURL": "http://127.0.0.1:8787/v1",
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
        "gemini-4-neon-high": {
          "name": "CLI Bridge: Gemini 4 Neon (agy — v1.4 tool_calls)",
          "tool_call": true
        },
        "gpt-6.2-sol": {
          "name": "CLI Bridge: GPT-6.2 Sol (codex — v1.4 tool_calls)",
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

### Bước 3: Test thử 1 câu lệnh có gọi tool

Mở OpenCode / Orca, chọn một model trong `ai-gateway-responses` hoặc model CLI Bridge (`gemini-4-neon-high` / `gpt-6.2-sol`) rồi gửi:

```text
Read package.json and tell me the project name and Node version requirement.
```

Kiểm tra mục **Web UI → Request logs** để xác nhận request trả về `200` qua đúng provider/alias mong muốn.

---

## 2. OpenAI Codex CLI

OpenAI Codex CLI hỗ trợ cấu hình provider tùy chỉnh trỏ trực tiếp tới endpoint **`POST /v1/responses`** của `ai-gateway`.

### Bước 1: Tạo Virtual Key & nạp biến môi trường

Tạo Virtual Key tên `codex-cli` trong **Web UI → Virtual keys**, sau đó đặt biến môi trường `AI_GATEWAY_VIRTUAL_KEY`:

```powershell
# Windows (PowerShell)
$env:AI_GATEWAY_VIRTUAL_KEY = "vkey_replace_with_your_virtual_key"
```

```bash
# macOS / Linux (Bash / Zsh)
export AI_GATEWAY_VIRTUAL_KEY="vkey_replace_with_your_virtual_key"
```

### Bước 2: Dán cấu hình vào `~/.codex/config.toml`

*(Trên Windows: `%USERPROFILE%\.codex\config.toml`; trên Linux/macOS: `~/.codex/config.toml`.)*

```toml
model_provider = "ai-gateway"
model = "gpt-6.1-sol"

[model_providers.ai-gateway]
name = "Unified AI Gateway"
base_url = "http://127.0.0.1:8787/v1"
env_key = "AI_GATEWAY_VIRTUAL_KEY"
wire_api = "responses"
```

> Bạn có thể thay `model = "gpt-6.1-sol"` bằng `gpt-6-luna` hoặc bất kỳ alias nào trỏ tới upstream `openai` / `openai_compat` hỗ trợ `/v1/responses`.

### Bước 3: Test thử bằng 1 lệnh

```bash
codex exec "Reply with one word: pong"
```

---

## 3. GitHub Copilot trên VS Code (BYOK)

VS Code hỗ trợ chế độ **Bring Your Own Key (BYOK) / OpenAI Compatible** ngay trong bảng chọn model của GitHub Copilot Chat, cho phép bạn dùng mọi alias từ `ai-gateway` (kể cả model từ CLI Bridge hoặc Fallback chain) bên trong VS Code.

### Bước 1: Tạo Virtual Key

Vào **Web UI → Virtual keys → + Create key**, đặt tên `vscode-copilot` và copy chuỗi `vkey_...`.

### Bước 2: Thêm `ai-gateway` trong VS Code Manage Models

1. Mở **GitHub Copilot Chat** trong VS Code.
2. Bấm vào menu chọn model ở góc dưới khung chat → chọn **Manage Models...**.
3. Chọn **OpenAI Compatible** (hoặc **Add Model → OpenAI Compatible**).
4. Điền thông tin:
   - **Base URL / Endpoint**: `http://127.0.0.1:8787/v1`
   - **API Key**: dán `vkey_replace_with_your_virtual_key` (VS Code tự lưu vào Secret Storage của hệ điều hành, không ghi vào `settings.json`).
   - **Model ID**: nhập tên alias hoặc `provider/model` bạn đã cấu hình trên gateway (ví dụ `smart`, `gpt-6-luna`, `gemini-4-neon-high`).
   - Bật **Tool Calling** nếu muốn dùng ở chế độ Copilot Agent.

### Bước 3: Test thử trong Copilot Chat

Chọn model vừa thêm trong Copilot Chat và gửi:

```text
Reply with "pong" and tell me what model route you are serving.
```

---

## 4. Claude Code (`/v1/messages`)

Claude Code kết nối trực tiếp vào endpoint chuẩn Anthropic **`/v1/messages`** của `ai-gateway`.

> **Lưu ý quan trọng:** Đặt `ANTHROPIC_BASE_URL` **không có hậu tố `/v1`** — Claude Code sẽ tự nối `/v1/messages` và `/v1/messages/count_tokens`.

### Bước 1: Tạo Virtual Key

Tạo Virtual Key tên `claude-code` tại **Web UI → Virtual keys**.

### Bước 2: Export biến môi trường

```bash
# macOS / Linux (Bash / Zsh)
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_API_KEY="vkey_replace_with_your_virtual_key"
export ANTHROPIC_MODEL="smart"   # hoặc anthropic/claude-sonnet-4-5
```

```powershell
# Windows (PowerShell)
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:8787"
$env:ANTHROPIC_API_KEY = "vkey_replace_with_your_virtual_key"
$env:ANTHROPIC_MODEL = "smart"
```

### Bước 3: Test thử bằng 1 lệnh

```bash
claude -p "Reply with one word: pong"
```

**Cơ chế định tuyến phía sau `/v1/messages`:**
- **Đích Anthropic gốc (Fast-Path Pass-Through):** chuyển tiếp header trong whitelist (`anthropic-version`, `anthropic-beta`), giữ nguyên prompt caching (`cache_control`) và extended thinking (`thinking` + `signature`), stream SSE không buffer.
- **Đích khác (Gemini / OpenAI / OpenAI-Compatible) hoặc khi fallback:** dịch chuẩn xác sang định dạng SSE Anthropic (đóng `content_block_stop` trước khi mở block mới).
- **`POST /v1/messages/count_tokens`:** chuyển thẳng lên Anthropic hoặc trả ước lượng heuristic (`X-Gateway-Token-Count-Mode: heuristic`) với đích non-Anthropic.

---

## 5. Cursor

### Bước 1: Tạo Virtual Key

Tạo Virtual Key tên `cursor` trong **Web UI → Virtual keys**.

### Bước 2: Cấu hình trong Cursor Settings

1. Mở **Cursor Settings → Models → OpenAI API Key**.
2. Dán `vkey_replace_with_your_virtual_key` vào ô **OpenAI API Key**.
3. Bật **Override OpenAI Base URL** và nhập:
   ```text
   http://127.0.0.1:8787/v1
   ```
4. Thêm các tên model trùng với alias trên gateway (ví dụ `smart`, `fast`, `code`, `gpt-6-luna`, `gemini-4-neon-high`).

### Bước 3: Xác minh & test thử

Bấm **Verify** trong Cursor Settings, sau đó mở khung Chat và hỏi: `"Reply with one word: pong"`.

---

## 6. Cline & Roo Code (VS Code)

Cả **Cline** và **Roo Code** đều kết nối dễ dàng qua chế độ **OpenAI Compatible**.

### Bước 1: Tạo Virtual Key

Tạo Virtual Key tên `cline` (hoặc `roo-code`) trong **Web UI → Virtual keys**.

### Bước 2: Dán cấu hình trong Settings của Extension

Mở biểu tượng bánh răng (**Settings**) trong Cline / Roo Code và điền:

- **API Provider**: `OpenAI Compatible`
- **Base URL**: `http://127.0.0.1:8787/v1`
- **API Key**: `vkey_replace_with_your_virtual_key`
- **Model ID**: nhập tên alias (ví dụ `smart`, `code`, `gpt-6-luna`, `gemini-4-neon-high`)
- *(Tùy chọn)* Bật **Supports Native Tool Calling** / **Streaming** nếu extension yêu cầu.

### Bước 3: Test thử 1 tác vụ ngắn

Bấm **Done** để lưu, sau đó gửi trong khung chat Cline / Roo Code:

```text
List the files in the root directory and summarize what this repo does in 2 sentences.
```

---

## 7. Continue.dev

### Bước 1: Tạo Virtual Key

Tạo Virtual Key tên `continue` trong **Web UI → Virtual keys** và đặt biến môi trường `AI_GATEWAY_VIRTUAL_KEY` (hoặc lưu vào Continue Secrets).

### Bước 2: Dán cấu hình vào `~/.continue/config.yaml`

```yaml
name: AI Gateway Local
version: 1.0.0
schema: v1

models:
  - name: Gateway Smart
    provider: openai
    model: smart
    apiBase: http://127.0.0.1:8787/v1
    apiKey: ${{ secrets.AI_GATEWAY_VIRTUAL_KEY }}
    roles:
      - chat
      - edit
      - apply

  - name: CLI Bridge Gemini 4 Neon
    provider: openai
    model: gemini-4-neon-high
    apiBase: http://127.0.0.1:8787/v1
    apiKey: ${{ secrets.AI_GATEWAY_VIRTUAL_KEY }}
    roles:
      - chat
      - edit
```

### Bước 3: Test thử

Mở Continue sidebar trong VS Code / JetBrains, chọn **Gateway Smart** và gửi `"Reply with one word: pong"`.

---

## 8. OpenAI & Anthropic SDK (Node.js & Python)

### Bước 1: Tạo Virtual Key & nạp biến môi trường

Tạo Virtual Key tên `my-app-sdk` và export `AI_GATEWAY_VIRTUAL_KEY="vkey_replace_with_your_virtual_key"`.

### Bước 2: Dán code mẫu

#### 8.1 Node.js / TypeScript — OpenAI SDK (`openai` v4+)

```ts
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://127.0.0.1:8787/v1',
  apiKey: process.env.AI_GATEWAY_VIRTUAL_KEY, // vkey_...
});

// 1) Chat Completions API (/v1/chat/completions)
const chat = await client.chat.completions.create({
  model: 'smart', // hoặc openai/gpt-4.1, gemini-4-neon-high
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

#### 8.2 Python — OpenAI SDK (`openai` v1+)

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8787/v1",
    api_key=os.environ["AI_GATEWAY_VIRTUAL_KEY"],  # vkey_...
)

# 1) Chat Completions (/v1/chat/completions)
chat = client.chat.completions.create(
    model="smart",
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

#### 8.3 Node.js & Python — Anthropic SDK (`/v1/messages`)

```ts
// TypeScript (@anthropic-ai/sdk)
import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({
  baseURL: 'http://127.0.0.1:8787',
  apiKey: process.env.AI_GATEWAY_VIRTUAL_KEY, // vkey_...
});

const msg = await anthropic.messages.create({
  model: 'smart',
  max_tokens: 256,
  messages: [{ role: 'user', content: 'Reply with one word: pong' }],
});
console.log(msg.content);
```

```python
# Python (anthropic)
import os
from anthropic import Anthropic

client = Anthropic(
    base_url="http://127.0.0.1:8787",
    api_key=os.environ["AI_GATEWAY_VIRTUAL_KEY"],  # vkey_...
)

msg = client.messages.create(
    model="smart",
    max_tokens=256,
    messages=[{"role": "user", "content": "Reply with one word: pong"}],
)
print(msg.content)
```

### Bước 3: Chạy thử script

Chạy file bằng `npx tsx test.ts` hoặc `python test.py` và kiểm tra kết quả trên terminal cùng mục **Web UI → Request logs**.

---

## 9. cURL Examples & Debugging Headers

### Bước 1 & 2: Đặt biến shell

```bash
export GW_URL="http://127.0.0.1:8787"
export GW_KEY="vkey_replace_with_your_virtual_key"
```

### Bước 3: Gửi các lệnh cURL kiểm thử

#### List Available Models (`GET /v1/models`)

```bash
curl -s "${GW_URL}/v1/models" \
  -H "Authorization: Bearer ${GW_KEY}"
```

#### Chat Completions — Non-Stream (`POST /v1/chat/completions`)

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

#### Chat Completions — Streaming SSE (`POST /v1/chat/completions`)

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

#### OpenAI Responses API — Non-Stream & Streaming (`POST /v1/responses`)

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

#### Anthropic Messages API (`POST /v1/messages`)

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

### Useful Response Headers for Debugging

Mọi response từ `/v1/*` đều đính kèm header chẩn đoán để đối chiếu nhanh với **Web UI → Request logs**:

| Header | Ý nghĩa |
| :--- | :--- |
| `X-Request-Id` | Mã request duy nhất của gateway (khớp với bảng Request Logs trên Web UI) |
| `X-Gateway-Provider` | Provider upstream thực tế đã phục vụ request |
| `X-Gateway-Model` | Model upstream thực tế đã phục vụ request |
| `X-Gateway-Fallback-Count` | Số lần retry/fallback trước first-byte (`0` = tầng ưu tiên đầu tiên thành công) |
| `X-Gateway-Token-Count-Mode` | Mang giá trị `heuristic` trên `/v1/messages/count_tokens` với đích non-Anthropic |
