# Unified AI Provider (AI Gateway) — Technical Specification (MVP v1)

## 1. Mục tiêu MVP & Ngoài phạm vi (Non-goals)

### 1.1 Mục tiêu MVP (v1)
Xây dựng một **Headless AI Gateway** chạy local hoặc qua Docker Compose, cung cấp một endpoint chuẩn OpenAI duy nhất cho mọi công cụ/ứng dụng cá nhân (Cursor, OpenCode, Cline, n8n, script, app web/mobile) để kết nối tới nhiều nhà cung cấp AI qua Official API Keys:
- **Inbound API chuẩn OpenAI:** `POST /v1/chat/completions` (non-stream + SSE streaming + tool calling) và `GET /v1/models`.
- **Upstream Pluggable Adapters:** Anthropic (Claude), Google (Gemini), OpenAI (ChatGPT) và các endpoint OpenAI-compatible (OpenCode Zen, OpenRouter, Ollama, vLLM…).
- **Canonical IR sẵn sàng cho v1.1:** Kiến trúc trung gian dùng mô hình content blocks (`text`, `thinking` + `signature`, `tool_use`, `tool_result`, `cache_tokens`) để bổ sung Anthropic Messages API (`/v1/messages`) ở v1.1 mà không phải đập core viết lại.
- **Quản lý Key & Resilience:** Single-tenant, hỗ trợ nhiều Virtual API Keys (lưu SHA-256 hash), Model Alias, Ordered Fallback giữa các provider/model, xoay vòng nhiều API key trên cùng provider kèm cooldown/circuit-breaker khi gặp `429`/`5xx`.
- **Ghi nhận Usage & Chi phí:** Ghi log bất đồng bộ theo batch vào SQLite (WAL mode) để thống kê token, latency, TTFT và chi phí ước tính theo Virtual Key / Provider / Model.

### 1.2 Ngoài phạm vi (Non-goals)
- **Đẩy sang v1.1:**
  - Web UI Dashboard quản lý key, provider, model alias, biểu đồ usage/chi phí.
  - Inbound Anthropic Messages API (`/v1/messages`, `/v1/messages/count_tokens`) cho Claude Code.
  - Lưu/chỉnh sửa upstream API keys động qua Web UI (DB đã chuẩn bị sẵn cấu trúc mã hóa AES-256-GCM).
- **Đẩy sang v1.2+ hoặc Không làm:**
  - Inbound OpenAI Responses API (`/v1/responses`) và stateful `previous_response_id`.
  - OAuth / Subscription / CLI Bridge (ChatGPT Plus, Claude Max, Gemini OAuth).
  - Multi-tenant (đăng ký tài khoản, phân quyền tổ chức, thanh toán/nạp tiền).
  - Semantic response caching, Embeddings/Audio/Image generation endpoints, Redis/PostgreSQL clustering.

---

## 2. Tech Stack & Quyết định kiến trúc

| Thành phần | Lựa chọn chốt | Ghi chú kỹ thuật |
|---|---|---|
| **Runtime** | **Node.js 22 LTS** | Ưu tiên ổn định Docker/TLS/native addon hơn Bun |
| **Ngôn ngữ** | **TypeScript 5.x** (`strict: true`, ESM) | Typing chặt cho Canonical IR & JSON Schema translation |
| **HTTP Framework** | **Hono** (`@hono/node-server`) | Nhẹ, chuẩn Web `Request`/`Response`/`ReadableStream` cho SSE |
| **Validation** | **Zod** | Validate `config.yaml`, env, request payload, admin API |
| **Database & ORM** | **SQLite** (`better-sqlite3`, WAL mode) + **Drizzle ORM** | 1 file DB gọn nhẹ, migration tường minh bằng `drizzle-kit` |
| **Testing** | **Vitest** | Unit test, contract/golden fixture test cho từng adapter |
| **Lint / Format** | **Biome** | 1 công cụ duy nhất cho lint + format, tốc độ cao |
| **Package Manager** | **pnpm 9+** | Cài đặt nhanh, lockfile gọn cho Docker multi-stage build |
| **Triển khai** | **Docker Compose** (local / VPS) | Single container + persistent volume cho file SQLite |

---

## 3. Kiến trúc hệ thống & Cấu trúc thư mục

### 3.1 Kiến trúc Modular Monolith (Hub-and-Spoke)
```text
Client (OpenAI SDK / Cursor / OpenCode / n8n)
   │  Authorization: Bearer vkey_...
   ▼
[Inbound Adapter: OpenAI Chat Completions]
   │  1. Validate request (Zod) & parse → CanonicalRequest
   ▼
[Core Pipeline]
   ├─ Auth Middleware (SHA-256 lookup Virtual Key, check active/allowed_models/RPM)
   ├─ Alias & Route Resolver (Model Alias → danh sách ordered targets)
   ├─ Key Pool & Circuit Breaker (Round-robin healthy keys, cooldown 429/5xx)
   ├─ Fallback Orchestrator (Retry/fallback CHỈ trước khi ghi byte đầu tiên)
   └─ Async Usage Collector (Đẩy UsageRecord vào queue → batch flush SQLite)
   │  CanonicalRequest + AbortSignal
   ▼
[Upstream Provider Adapters]
   ├─ AnthropicAdapter  (api.anthropic.com/v1/messages)
   ├─ GeminiAdapter     (generativelanguage.googleapis.com/v1beta/models/*)
   ├─ OpenAIAdapter     (api.openai.com/v1/chat/completions)
   └─ OpenAICompatAdapter (OpenCode Zen, OpenRouter, Ollama...)
```

**Ràng buộc ranh giới module:**
- Inbound Adapter **chỉ** giao tiếp với Core Pipeline thông qua `CanonicalRequest` và `AsyncIterable<CanonicalStreamEvent>` / `CanonicalResponse`.
- Upstream Adapter **không** biết về Hono context, Virtual Key hay định dạng OpenAI của client; chỉ nhận `(CanonicalRequest, ResolvedCredential, AbortSignal)` và trả về Canonical output.

### 3.2 Cấu trúc thư mục dự án
```text
unified-ai-provider/
├── AGENTS.md
├── README.md
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── biome.json
├── drizzle.config.ts
├── Dockerfile
├── docker-compose.yml
├── .env.example
├── config/
│   └── gateway.example.yaml
├── docs/
│   └── spec.md
├── src/
│   ├── index.ts                      # Entrypoint: load config, init DB, start HTTP server, graceful shutdown
│   ├── app.ts                        # Hono app assembly & middleware wiring
│   ├── config/
│   │   ├── schema.ts                 # Zod schema cho env & gateway.yaml
│   │   └── loader.ts                 # Đọc YAML + resolve env:VAR_NAME references
│   ├── core/
│   │   ├── canonical.ts              # Canonical IR types (Request, Blocks, StreamEvent, Usage, Error)
│   │   ├── errors.ts                 # GatewayError + HTTP/OpenAI error mapping + retryability classifier
│   │   ├── router.ts                 # Alias resolver + ordered target expansion
│   │   ├── key-pool.ts               # Round-robin key selector + cooldown/circuit-breaker state
│   │   ├── executor.ts               # Fallback orchestrator + AbortSignal + TTFT/latency tracking
│   │   └── pricing.ts                # Tính cost_usd từ usage + bảng pricing
│   ├── adapters/
│   │   ├── inbound/
│   │   │   └── openai-chat.ts        # OpenAI Chat Completions <-> Canonical IR + SSE serializer
│   │   └── upstream/
│   │       ├── types.ts              # Interface UpstreamAdapter
│   │       ├── registry.ts           # Factory đăng ký adapter theo provider type
│   │       ├── openai.ts             # OpenAI & OpenAI-compatible (dùng chung base logic)
│   │       ├── anthropic.ts          # Anthropic Messages API adapter
│   │       └── gemini.ts             # Google Gemini API adapter + JSON Schema sanitizer
│   ├── db/
│   │   ├── client.ts                 # better-sqlite3 + WAL pragmas + Drizzle instance
│   │   ├── schema.ts                 # Drizzle tables: virtual_keys, provider_credentials, model_pricing, usage_logs
│   │   ├── migrate.ts                # Programmatic migration runner
│   │   └── usage-queue.ts            # Async batched usage writer + graceful drain
│   ├── security/
│   │   ├── hash.ts                   # SHA-256 virtual key hashing & generator (vkey_...)
│   │   ├── crypto.ts                 # AES-256-GCM encrypt/decrypt helper (chuẩn bị cho DB credentials)
│   │   └── redaction.ts              # Logger redaction (che Authorization, api keys, prompt body)
│   ├── routes/
│   │   ├── v1.ts                     # POST /v1/chat/completions, GET /v1/models
│   │   ├── admin.ts                  # /admin/virtual-keys, /admin/usage, /admin/providers/status
│   │   └── health.ts                 # GET /healthz
│   └── cli/
│       └── index.ts                  # CLI gọn: key create/list/revoke, usage summary
├── drizzle/                          # SQL migrations sinh bởi drizzle-kit
└── tests/
    ├── unit/                         # router, key-pool, pricing, crypto, schema-sanitizer
    ├── fixtures/                     # Golden JSON/SSE fixtures cho OpenAI, Anthropic, Gemini
    │   ├── openai/
    │   ├── anthropic/
    │   └── gemini/
    ├── adapters/                     # Contract tests cho từng upstream & inbound adapter
    └── integration/                  # Full Hono app tests (mock upstream HTTP, fallback, abort, SQLite)
```

---

## 4. Thiết kế Canonical IR & Quy tắc Mapping

### 4.1 Canonical IR (`src/core/canonical.ts`)
Thiết kế theo mô hình **Content Blocks** để tương thích ngược hoàn toàn với OpenAI Chat ở v1 và nâng lên Anthropic Messages ở v1.1 mà không thay đổi cấu trúc lõi:

```ts
export type CanonicalRole = 'system' | 'user' | 'assistant' | 'tool';

export type CanonicalContentBlock =
  | { type: 'text'; text: string; cacheControl?: { type: 'ephemeral' } }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; toolName?: string; content: string; isError?: boolean }
  | { type: 'image_url'; url: string; detail?: 'auto' | 'low' | 'high' };

export interface CanonicalMessage {
  role: CanonicalRole;
  content: CanonicalContentBlock[];
}

export interface CanonicalToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  strict?: boolean;
}

export interface CanonicalRequest {
  requestId: string;
  model: string;                      // Model đã resolve cho upstream cụ thể
  messages: CanonicalMessage[];
  tools?: CanonicalToolDefinition[];
  toolChoice?: 'auto' | 'none' | 'required' | { type: 'tool'; name: string };
  stream: boolean;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stopSequences?: string[];
  responseFormat?: { type: 'text' | 'json_object' } | { type: 'json_schema'; jsonSchema: Record<string, unknown> };
  metadata?: {
    vendorExtensions?: Record<string, unknown>; // Chỗ mở cho cache_control/thinking budget ở v1.1
  };
}

export interface CanonicalUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export type CanonicalFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'error';

export type CanonicalStreamEvent =
  | { type: 'message_start'; id: string; model: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string; signature?: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | { type: 'tool_call_end'; index: number }
  | { type: 'usage'; usage: CanonicalUsage }
  | { type: 'done'; finishReason: CanonicalFinishReason }
  | { type: 'error'; code: string; message: string };
```

### 4.2 Mapping chi tiết theo từng Provider

#### A. Inbound OpenAI (`/v1/chat/completions`) ↔ Canonical IR
- **Request → Canonical:**
  - `messages[].content` dạng `string` → `[{ type: 'text', text }]`; dạng mảng parts → map `text` / `image_url`.
  - `assistant.tool_calls` → các block `tool_use` (parse JSON `function.arguments`; nếu JSON rỗng thì `{}`).
  - `role: 'tool'` (`tool_call_id`, `content`) → block `tool_result` (tra ngược tên hàm từ assistant `tool_use` trước đó để điền `toolName` phục vụ Gemini).
- **Canonical Stream → OpenAI SSE:**
  - `text_delta` → `choices[0].delta.content`.
  - `reasoning_delta` → `choices[0].delta.reasoning_content` (tương thích client đọc reasoning mà không phá OpenAI client chuẩn).
  - `tool_call_start` → `choices[0].delta.tool_calls: [{ index, id, type: 'function', function: { name, arguments: '' } }]`.
  - `tool_call_delta` → `choices[0].delta.tool_calls: [{ index, function: { arguments: argumentsDelta } }]`.
  - `usage` → chunk cuối có `choices: []`, `usage: { prompt_tokens, completion_tokens, total_tokens, prompt_tokens_details: { cached_tokens } }` (luôn emit nếu client truyền `stream_options.include_usage = true`).
  - `done` → chunk `finish_reason`, sau đó `data: [DONE]\n\n`.

#### B. Upstream OpenAI & OpenAI-Compatible (OpenCode Zen / OpenRouter / Ollama)
- Dùng chung `OpenAIUpstreamAdapter` nhận cấu hình `baseUrl`, `apiKey`, `defaultHeaders` (vd. `HTTP-Referer`/`X-Title` cho OpenRouter nếu cấu hình).
- Khi `stream: true`, tự động gắn `stream_options: { include_usage: true }` (có flag cấu hình `supportsStreamIncludeUsage: boolean`, mặc định `true` cho OpenAI/OpenRouter, có thể đặt `false` cho endpoint không hỗ trợ như Ollama bản cũ).
- Đọc SSE line-by-line bằng incremental buffer (xử lý được chunk bị cắt giữa dòng UTF-8 hoặc cắt giữa JSON).

#### C. Upstream Anthropic (Claude — `POST /v1/messages`)
- Headers bắt buộc: `x-api-key`, `anthropic-version: 2023-06-01`, `content-type: application/json`.
- `max_tokens`: bắt buộc với Anthropic — nếu client không truyền, dùng mặc định từ config (vd. `4096`).
- **Chuẩn hóa Messages:**
  - Tách toàn bộ `role: 'system'` gom vào trường `system` ở top-level (dạng mảng text blocks để giữ sẵn `cache_control`).
  - Gộp các `role: 'tool'` liên tiếp thành 1 message `role: 'user'` chứa nhiều block `{ type: 'tool_result', tool_use_id, content, is_error }`.
  - Nếu có 2 message cùng role đứng cạnh nhau sau khi chuẩn hóa, gộp `content` blocks lại để không vi phạm ràng buộc alternating roles của Anthropic.
- **SSE Event Mapping:**
  - `message_start` → lấy `message.id` + `usage.input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`.
  - `content_block_start` → lưu bảng `blockIndex → { kind, toolIndex }`:
    - `type: 'tool_use'` → emit `tool_call_start` (tăng bộ đếm `toolIndex` riêng cho OpenAI).
    - `type: 'thinking'` → theo dõi block suy luận.
  - `content_block_delta`:
    - `text_delta` → `text_delta`
    - `thinking_delta` / `signature_delta` → `reasoning_delta`
    - `input_json_delta` → `tool_call_delta`
  - `content_block_stop` → nếu là `tool_use` thì emit `tool_call_end`.
  - `message_delta` → cộng dồn `usage.output_tokens` + map `stop_reason` (`end_turn` → `stop`, `max_tokens` → `length`, `tool_use` → `tool_calls`, `refusal` → `content_filter`).
  - `message_stop` → emit `usage` tổng hợp + `done`.

#### D. Upstream Google Gemini (`POST /v1beta/models/{model}:generateContent` & `:streamGenerateContent?alt=sse`)
- Auth qua header `x-goog-api-key: <key>` (không đặt key trên URL query string để tránh lộ trong access log).
- **Chuẩn hóa Messages & Tool Calling:**
  - Tách `system` → `systemInstruction: { parts: [{ text }] }`.
  - Map role: `user` → `user`, `assistant` → `model`, `tool` → `user` chứa `functionResponse`.
  - **Map `tool_call_id` ↔ `functionResponse.name`:** Xây `Map<toolCallId, toolName>` từ các `tool_use` của assistant trước đó. Khi gặp `tool_result`, tra `toolName` để tạo `{ functionResponse: { name: toolName, response: { content } } }`. Nếu không tìm thấy (client gửi lịch sử thiếu), trả lỗi `400 invalid_request_error` rõ ràng.
  - Khi Gemini trả `functionCall` không có `id`, sinh ID ổn định `call_gemini_<nanoid>` để trả về chuẩn OpenAI.
- **JSON Schema Sanitizer (`sanitizeGeminiSchema`):**
  - Đệ quy loại bỏ các từ khóa Gemini hay từ chối: `$schema`, `$id`, `$defs` (inline hoặc bỏ nếu đơn giản), `additionalProperties`, `default`, `examples`, `title` thừa.
  - Chuyển `type: ["string", "null"]` thành `{ type: "string", nullable: true }`.
  - Đảm bảo `object` luôn có `properties` hợp lệ (tránh `properties: {}` gây lỗi ở một số model Gemini khi không có tham số: xóa `parameters` nếu hàm không có tham số).
- **Usage & Finish Reason:** Đọc `usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`, `thoughtsTokenCount`) và map `finishReason` (`STOP` → `stop`, `MAX_TOKENS` → `length`, `SAFETY`/`RECITATION` → `content_filter`; nếu có `functionCall` trong candidates thì ưu tiên `tool_calls`).

### 4.3 Chuẩn hóa Lỗi, Quy tắc Fallback & Circuit Breaker
- **Định dạng lỗi đầu ra (luôn chuẩn OpenAI):**
  ```json
  {
    "error": {
      "message": "Upstream provider rate limited after all fallback targets failed",
      "type": "rate_limit_error",
      "param": null,
      "code": "upstream_rate_limited"
    }
  }
  ```
- **Ranh giới First-Byte (BẮT BUỘC):**
  - Mọi hành động **xoay vòng key** và **fallback sang target tiếp theo** chỉ được phép thực hiện **trước khi byte response/SSE đầu tiên được gửi xuống client**.
  - Một khi đã mở SSE và gửi chunk đầu tiên cho client: nếu upstream rớt mạng hoặc báo lỗi giữa chừng, **tuyệt đối không fallback im lặng**; phát 1 SSE error event sạch, đóng stream và ghi `usage_logs` với trạng thái lỗi.
- **Phân loại lỗi & hành động:**
  | Loại lỗi upstream | Có đổi key khác cùng provider? | Có fallback target tiếp theo? | Hành động Circuit Breaker |
  |---|---|---|---|
  | `429 Too Many Requests` | Có | Có | Cooldown key theo `Retry-After` (mặc định 30s, tăng dần tối đa 5 phút) |
  | `500`, `502`, `503`, `504`, Timeout kết nối | Có (tối đa 1 lần cùng provider) | Có | Đếm lỗi liên tiếp; chạm ngưỡng 3 lần → mở circuit 30s |
  | `401`, `403` (Key hỏng/hết tiền) | Có | Có | Đánh dấu key cooldown 10 phút + log cảnh báo `WARN` (không in key) |
  | `400`, `413`, `422` (Payload/Context lỗi từ client) | **Không** | **Không** | Trả thẳng lỗi chuẩn hóa về client |
  | Client ngắt kết nối (`AbortSignal` fired) | **Không** | **Không** | Hủy `fetch` upstream ngay lập tức, dừng vòng fallback |

---

## 5. Database Schema (SQLite WAL + Drizzle), Bảo mật & Cấu hình

### 5.1 Thiết lập SQLite WAL (`src/db/client.ts`)
Chạy ngay khi mở kết nối `better-sqlite3`:
```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
```

### 5.2 Database Schema (`src/db/schema.ts`)

1. **`virtual_keys`** — Quản lý Virtual API Keys cho từng app/thiết bị:
   - `id`: `TEXT PRIMARY KEY` (UUID/nanoid)
   - `name`: `TEXT NOT NULL` (vd. `"cursor-laptop"`, `"opencode-main"`, `"n8n-prod"`)
   - `key_prefix`: `TEXT NOT NULL` (vd. `"vkey_a1b2c3..."` — 12 ký tự đầu để nhận diện)
   - `key_hash`: `TEXT NOT NULL UNIQUE` (SHA-256 hex của full key; plaintext **không bao giờ lưu DB**, chỉ trả về 1 lần lúc tạo)
   - `allowed_models_json`: `TEXT` (JSON array các model/alias được phép; `NULL` = cho phép tất cả)
   - `rate_limit_rpm`: `INTEGER` (tùy chọn giới hạn request/phút trong RAM; `NULL` = không giới hạn)
   - `monthly_budget_usd`: `REAL` (tùy chọn cảnh báo/chặn vượt ngân sách tháng; `NULL` = không giới hạn)
   - `is_active`: `INTEGER NOT NULL DEFAULT 1`
   - `created_at`: `INTEGER NOT NULL` (epoch ms)
   - `revoked_at`: `INTEGER`
   - `last_used_at`: `INTEGER`

2. **`provider_credentials`** — Chuẩn bị sẵn cho lưu key mã hóa trong DB (v1 đọc chính từ `gateway.yaml` + env; bảng này có migration & helper AES-256-GCM sẵn cho v1.1):
   - `id`: `TEXT PRIMARY KEY`
   - `provider_id`: `TEXT NOT NULL`
   - `label`: `TEXT NOT NULL`
   - `encrypted_secret`: `TEXT NOT NULL` (chuỗi `v1:<iv_b64>:<tag_b64>:<ciphertext_b64>` bằng AES-256-GCM với `ENCRYPTION_MASTER_KEY`)
   - `is_active`: `INTEGER NOT NULL DEFAULT 1`
   - `created_at`: `INTEGER NOT NULL`
   - `updated_at`: `INTEGER NOT NULL`

3. **`model_pricing`** — Bảng đơn giá USD / 1M tokens (seed từ config mặc định, cập nhật được):
   - `id`: `TEXT PRIMARY KEY`
   - `provider_type`: `TEXT NOT NULL` (`openai` | `anthropic` | `gemini` | `openai_compat`)
   - `model_pattern`: `TEXT NOT NULL` (khớp chính xác hoặc prefix, vd. `claude-sonnet-4-5`)
   - `input_per_1m_usd`: `REAL NOT NULL`
   - `output_per_1m_usd`: `REAL NOT NULL`
   - `cache_read_per_1m_usd`: `REAL NOT NULL DEFAULT 0`
   - `cache_write_per_1m_usd`: `REAL NOT NULL DEFAULT 0`
   - `updated_at`: `INTEGER NOT NULL`

4. **`usage_logs`** — Lịch sử request & chi phí (ghi bất đồng bộ qua batch queue):
   - `id`: `TEXT PRIMARY KEY`
   - `request_id`: `TEXT NOT NULL`
   - `virtual_key_id`: `TEXT NOT NULL REFERENCES virtual_keys(id)`
   - `requested_model`: `TEXT NOT NULL` (alias hoặc model client gửi)
   - `resolved_provider`: `TEXT NOT NULL`
   - `resolved_model`: `TEXT NOT NULL`
   - `credential_label`: `TEXT`
   - `is_stream`: `INTEGER NOT NULL` (`0` | `1`)
   - `status_code`: `INTEGER NOT NULL`
   - `error_code`: `TEXT`
   - `fallback_count`: `INTEGER NOT NULL DEFAULT 0`
   - `latency_ms`: `INTEGER NOT NULL`
   - `ttft_ms`: `INTEGER` (Time To First Token, `NULL` nếu lỗi trước first-byte)
   - `input_tokens`: `INTEGER NOT NULL DEFAULT 0`
   - `output_tokens`: `INTEGER NOT NULL DEFAULT 0`
   - `cache_read_tokens`: `INTEGER NOT NULL DEFAULT 0`
   - `cache_write_tokens`: `INTEGER NOT NULL DEFAULT 0`
   - `cost_usd`: `REAL NOT NULL DEFAULT 0`
   - `created_at`: `INTEGER NOT NULL`
   - **Indexes:** `idx_usage_created_at (created_at)`, `idx_usage_vkey_created (virtual_key_id, created_at)`, `idx_usage_provider_model (resolved_provider, resolved_model)`.

### 5.3 Hàng đợi ghi Usage bất đồng bộ (`src/db/usage-queue.ts`)
- Request hoàn tất (thành công hoặc lỗi) chỉ gọi `usageQueue.enqueue(record)` trong RAM (O(1), không block response).
- Worker timer xả batch vào SQLite trong **1 transaction duy nhất** khi đủ `50` bản ghi hoặc sau mỗi `500ms`.
- Đồng thời gom cập nhật `virtual_keys.last_used_at` theo batch.
- Khi nhận `SIGTERM`/`SIGINT`: ngưng nhận request mới, đợi tối đa 10s cho stream hiện tại kết thúc, gọi `usageQueue.flushNow()` trước khi đóng SQLite.

### 5.4 Cấu hình YAML & Biến môi trường
- **`.env.example`:**
  ```env
  PORT=8787
  HOST=0.0.0.0
  LOG_LEVEL=info
  DATABASE_PATH=./data/gateway.sqlite
  CONFIG_PATH=./config/gateway.yaml
  ADMIN_MASTER_KEY=change-me-at-least-32-chars
  ENCRYPTION_MASTER_KEY=change-me-32-byte-hex-or-base64

  # Upstream API keys (tham chiếu từ gateway.yaml)
  ANTHROPIC_KEY_1=
  ANTHROPIC_KEY_2=
  GEMINI_KEY_1=
  OPENAI_KEY_1=
  OPENCODE_ZEN_KEY_1=
  OPENROUTER_KEY_1=
  ```
- **`config/gateway.example.yaml`:**
  ```yaml
  server:
    requestTimeoutMs: 120000
    connectTimeoutMs: 15000
    defaultMaxTokens: 4096

  resilience:
    rateLimitCooldownMs: 30000
    maxCooldownMs: 300000
    consecutiveErrorsToTrip: 3
    circuitOpenMs: 30000

  providers:
    anthropic:
      type: anthropic
      baseUrl: https://api.anthropic.com
      keys:
        - label: anthropic-primary
          apiKey: env:ANTHROPIC_KEY_1
        - label: anthropic-backup
          apiKey: env:ANTHROPIC_KEY_2

    gemini:
      type: gemini
      baseUrl: https://generativelanguage.googleapis.com
      keys:
        - label: gemini-primary
          apiKey: env:GEMINI_KEY_1

    openai:
      type: openai
      baseUrl: https://api.openai.com/v1
      keys:
        - label: openai-primary
          apiKey: env:OPENAI_KEY_1

    opencode-zen:
      type: openai_compat
      baseUrl: https://opencode.ai/zen/v1
      supportsStreamIncludeUsage: true
      keys:
        - label: opencode-zen-1
          apiKey: env:OPENCODE_ZEN_KEY_1

    ollama-local:
      type: openai_compat
      baseUrl: http://host.docker.internal:11434/v1
      supportsStreamIncludeUsage: false
      keys:
        - label: ollama
          apiKey: ollama

  aliases:
    smart:
      targets:
        - provider: anthropic
          model: claude-sonnet-4-5
        - provider: gemini
          model: gemini-2.5-pro
        - provider: openai
          model: gpt-4.1

    fast:
      targets:
        - provider: gemini
          model: gemini-2.5-flash
        - provider: openai
          model: gpt-4.1-mini

    code:
      targets:
        - provider: anthropic
          model: claude-sonnet-4-5
        - provider: opencode-zen
          model: claude-sonnet-4-5

  # Cho phép gọi trực tiếp theo cú pháp "<provider>/<model>" (vd. "gemini/gemini-2.5-pro")
  allowDirectProviderPrefix: true
  ```

---

## 6. API Endpoints

### 6.1 Client API (Bearer `vkey_...`)
- **`POST /v1/chat/completions`**
  - Hỗ trợ `stream: false` và `stream: true` (SSE `text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`).
  - Hỗ trợ `tools`, `tool_choice`, `temperature`, `top_p`, `max_tokens`, `stop`, `response_format`, `stream_options.include_usage`.
  - Trả kèm header `X-Request-Id`, `X-Gateway-Provider`, `X-Gateway-Model`, `X-Gateway-Fallback-Count` để dễ debug từ client.
- **`GET /v1/models`**
  - Trả định dạng OpenAI `{ object: "list", data: [...] }` gồm danh sách các alias (và model trực tiếp nếu bật) mà Virtual Key hiện tại được phép truy cập.

### 6.2 Health Endpoint (Public / Local)
- **`GET /healthz`**
  - Kiểm tra kết nối SQLite (`SELECT 1`), trả `{ status: "ok", uptimeSec, db: "ok", providersLoaded }`. Không trả bất kỳ thông tin key/config nhạy cảm nào.

### 6.3 Admin API (Bearer `ADMIN_MASTER_KEY`, so sánh constant-time bằng `crypto.timingSafeEqual`) + CLI Wrapper
- **`POST /admin/virtual-keys`**
  - Body: `{ name, allowedModels?, rateLimitRpm?, monthlyBudgetUsd? }`
  - Response `201`: `{ id, name, keyPrefix, apiKey: "vkey_...", createdAt }` — **chỉ hiển thị `apiKey` 1 lần duy nhất**.
- **`GET /admin/virtual-keys`** — Liệt kê metadata, `keyPrefix`, `isActive`, `lastUsedAt` (không bao giờ trả `keyHash`).
- **`DELETE /admin/virtual-keys/:id`** — Thu hồi mềm (`is_active = 0`, `revoked_at = now`), có hiệu lực tức thì.
- **`GET /admin/usage`** — Query `?from=<iso>&to=<iso>&virtualKeyId=<id>&provider=<id>` → tổng request, tổng token (in/out/cache), tổng `costUsd`, latency trung bình, breakdown theo `model` và `virtualKey`.
- **`GET /admin/providers/status`** — Trạng thái từng key trong pool (`healthy` / `cooldown` + `cooldownUntil`, `consecutiveErrors`) — chỉ hiện `label`, không hiện API key.
- **Admin CLI mỏng (`pnpm cli ...`)** thao tác trực tiếp DB/Admin API để vận hành nhanh không cần curl thủ công:
  - `pnpm cli key create --name cursor [--models smart,fast]`
  - `pnpm cli key list`
  - `pnpm cli key revoke <id>`
  - `pnpm cli usage [--days 7]`

---

## 7. Tiêu chí hoàn thành (Acceptance Criteria) & Lộ trình cho Builder

### 7.1 Tiêu chí hoàn thành MVP (Acceptance Criteria)
1. **Giao thức & Tương thích:** Client dùng OpenAI SDK chính thức (hoặc `curl`) gọi được `GET /v1/models` và `POST /v1/chat/completions` (cả `stream: false` và `stream: true`) tới cả 4 nhóm upstream: **Anthropic, Gemini, OpenAI, OpenAI-compat**.
2. **Tool Calling đa lượt:** Pass contract test gọi hàm (single tool call + parallel tool calls + gửi `tool_result` trả lời vòng 2) trên cả OpenAI, Claude và Gemini (bao gồm test sanitize JSON Schema có `additionalProperties`/`$schema` cho Gemini và map đúng `tool_call_id` ↔ `functionResponse.name`).
3. **Canonical IR sẵn sàng v1.1:** Có test xác nhận `AnthropicUpstreamAdapter` giữ nguyên được `thinking` + `signature` và `cacheReadTokens`/`cacheWriteTokens` trong `CanonicalStreamEvent` & `CanonicalUsage`.
4. **Resilience & First-byte Fallback:**
   - Key 1 trả `429` → tự xoay sang Key 2 cùng provider và đặt cooldown cho Key 1.
   - Provider 1 hết key khả dụng hoặc lỗi `503` trước byte đầu tiên → tự fallback sang Target 2 theo thứ tự alias và ghi nhận `fallback_count = 1`.
   - Lỗi `400` từ client → **không** fallback, trả lỗi chuẩn OpenAI ngay.
   - Lỗi xảy ra sau khi đã gửi SSE chunk đầu → **không** fallback, phát SSE error event sạch và đóng stream.
   - Client hủy request giữa chừng → `AbortSignal` kích hoạt hủy upstream request ngay lập tức (có integration test xác nhận).
5. **SQLite WAL & Async Usage:** Chạy test bắn 20 request đồng thời không bị `SQLITE_BUSY`; toàn bộ 20 bản ghi được flush vào `usage_logs` với đầy đủ token/TTFT/latency/cost; tắt server bằng `SIGTERM` không mất bản ghi đang nằm trong queue.
6. **Bảo mật:** Virtual Key lưu SHA-256 hash; key bị revoke lập tức trả `401`; Admin API từ chối sai key bằng `timingSafeEqual`; log không chứa `Bearer ...`, `x-api-key`, `x-goog-api-key` hay nội dung prompt/completion mặc định.
7. **Docker & Kiểm thử:** `docker compose up --build` khởi chạy sạch trên Node 22 LTS, `/healthz` trả `200`, file SQLite bền vững trong volume; toàn bộ `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` đều xanh.

### 7.2 Lộ trình chia 4 Milestone / PR cho Builder
- **PR 1 — Foundation, Config, SQLite WAL & Virtual Key Auth/Admin:**
  - Khởi tạo repo TypeScript + Hono + Drizzle (`better-sqlite3` WAL) + Zod + Biome + Vitest.
  - Config loader (`gateway.yaml` + `env:` resolver) + SQLite schema & migrations.
  - Virtual Key auth middleware, Admin endpoints (`/admin/virtual-keys`, `/healthz`), AES-256-GCM helper, CLI `key create/list/revoke`, unit tests.
- **PR 2 — Canonical IR, OpenAI Inbound/Upstream & Core Resilience Pipeline:**
  - Định nghĩa đầy đủ `Canonical IR` (`src/core/canonical.ts`).
  - `OpenAIInboundAdapter` + `OpenAIUpstreamAdapter` (hỗ trợ cả OpenAI & OpenAI-compat như OpenCode Zen/OpenRouter/Ollama).
  - Alias Resolver, Key Pool (round-robin + cooldown/circuit-breaker), Fallback Executor (first-byte rule + `AbortSignal` end-to-end), Async Usage Queue + pricing + `/admin/usage` + `/admin/providers/status`.
  - Integration tests + golden fixtures cho OpenAI non-stream, SSE, tool calling, fallback và abort.
- **PR 3 — Anthropic (Claude) & Google (Gemini) Upstream Adapters:**
  - `AnthropicUpstreamAdapter`: chuẩn hóa system/role merging, SSE `content_block_*`, `thinking` + `signature`, `tool_use`/`tool_result`, cache token accounting.
  - `GeminiUpstreamAdapter`: `systemInstruction`, `sanitizeGeminiSchema`, map `tool_call_id ↔ functionResponse.name`, streaming SSE, `usageMetadata`.
  - Golden fixture contract tests cho cả Anthropic & Gemini + cross-provider fallback integration tests (Anthropic 429 → Gemini → OpenAI).
- **PR 4 — Docker Compose, Security Hardening & Runbook:**
  - Multi-stage `Dockerfile` (Node 22 LTS), `docker-compose.yml`, `.env.example`, `config/gateway.example.yaml`.
  - Redaction audit test (đảm bảo zero secret/prompt leak trong log), concurrency test (20 parallel requests với SQLite WAL), graceful shutdown queue drain test.
  - Hoàn thiện `README.md` (hướng dẫn chạy local/Docker + cấu hình mẫu cho Cursor, OpenCode, n8n).
