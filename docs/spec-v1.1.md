# Unified AI Provider (AI Gateway) — Technical Specification (v1.1)

Tài liệu này mở rộng trên nền tảng MVP v1 (`docs/spec.md`, commit `main @ 7cd0509`). Mọi quy ước cốt lõi của v1 (`AbortSignal` end-to-end, ranh giới First-Byte Fallback, SQLite WAL + Async Usage Queue, redaction không log secret/prompt) tiếp tục có hiệu lực.

---

## 1. Mục tiêu v1.1 & Ngoài phạm vi (Non-goals)

### 1.1 Mục tiêu v1.1
1. **Inbound Anthropic Messages API (`/v1/messages`, `/v1/messages/count_tokens`):** Cho phép cắm trực tiếp **Claude Code** và Anthropic SDK. Chạy **Fast-Path Pass-Through** đầy đủ tính năng khi target là Claude (`anthropic`), và **Best-Effort Translation** khi target/fallback là Gemini/OpenAI/OpenAI-compat.
2. **Quản trị động 100% qua SQLite DB & Atomic Hot-Reload:** Lưu động **Custom Providers**, **Model Aliases** và **Upstream Keys** (mã hóa AES-256-GCM trong `provider_credentials`). Hỗ trợ vận hành hoàn toàn không cần `gateway.yaml` (hoặc merge tương thích ngược với YAML), hot-reload `Router` + `KeyPool` nguyên tử mà **không mất trạng thái cooldown/circuit-breaker** của các key không đổi.
3. **Provider Presets & Hỗ trợ gói Pro an toàn:** Tích hợp catalog preset cho các dịch vụ có API key/endpoint chuẩn (**OpenCode Go / Zen**, OpenRouter, Ollama, Anthropic, Gemini, OpenAI…) và cho phép tạo Custom Provider (`openai_compat` / `anthropic`) trên UI để kết nối tới proxy/bridge ngoài (`http://host.docker.internal:<port>`) khi cần.
4. **Web UI Dashboard + Chat Playground (`web/`):** 5 màn hình quản trị gọn nhẹ phục vụ chung trên cùng server Hono (`/ui`) & 1 container Docker, xác thực bằng `ADMIN_MASTER_KEY` qua HttpOnly session cookie (vẫn giữ Bearer token cho CLI/script).

### 1.2 Ngoài phạm vi (Non-goals của v1.1)
- **Không** nhúng OAuth/session-cookie reverse-engineered (Claude Web, Antigravity consumer OAuth) hoặc subprocess CLI bridge vào core `ai-gateway`.
- **Không** làm Inbound OpenAI Responses API (`/v1/responses`) và stateful `previous_response_id`.
- **Không** làm multi-tenant (đăng ký nhiều tài khoản user, phân quyền RBAC).
- **Không** lưu nội dung prompt/completion vào SQLite `usage_logs` (chỉ lưu metadata, token, latency, chi phí).
- **Không** kéo thêm Redis, PostgreSQL hay container Nginx riêng.

---

## 2. Database Schema mở rộng, Merge/Precedence & Atomic Hot-Reload

### 2.1 Mở rộng Schema SQLite WAL (`src/db/schema.ts` + Drizzle migration)

1. **Bảng mới `providers`** — Lưu định nghĩa provider động / custom provider:
   - `id`: `TEXT PRIMARY KEY` (slug `^[a-z0-9][a-z0-9_-]{0,63}$`, vd. `opencode-zen`, `local-bridge`)
   - `display_name`: `TEXT NOT NULL`
   - `type`: `TEXT NOT NULL` (`'anthropic' | 'gemini' | 'openai' | 'openai_compat'`)
   - `base_url`: `TEXT NOT NULL` (URL `http://` hoặc `https://`; cho phép `localhost` và `host.docker.internal` để cắm Ollama/bridge ngoài)
   - `default_headers_json`: `TEXT` (JSON `Record<string, string>` cho header không nhạy cảm như `HTTP-Referer`, `X-Title`)
   - `supports_stream_include_usage`: `INTEGER NOT NULL DEFAULT 1` (`0 | 1`)
   - `preset_id`: `TEXT` (nullable — tham chiếu preset đã dùng khi tạo)
   - `is_active`: `INTEGER NOT NULL DEFAULT 1`
   - `created_at`: `INTEGER NOT NULL`
   - `updated_at`: `INTEGER NOT NULL`

2. **Bảng mới `model_aliases`** — Lưu Model Alias & chuỗi Ordered Fallback động:
   - `alias`: `TEXT PRIMARY KEY` (tên alias hoặc model ID, vd. `smart`, `code`, `claude-sonnet-4-5`)
   - `targets_json`: `TEXT NOT NULL` (JSON mảng không rỗng `Array<{ provider: string; model: string }>`, validate bằng Zod)
   - `description`: `TEXT`
   - `is_active`: `INTEGER NOT NULL DEFAULT 1`
   - `created_at`: `INTEGER NOT NULL`
   - `updated_at`: `INTEGER NOT NULL`

3. **Cập nhật bảng `provider_credentials`** (tận dụng bảng đã có từ v1 + migration bổ sung):
   - Giữ nguyên: `id`, `provider_id`, `label`, `encrypted_secret` (AES-256-GCM qua `src/security/crypto.ts`), `is_active`, `created_at`, `updated_at`.
   - Thêm cột: `key_hint TEXT NOT NULL DEFAULT ''` — lưu chuỗi che sẵn lúc tạo/cập nhật (vd. `sk-ant-...9x2a`, chỉ giữ tối đa 6 ký tự đầu + 4 ký tự cuối; nếu key < 14 ký tự thì lưu `****`) để `GET /admin/credentials` **không bao giờ cần giải mã secret**.
   - Thêm unique index: `uq_provider_cred_label (provider_id, label)`.

4. **Cập nhật bảng `usage_logs` (phục vụ Chat Playground không phá FK v1):**
   - Thêm cột `source TEXT NOT NULL DEFAULT 'api'` (`'api' | 'playground'`).
   - Khi khởi động migration/seed, upsert 1 bản ghi hệ thống cố định trong `virtual_keys`:
     - `id = '__admin_playground__'`, `name = 'Admin Playground'`, `key_prefix = 'internal'`, `key_hash = 'system_non_authable_playground'`, `is_active = 0`.
   - Bản ghi này **không thể dùng để gọi `/v1/*`** (vì `is_active = 0` và `key_hash` không phải SHA-256 hợp lệ), bị ẩn khỏi danh sách key quản trị thông thường, nhưng đảm bảo toàn bộ request từ Chat Playground vẫn đi qua `UsageQueue` và giữ trọn ràng buộc khóa ngoại SQLite mà không cần rebuild bảng `usage_logs`.

### 2.2 Quy tắc Boot không cần YAML & Merge/Precedence (DB vs `gateway.yaml`)

- **Zero-YAML Boot:**
  - Nếu file `CONFIG_PATH` (`./config/gateway.yaml`) **không tồn tại** hoặc rỗng: server vẫn khởi động bình thường với giá trị mặc định an toàn (`requestTimeoutMs: 120000`, `connectTimeoutMs: 15000`, `defaultMaxTokens: 4096`, `resilience` mặc định, `allowDirectProviderPrefix: true`, danh sách YAML providers/aliases rỗng) và nạp toàn bộ cấu hình từ SQLite.
  - Chỉ fail-fast lúc khởi động nếu file YAML tồn tại nhưng sai cú pháp/schema Zod, hoặc nếu có bản ghi active trong `provider_credentials` mà `ENCRYPTION_MASTER_KEY` bị thiếu/không hợp lệ.
- **Quy tắc Merge & Precedence (DB luôn thắng YAML khi trùng khóa):**
  1. **Providers (khớp theo `id`):** Hợp nhất `yamlProviders` + `dbProviders`. Nếu cùng `id`, bản ghi DB ghi đè cấu hình YAML (nếu DB đặt `is_active = 0` → tắt provider đó). API trả kèm `source: 'yaml' | 'db' | 'override'`. Xóa bản ghi DB override sẽ khôi phục lại cấu hình YAML nền (nếu có).
  2. **Credentials (khớp theo `(provider_id, label)`):** Thu thập YAML keys (`runtimeId = yaml:<providerId>:<label>`) và DB keys (`runtimeId = db:<cred.id>`). Nếu DB có bản ghi trùng `(provider_id, label)` với YAML → **DB ghi đè YAML** (cho phép xoay hoặc tắt nóng 1 YAML key ngay trên UI). Key có `is_active = 0` bị loại khỏi `KeyPool`.
  3. **Model Aliases (khớp theo `alias`):** Hợp nhất `yamlAliases` + `dbAliases`. Cùng `alias` → **DB ghi đè YAML** (`is_active = 0` → tắt alias). Khi tạo/sửa alias qua Admin API, validate mọi `target.provider` phải tồn tại trong tập effective providers (trả `400` nếu trỏ tới provider không tồn tại).

### 2.3 Chiến lược Atomic Hot-Reload (`src/core/runtime.ts`)
- Đóng gói trạng thái định tuyến hiện hành vào 1 snapshot bất biến:
  ```ts
  export interface RuntimeSnapshot {
    version: number;
    providers: Map<string, EffectiveProviderConfig>;
    router: ModelRouter;
    keyPool: KeyPool;
    loadedAt: number;
  }
  ```
- Mọi thao tác CRUD thành công trên `providers`, `provider_credentials`, `model_aliases` đều gọi `runtime.reloadFromDb()`:
  1. Đọc lại 3 bảng từ SQLite + merge với `yamlBaseline` đã giữ trong RAM.
  2. Dựng `ModelRouter` và `KeyPool` mới.
  3. **Bảo toàn Cooldown / Circuit-Breaker:** Với mỗi key trong `KeyPool` mới, tính `secretFingerprint = sha256(providerId + ':' + resolvedApiKey)`. Nếu key cũ có cùng `(providerId, runtimeId, secretFingerprint)`, copy nguyên trạng thái `{ cooldownUntil, consecutiveErrors, lastErrorCode, lastErrorAt }` sang `KeyPool` mới. Nếu key vừa được **xoay secret mới** (fingerprint đổi), tự động xóa cooldown cũ để key mới dùng được ngay lập tức.
  4. Hoán đổi tham chiếu `this.snapshot = nextSnapshot` một cách nguyên tử. Các request/SSE stream đang chạy tiếp tục dùng snapshot cũ đến khi kết thúc — không race condition, không đứt stream.

---

## 3. Admin Session Auth & API mở rộng

### 3.1 Session Auth & Bảo vệ CSRF (`/admin/auth/*`)
- **Không lưu `ADMIN_MASTER_KEY` trong `localStorage` hay bundle frontend.**
- **Endpoints:**
  - `POST /admin/auth/login` — Body `{ key: string }`.
    - Rate-limit trong RAM: tối đa **10 lần thử sai / 5 phút / IP** (trả `429 Retry-After`).
    - So sánh `key` với `ADMIN_MASTER_KEY` bằng `crypto.timingSafeEqual` trên bản băm SHA-256 của cả hai phía.
    - Trả `200 { authenticated: true, expiresAt }` kèm cookie `ai_gw_session`:
      - Giá trị: `v1.<expEpochSec>.<nonceHex>.<hmacSha256Hex>` ký bằng `HMAC-SHA256(ADMIN_MASTER_KEY, 'ai-gw-session-v1:' + exp + '.' + nonce)`.
      - Thuộc tính: `HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` (12 giờ); bật `Secure` tự động khi `COOKIE_SECURE=true` hoặc header `X-Forwarded-Proto: https`.
  - `POST /admin/auth/logout` — Xóa cookie (`Max-Age=0`), trả `200 { ok: true }`.
  - `GET /admin/auth/me` — Kiểm tra session hiện tại, trả `200 { authenticated: true, authMode: 'cookie' | 'bearer' }` hoặc `401`.
- **Middleware `/admin/*` kép + Chống CSRF:**
  - Chấp nhận **hoặc** `Authorization: Bearer <ADMIN_MASTER_KEY>` (giữ nguyên tương thích CLI/curl) **lẫn** cookie `ai_gw_session` hợp lệ.
  - Khi xác thực bằng cookie trên các method thay đổi trạng thái (`POST`, `PATCH`, `PUT`, `DELETE`, trừ `/admin/auth/login`): bắt buộc có header `X-Requested-With: fetch` (kết hợp `SameSite=Strict` để chặn CSRF form/cross-site).

### 3.2 Các Admin API mới
1. **Provider Presets (`GET /admin/presets`):**
   - Trả danh mục cấu hình mẫu sẵn cho UI:
     - `anthropic` (`https://api.anthropic.com`, type `anthropic`)
     - `gemini` (`https://generativelanguage.googleapis.com`, type `gemini`)
     - `openai` (`https://api.openai.com/v1`, type `openai`)
     - `opencode-zen` (`https://opencode.ai/zen/v1`, type `openai_compat`, `supportsStreamIncludeUsage: true`)
     - `opencode-go` (`https://opencode.ai/zen/v1`, type `openai_compat`, ghi chú cho người dùng đổi base URL/endpoint theo gói nếu cần)
     - `openrouter` (`https://openrouter.ai/api/v1`, type `openai_compat`)
     - `ollama-local` (`http://host.docker.internal:11434/v1`, type `openai_compat`, `supportsStreamIncludeUsage: false`)
     - `external-bridge-openai` (`http://host.docker.internal:8080/v1`, type `openai_compat` — mẫu cắm proxy/bridge chạy trên host)
     - `external-bridge-anthropic` (`http://host.docker.internal:8080`, type `anthropic`)
2. **Providers CRUD:**
   - `GET /admin/providers` — Danh sách effective providers kèm `source`, số lượng key active/healthy, và danh sách alias đang tham chiếu.
   - `POST /admin/providers` — Tạo provider động trong DB → hot-reload.
   - `PATCH /admin/providers/:id` — Cập nhật `displayName`, `baseUrl`, `defaultHeaders`, `supportsStreamIncludeUsage`, `isActive` (nếu là provider từ YAML, tự tạo bản ghi DB override) → hot-reload.
   - `DELETE /admin/providers/:id` — Xóa bản ghi DB. Trả `409 Conflict` (liệt kê alias phụ thuộc) nếu xóa làm mất provider đang được alias active tham chiếu (trừ khi truyền `?force=true`).
3. **Upstream Credentials CRUD & Test Key:**
   - `GET /admin/credentials?providerId=` — Liệt kê tất cả keys (DB + YAML) với `id`, `providerId`, `label`, `keyHint`, `source`, `isActive`, và trạng thái sức khỏe realtime từ `KeyPool` (`healthy`, `cooldownUntil`, `consecutiveErrors`). **Không giải mã, không trả plaintext.**
   - `POST /admin/credentials` — Body `{ providerId, label, apiKey, isActive? }`. Mã hóa AES-256-GCM (trả `500/400` rõ ràng nếu thiếu `ENCRYPTION_MASTER_KEY`), lưu `keyHint`, hot-reload `KeyPool`.
   - `PATCH /admin/credentials/:id` — Cập nhật `label`, `isActive`, hoặc xoay `apiKey` mới → hot-reload (reset cooldown nếu xoay `apiKey`).
   - `DELETE /admin/credentials/:id` — Xóa khỏi DB → hot-reload.
   - `POST /admin/credentials/:id/test` — Kiểm tra key sống/chết với timeout 10s, **ưu tiên endpoint 0-token**:
     - `anthropic`: `GET {baseUrl}/v1/models` (`x-api-key`, `anthropic-version: 2023-06-01`).
     - `gemini`: `GET {baseUrl}/v1beta/models` (`x-goog-api-key`).
     - `openai` / `openai_compat`: `GET {baseUrl}/models` (`Authorization: Bearer ...`).
     - Trả `{ ok: boolean, statusCode, latencyMs, modelsCount?, message }` (đã redact mọi secret khỏi `message`).
4. **Model Aliases CRUD:**
   - `GET /admin/aliases` — Danh sách effective aliases + `source`.
   - `POST /admin/aliases` — Body `{ alias, targets: [{ provider, model }], description?, isActive? }` → hot-reload.
   - `PATCH /admin/aliases/:alias` — Cập nhật `targets`, `description`, `isActive` → hot-reload.
   - `DELETE /admin/aliases/:alias` — Xóa khỏi DB → hot-reload.
5. **Request Logs (Phân trang):**
   - `GET /admin/logs?page=1&pageSize=50&from=&to=&virtualKeyId=&provider=&model=&status=ok|error&source=api|playground`
   - Trả `{ items, total, page, pageSize }` từ `usage_logs` (sắp xếp `created_at DESC`, tối đa `pageSize = 100`, tuyệt đối không chứa prompt/secret).
6. **Chat Playground (`POST /admin/playground/chat`):**
   - Bảo vệ bởi Admin Auth (cookie hoặc Bearer) — không cần lộ Virtual Key xuống trình duyệt.
   - Body: `{ model, messages, system?, stream?: boolean, temperature?, maxTokens?, protocol?: 'openai' | 'anthropic' }`.
   - Đi qua **đúng luồng `Router` + `KeyPool` + `Executor` + `UsageQueue`** (ghi nhận `virtual_key_id = '__admin_playground__'`, `source = 'playground'`).
   - Khi `stream: true`: phát SSE chuẩn cho UI gồm các sự kiện `delta` (text/reasoning), `meta` (`requestId`, `provider`, `resolvedModel`, `fallbackCount`, `ttftMs`, `latencyMs`, `usage`, `costUsd`), `error`, `done`.

---

## 4. Inbound Anthropic Messages API (`/v1/messages` & `/v1/messages/count_tokens`)

### 4.1 Xác thực tương thích kép
- Trên nhóm route `/v1/messages*`: middleware Virtual Key chấp nhận **cả `x-api-key: vkey_...`** (Claude Code / Anthropic SDK gửi mặc định) **lẫn `Authorization: Bearer vkey_...`**.
- Vẫn áp dụng đầy đủ kiểm tra `is_active`, `allowed_models_json`, `rate_limit_rpm`, `monthly_budget_usd`.
- Mọi lỗi trả ra từ `/v1/messages*` đều tuân thủ **Anthropic Error Envelope**:
  ```json
  { "type": "error", "error": { "type": "authentication_error", "message": "..." } }
  ```

### 4.2 Nhánh 1 — Fast-Path Pass-Through (khi target resolved có `type === 'anthropic'`)
- Mục tiêu: **Claude Code hoạt động nguyên vẹn 100%** (prompt caching `cache_control`, extended thinking + `signature`, interleaved thinking, computer use/MCP tools, `anthropic-beta`).
- **Xử lý Request:**
  - Validate cấu trúc tối thiểu bằng Zod (`model`, `max_tokens`, `messages` là mảng không rỗng) nhưng dùng `.passthrough()` để giữ nguyên mọi field hợp lệ của Anthropic (`system`, `thinking`, `tools`, `tool_choice`, `metadata`, `cache_control`…).
  - Chỉ thay trường `model` thành `target.model` đã resolve từ `Router`.
  - **Header whitelist forward:** `anthropic-version` (mặc định `'2023-06-01'`), `anthropic-beta`. **Tuyệt đối lọc bỏ** `x-api-key`, `authorization`, `host`, `content-length` của client; gắn `x-api-key` từ `KeyPool`.
- **Xử lý Response & Streaming:**
  - Chạy trong vòng `Executor` với `AbortSignal` end-to-end: nếu lỗi retryable (`429`/`5xx`/timeout/`401`) xảy ra **trước first-byte** → xoay key khác trong pool Anthropic; nếu hết key Anthropic và alias có target tiếp theo (vd. Gemini/OpenAI) → tự động chuyển sang **Nhánh 2 (Translation)**!
  - Nếu thành công: stream byte/SSE trực tiếp về client thông qua một **non-blocking SSE tap** để bóc `message_start` (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) + `message_delta` (`output_tokens`) + `ttft_ms` phục vụ `UsageQueue` mà không chỉnh sửa payload trả về client.

### 4.3 Nhánh 2 — Cross-Provider Translation (khi target hoặc fallback là `gemini` / `openai` / `openai_compat`)
- **Inbound Parser (`src/adapters/inbound/anthropic-messages.ts`):**
  - `system` (`string` hoặc `Array<{ type: 'text', text, cache_control? }>`) → `CanonicalMessage { role: 'system' }`.
  - `messages[]` (`user`/`assistant`):
    - `text` → `{ type: 'text' }`
    - `thinking` → `{ type: 'thinking', thinking, signature }`
    - `tool_use` → `{ type: 'tool_use', id, name, input }` (ghi nhận `id -> name` vào map)
    - `tool_result` → tách thành `CanonicalMessage { role: 'tool', content: [{ type: 'tool_result', toolUseId, toolName, content, isError }] }` (nếu `content` dạng array text blocks thì nối thành chuỗi sạch)
    - `image` (`base64` → data URI `data:<media_type>;base64,<data>`, hoặc `url`) → `{ type: 'image_url' }`
  - `tools[]` (`name`, `description`, `input_schema`) → `CanonicalToolDefinition[]`.
  - `tool_choice`: `auto` → `'auto'`, `any` → `'required'`, `none` → `'none'`, `{ type: 'tool', name }` → `{ type: 'tool', name }`.
- **Anthropic SSE State Machine (`serializeAnthropicSse`):**
  - Chuyển đổi `AsyncIterable<CanonicalStreamEvent>` sang chuỗi sự kiện SSE chuẩn Anthropic, đảm bảo **máy trạng thái block hợp lệ tuyệt đối** (đóng block cũ bằng `content_block_stop` trước khi mở block loại mới):
    1. Chunk đầu tiên phát `event: message_start` (kèm `message.id`, `model`, `role: 'assistant'`, `usage.input_tokens`).
    2. `reasoning_delta` → mở block `{ type: 'thinking', thinking: '' }` nếu chưa mở, phát `content_block_delta` (`thinking_delta` / `signature_delta`).
    3. `text_delta` → đóng block trước nếu khác `text`, mở `{ type: 'text', text: '' }`, phát `text_delta`.
    4. `tool_call_start` / `tool_call_delta` / `tool_call_end` → đóng block trước nếu đang mở, mở `{ type: 'tool_use', id, name, input: {} }`, phát `input_json_delta`, đóng bằng `content_block_stop`.
    5. `usage` + `done` → đóng mọi block còn mở, phát `event: message_delta` (`stop_reason`: `stop→end_turn`, `length→max_tokens`, `tool_calls→tool_use`, `content_filter→refusal`, `usage: { output_tokens }`), cuối cùng `event: message_stop`.
    6. Lỗi giữa chừng stream → phát `event: error` với Anthropic error envelope rồi đóng stream sạch.

### 4.4 `POST /v1/messages/count_tokens`
- Xác thực Virtual Key (`x-api-key` / `Bearer`) và resolve target đầu tiên qua `Router`.
- Nếu target là `anthropic`: forward thẳng tới `{baseUrl}/v1/messages/count_tokens` với key từ `KeyPool` + `anthropic-version`/`anthropic-beta` headers, trả nguyên JSON `{ input_tokens }`.
- Nếu target là `gemini` / `openai` / `openai_compat`: tính ước lượng cục bộ xác định (`Math.ceil(totalChars / 4)` trên `system`, `messages`, `tools` + 4 tokens overhead/message), trả `200 { input_tokens }` kèm header `X-Gateway-Token-Count-Mode: heuristic`.

---

## 5. Web UI Dashboard & Chat Playground (`web/`)

### 5.1 Tech Stack & Cấu trúc thư mục
- **Stack:** **React 19 + Vite + TypeScript + Tailwind CSS v4 + Lucide React + Recharts** (nằm trong thư mục `web/`, quản lý bằng pnpm workspace hoặc scripts từ root `package.json`).
- **Cấu trúc thư mục:**
  ```text
  web/
  ├── package.json
  ├── tsconfig.json
  ├── vite.config.ts            # base: '/ui/', dev server proxy /admin -> http://localhost:8787
  ├── index.html
  └── src/
      ├── main.tsx
      ├── App.tsx               # AuthGate + Sidebar Shell + Client routing
      ├── lib/
      │   └── api.ts            # Typed fetch wrapper (credentials: 'include', header X-Requested-With: fetch)
      ├── components/           # Shell, StatCard, Badge, Modal, ConfirmDialog, CopySecretBox
      └── pages/
          ├── LoginPage.tsx
          ├── OverviewPage.tsx
          ├── VirtualKeysPage.tsx
          ├── ProvidersPage.tsx # 3 sub-tabs: Providers (+ Presets) | Upstream Keys (+ Test) | Aliases
          ├── LogsPage.tsx
          └── PlaygroundPage.tsx
  ```

### 5.2 Thiết kế 5 màn hình chính
1. **Overview & Usage Charts:**
   - Bộ lọc nhanh: `24h` / `7d` / `30d`, lọc theo Virtual Key và Provider.
   - 4 thẻ KPI: Tổng Request, Tổng Tokens (tách In / Out / Cache Read), Chi phí ước tính (USD), Latency trung bình & TTFT trung bình (+ tỷ lệ lỗi/fallback).
   - Biểu đồ Recharts: (a) Area/Bar chart chi phí & tokens theo ngày/giờ, (b) Breakdown theo Model & Virtual Key.
2. **Virtual Keys:**
   - Tạo mới Virtual Key (tên, allowed models multi-select từ danh sách alias/providers, RPM, monthly budget).
   - Modal hiển thị plaintext `vkey_...` **1 lần duy nhất** kèm nút Copy + snippet cấu hình nhanh cho **OpenAI SDK / Cursor / OpenCode** và **Claude Code (`ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`)**.
   - Bảng danh sách keys (prefix, status badge, last used, nút Revoke có xác nhận).
3. **Providers, Upstream Keys & Model Aliases (3 tab gọn trong 1 khu vực cấu hình):**
   - *Tab Providers:* Nút **"Add from Preset"** (chọn OpenCode Go/Zen, OpenRouter, Ollama, Anthropic, Gemini, OpenAI, External Host Bridge) hoặc **"Custom Provider"**. Hiển thị badge `YAML` / `DB` / `Override`, toggle bật/tắt, chỉnh `baseUrl` và headers.
   - *Tab Upstream Keys:* Thêm key mới (nhập 1 lần, mã hóa AES-256-GCM trong DB), hiển thị `keyHint`, trạng thái realtime từ `KeyPool` (`Healthy` / `Cooldown còn Xs` / `Errors: N`), nút **Test Key** (hiện status code + latency + số model), nút xoay key (Rotate), bật/tắt, xóa.
   - *Tab Model Aliases:* Tạo/sửa danh sách ordered fallback targets (nút lên/xuống đổi thứ tự ưu tiên giữa các provider/model), bật/tắt, xóa.
4. **Request Logs:**
   - Bảng phân trang `usage_logs` với bộ lọc: khoảng thời gian, Virtual Key, Provider, Model, trạng thái (`OK` / `Error`), nguồn (`API` / `Playground`).
   - Cột: Thời gian, Virtual Key, Requested → Resolved Model, Fallback, Tokens (In/Out/Cache), TTFT / Latency, Status, Cost.
5. **Chat Playground:**
   - Chọn Model / Alias (từ danh sách active), chọn chế độ giao thức kiểm thử (`OpenAI` hoặc `Anthropic`), cấu hình nhanh `system prompt`, `temperature`, `max_tokens`.
   - Gửi tin nhắn đa lượt với **streaming realtime**, nút **Stop** (kích hoạt `AbortController` để kiểm chứng hủy stream thực tế!).
   - Thanh metadata dưới mỗi phản hồi: `Provider`, `Resolved Model`, `Fallback count`, `TTFT`, `Total Latency`, `Tokens`, `Cost USD`.

### 5.3 Phục vụ Static từ Hono & Multi-stage Docker
- **Hono (`src/app.ts`):**
  - Khi thư mục `web/dist` tồn tại: serve file tĩnh tại `/ui/*` bằng `@hono/node-server/serve-static`; mọi đường dẫn `/ui/*` không khớp file tĩnh đều fallback về `web/dist/index.html` (hỗ trợ client routing).
  - `GET /` trả `302` redirect sang `/ui/`.
  - Tuyệt đối không ảnh hưởng tới `/v1/*`, `/admin/*`, `/healthz`.
- **Multi-stage `Dockerfile` (Node 22 LTS):**
  - Stage 1 (`web-builder`): cài deps `web/` và chạy `pnpm --filter web build` → ra `web/dist`.
  - Stage 2 (`server-builder`): build backend TypeScript → ra `dist/`.
  - Stage 3 (`runner`, `node:22-slim`): cài production deps backend (`better-sqlite3`), copy `dist/`, `drizzle/`, và `web/dist/` vào 1 container duy nhất chạy port `8787`.

---

## 6. Acceptance Criteria & Lộ trình 3 PR cho v1.1

### 6.1 Tiêu chí hoàn thành v1.1 (Acceptance Criteria)
1. **Zero-YAML & Hot-Reload:** Khởi động sạch khi xóa `config/gateway.yaml`, tạo Provider + DB Key (AES-256-GCM) + Model Alias qua Admin API/UI và gọi `/v1/chat/completions` thành công **không cần restart**. Thêm/sửa Key B **không** làm mất cooldown 429 đang đếm của Key A; xoay secret mới cho Key A thì tự động xóa cooldown của Key A.
2. **Anthropic `/v1/messages` & Claude Code:**
   - Xác thực được bằng `x-api-key: vkey_...`.
   - Target là Anthropic: chạy Fast-Path Pass-Through, giữ nguyên `anthropic-beta`, `cache_control`, `thinking` + `signature`, bóc đủ `cache_read_input_tokens`/`cache_creation_input_tokens` vào `usage_logs`.
   - Target (hoặc fallback từ Anthropic `429`) là Gemini hoặc OpenAI: dịch trả về chuỗi SSE Anthropic hợp lệ (`message_start` → `content_block_start/delta/stop` đúng thứ tự → `message_delta` → `message_stop`) cho cả text lẫn tool calling đa lượt.
   - `POST /v1/messages/count_tokens` hoạt động cho cả Anthropic (forward) và non-Anthropic (heuristic).
3. **Bảo mật Admin Auth & Redaction:**
   - Web UI login bằng `ADMIN_MASTER_KEY` cấp cookie `HttpOnly; SameSite=Strict` ký HMAC; từ chối request mutate qua cookie nếu thiếu header `X-Requested-With: fetch`; rate-limit brute-force login.
   - `GET /admin/credentials` không bao giờ giải mã hay trả plaintext key; CLI/script dùng `Bearer` vẫn chạy bình thường.
   - Log server không lộ `ADMIN_MASTER_KEY`, cookie session, upstream API key, hay prompt của Playground.
4. **Web UI & Docker:**
   - 5 màn hình hoạt động mượt trên `/ui` (Overview Charts, Virtual Keys, Providers/Keys/Aliases + Presets + Test Key, Request Logs phân trang, Chat Playground streaming + Stop abort).
   - `docker compose up --build` dựng 1 container duy nhất, `/ui/`, `/healthz`, `/v1/chat/completions`, `/v1/messages` đều xanh; toàn bộ `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` (backend + web) đạt 100%.

### 6.2 Lộ trình chia 3 PR gọn gàng
- **PR 5 — Dynamic DB Config (Providers, Aliases, AES-256-GCM Keys), Atomic Hot-Reload & Admin Auth:**
  - Drizzle migration (`providers`, `model_aliases`, `provider_credentials.key_hint`, `usage_logs.source`, reserved `__admin_playground__` row).
  - Optional/zero-YAML boot + DB-over-YAML merge engine + `GatewayRuntime` atomic hot-reload bảo toàn cooldown.
  - `/admin/auth/login|logout|me` (HttpOnly HMAC cookie, login rate-limit, CSRF header check, dual Bearer+Cookie).
  - `/admin/presets`, CRUD `/admin/providers`, `/admin/credentials` (+ 0-token `/:id/test`), `/admin/aliases`, `/admin/logs`, `/admin/playground/chat`.
  - Unit + integration tests đầy đủ (merge/precedence, cooldown preservation, secret rotation, zero-YAML boot, cookie/CSRF/rate-limit, encryption).
- **PR 6 — Inbound Anthropic Messages API (`/v1/messages` & `/v1/messages/count_tokens`):**
  - Cập nhật Virtual Key auth chấp nhận `x-api-key` + `Bearer`; Anthropic error envelope.
  - Fast-Path Pass-Through cho Claude upstream (header whitelist, non-blocking SSE usage tap, first-byte fallback, `AbortSignal`).
  - `src/adapters/inbound/anthropic-messages.ts` (Anthropic ↔ Canonical IR + Anthropic SSE block state machine cho cross-provider).
  - `POST /v1/messages/count_tokens` (forward + heuristic).
  - Bộ golden fixture contract tests (Claude pass-through có `thinking` + `cache_control`, Anthropic → Gemini/OpenAI streaming + multi-turn tools, Anthropic `429` fallback sang Gemini trả Anthropic SSE hợp lệ, abort giữa chừng).
- **PR 7 — Web UI Dashboard + Chat Playground (`web/`) & Multi-stage Docker:**
  - *(Trước khi bắt đầu PR 7: cài 2 skill đã duyệt `frontend-design` và `vercel-react-best-practices`.)*
  - Dựng `web/` SPA (React 19 + Vite + Tailwind CSS + Lucide + Recharts) với đủ 5 màn hình + kết nối toàn bộ Admin API & streaming Chat Playground.
  - Tích hợp static serving `/ui/*` + SPA fallback + redirect `/` vào Hono `src/app.ts`.
  - Cập nhật multi-stage `Dockerfile`, root scripts (`build:all`, `dev:web`), `README.md` (hướng dẫn kết nối **Claude Code**, thiết lập **OpenCode Go/Zen** preset, và cách cắm external bridge qua `host.docker.internal`).
  - Chạy toàn bộ build/test backend + frontend + `docker compose build` smoke test.
