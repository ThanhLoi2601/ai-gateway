# Unified AI Provider (AI Gateway) — Technical Specification (v1.5: Budget Cap/RPM, 1-Click Client Config, Log Detail/Retention & Dynamic Pricing)

Tài liệu này đặc tả **v1.5** trên nền tảng `main @ 978e442` (v1.4.0+), giữ nguyên mọi kỷ luật kiến trúc cốt lõi của `ai-gateway`: **0 subprocess** trong core `src/`, **0 `any`** trong `src/core|adapters|security`, **SQLite WAL + Async Usage Queue**, **zero prompt/response/tool-args/secret logging**, và **Atomic Hot-Reload** bảo toàn cooldown.

---

## 1. Mục tiêu v1.5 & Ngoài phạm vi (Non-goals)

### 1.1 Mục tiêu v1.5
1. **Virtual Key Budget Cap & Rate Limit (`maxUsdPerDay`, `maxUsdPerMonth`, `rpmLimit`):** Kiểm soát chi phí theo ngày UTC / tháng UTC và tốc độ gọi theo phút ngay trước khi gọi upstream, trả đúng mã lỗi & `Retry-After` theo chuẩn OpenAI hoặc Anthropic.
2. **1-Click Copy Client Config Generator:** Tạo sẵn snippet cấu hình cho 5 nhóm client phổ biến (**OpenCode / Orca**, **OpenAI Codex CLI**, **Claude Code**, **Cursor / VS Code Copilot**, **cURL / SDK**) tự điền origin, key và danh sách Model Aliases đang active (tách rõ Responses API vs Chat Completions cho OpenCode).
3. **Request Log Detail Drawer & Automatic Log Retention:** Lưu metadata hành trình fallback an toàn (`trace_json`), xem chi tiết từng request qua Drawer và tự động dọn log cũ theo batch không làm khóa SQLite WAL.
4. **Dynamic Model Pricing Management:** Quản lý đơn giá model động trong SQLite (`model_pricing`) ghi đè bảng giá built-in qua Atomic Hot-Reload và giao diện Web UI.

### 1.2 Ngoài phạm vi (Non-goals)
- Không lưu nội dung prompt, completion, tool arguments hay raw upstream response body vào `trace_json` hay bất kỳ bảng log nào.
- Không tính lại hồi tố `cost_usd` của các bản ghi `usage_logs` lịch sử khi cập nhật đơn giá mới (đơn giá mới chỉ áp dụng cho request từ thời điểm cập nhật trở đi).
- Không dùng Redis cho RPM limiter (single-container in-memory O(1) là đủ cho mô hình single-tenant cá nhân).

---

## 2. Virtual Key Budget Cap & Rate Limit

### 2.1 Schema SQLite (Drizzle Migration Idempotent)
Mở rộng bảng `virtual_keys` (kiểm tra cột hiện có trong `src/db/schema.ts` khi sinh migration để đảm bảo **idempotent**, không mất dữ liệu cũ; nếu đã có cột legacy `rate_limit_rpm`/`monthly_budget_usd` từ v1 thì giữ tương thích hoặc migrate giá trị sang cột chuẩn mới rồi đồng nhất 1 nguồn sự thật):
- `rpm_limit`: `INTEGER` *(nullable, `NULL` = không giới hạn, `>= 1`)*
- `max_usd_per_day`: `REAL` *(nullable, `NULL` = không giới hạn, `> 0`)*
- `max_usd_per_month`: `REAL` *(nullable, `NULL` = không giới hạn, `> 0`)*

### 2.2 Admin API CRUD mở rộng
- **`POST /admin/virtual-keys`**: bổ sung nhận `{ rpmLimit?, maxUsdPerDay?, maxUsdPerMonth? }` (validate bằng Zod: `null` hoặc số dương hữu hạn).
- **`PATCH /admin/virtual-keys/:id`** *(endpoint mới)*: cho phép sửa `name`, `allowedModels`, `rpmLimit`, `maxUsdPerDay`, `maxUsdPerMonth`, `isActive` (truyền `null` để gỡ giới hạn). Xóa/cập nhật cache giới hạn của key ngay lập tức.
- **`GET /admin/virtual-keys`**: bổ sung trường tổng hợp chi tiêu hiện tại cho từng key để Web UI dựng thanh tiến độ trong 1 lần gọi:
  ```ts
  {
    id, name, keyPrefix, allowedModels, isActive, lastUsedAt, createdAt,
    rpmLimit: number | null,
    maxUsdPerDay: number | null,
    maxUsdPerMonth: number | null,
    usage: {
      spentTodayUsd: number,      // Từ 00:00:00 UTC hôm nay
      spentMonthUsd: number,      // Từ ngày 1 00:00:00 UTC tháng này
      currentRpm: number          // Số request trong cửa sổ 60s hiện tại
    }
  }
  ```

### 2.3 Thuật toán Kiểm tra Trước Upstream (Áp dụng đồng nhất mọi endpoint `/v1/*`)
Thứ tự kiểm tra trên `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/messages` (và `count_tokens` chỉ check Auth + RPM):
1. Xác thực Virtual Key (`is_active = 1`) & `allowed_models_json`.
2. **In-Memory Sliding-Window Counter RPM Limiter (`src/core/rate-limiter.ts`):**
   - Cấu trúc mỗi key: `{ prevWindowStartMs, prevCount, currWindowStartMs, currCount }` (cửa sổ 60.000 ms, **O(1)** thời gian & bộ nhớ, không lưu mảng timestamp).
   - Ước lượng trượt: `weight = (60_000 - elapsedInCurrWindow) / 60_000`; `effectiveCount = prevCount * weight + currCount`.
   - Nếu `effectiveCount >= rpmLimit`: từ chối **trước khi chạm `Router`/`KeyPool`**, tính `retryAfterSec = Math.max(1, Math.ceil((60_000 - elapsedInCurrWindow) / 1000))` (hoặc thời gian đến khi `effectiveCount` rơi xuống dưới `rpmLimit`).
   - Dọn rác tự động: mỗi 5 phút (timer `.unref()`) xóa các entry không có request > 2 phút.
   - Trả **HTTP `429`** + headers `Retry-After`, `X-RateLimit-Limit-Requests`, `X-RateLimit-Remaining-Requests: 0`:
     - Endpoint OpenAI (`/v1/chat/completions`, `/v1/responses`): `{ error: { message, type: "rate_limit_error", param: null, code: "rate_limit_exceeded" } }`
     - Endpoint Anthropic (`/v1/messages*`): `{ type: "error", error: { type: "rate_limit_error", message } }`
3. **UTC Day & Month Budget Guard (`src/core/budget-guard.ts`):**
   - Tính mốc `utcDayKey` (`YYYY-MM-DD`) và `utcMonthKey` (`YYYY-MM`) theo UTC.
   - **Cache nhẹ + Đồng bộ SQLite:**
     - Lần đầu gặp `(virtualKeyId, utcDayKey/utcMonthKey)` hoặc khi qua mốc 00:00 UTC mới → đọc 1 truy vấn nhẹ `SELECT COALESCE(SUM(cost_usd), 0)` trên index `(virtual_key_id, created_at)` đã có.
     - Mỗi khi `UsageQueue.enqueue(record)` nhận bản ghi có `costUsd > 0`, lập tức cộng dồn vào bộ đếm RAM `budgetGuard.recordSpend(virtualKeyId, costUsd, createdAt)` → chặn gần như tức thời (không bị trễ theo nhịp batch flush 500ms).
     - Re-sync khi `POST /admin/logs/prune` xóa dữ liệu nằm trong tháng UTC hiện tại.
   - Nếu `maxUsdPerDay !== null && spentTodayUsd >= maxUsdPerDay` hoặc `maxUsdPerMonth !== null && spentMonthUsd >= maxUsdPerMonth`:
     - Trả **HTTP `429`** *(ưu tiên `429` thay vì `402` để OpenAI/Anthropic SDK và OpenCode xử lý đồng nhất)* kèm header `X-Gateway-Budget-Exceeded: daily | monthly` và `Retry-After` (số giây tới 00:00 UTC ngày hôm sau / ngày 1 tháng sau):
       - Endpoint OpenAI: `{ error: { message: "Virtual key daily/monthly USD budget exceeded ($X.XXXX / $Y.YY UTC).", type: "insufficient_quota", param: null, code: "budget_exceeded" } }`
       - Endpoint Anthropic: `{ type: "error", error: { type: "rate_limit_error", message: "Virtual key daily/monthly USD budget exceeded ($X.XXXX / $Y.YY UTC)." } }`
   - Các request bị chặn bởi RPM hoặc Budget **không** kích hoạt fallback upstream, **không** cộng lỗi vào `KeyPool`, và ghi 1 bản ghi `usage_logs` nhẹ (`status_code = 429`, `error_code = 'rate_limit_exceeded' | 'budget_exceeded'`, `cost_usd = 0`) để hiển thị rõ trong Request Logs.

### 2.4 Web UI trên trang `VirtualKeysPage`
- Mỗi dòng Virtual Key hiển thị gọn:
  - Thanh tiến độ **Today (UTC)** và **Month (UTC)** (màu xanh `<75%`, vàng `75–94%`, đỏ `>=95%`; ẩn thanh nếu không đặt cap và hiện rõ nhãn `Unlimited`).
  - Badge **RPM** (vd. `60/min` hoặc `Unlimited`).
- Modal **Create / Edit Virtual Key** phải có **tùy chọn `Unlimited` (Không giới hạn) rõ ràng cho từng hạn mức** (`RPM limit`, `Daily budget USD`, `Monthly budget USD`):
  - Mặc định khi tạo mới: bật sẵn **`Unlimited`** (gửi `null`).
  - Người dùng bấm chuyển giữa **`Unlimited`** ↔ **`Custom limit`** (hoặc để trống ô số) để đặt hoặc gỡ giới hạn bất cứ lúc nào (`PATCH /admin/virtual-keys/:id` nhận `null` để đưa về `Unlimited` ngay lập tức).

---

## 3. 1-Click Copy Client Config Generator (Trang Virtual Keys)

### 3.1 Điểm kích hoạt & Dữ liệu tự động điền
- **2 điểm mở Modal `ClientConfigModal`:**
  1. Ngay trong modal **tạo Virtual Key thành công** → điền sẵn plaintext `vkey_...` thật (kèm cảnh báo chỉ hiển thị 1 lần).
  2. Nút **Connect** trên từng dòng Virtual Key đang active → điền sẵn placeholder `vkey_YOUR_KEY` (người dùng có thể dán key của mình vào ô input tạm trên modal để cập nhật toàn bộ snippet tức thì mà không lưu vào `localStorage`).
- **Tự động điền thông số:**
  - `origin`: mặc định `window.location.origin`, có nút chuyển nhanh sang `http://127.0.0.1:8787` hoặc `http://host.docker.internal:8787` (trường hợp client chạy trong Docker/WSL).
  - `aliases`: nạp từ `GET /admin/aliases` (chỉ lấy alias `isActive === true` và giao với `allowedModels` của key đó nếu key có giới hạn model).

### 3.2 5 Tab Client & Tách thông minh Responses API vs Chat Completions
1. **Tab 1 — OpenCode / Orca (`opencode.json`):**
   - Tự động phân nhóm các alias đang active dựa trên target provider đầu tiên của alias:
     - **Nhóm Chat Completions** (`host-cli-bridge`, `anthropic`, `gemini`, `openai_compat`, `ollama`, OpenCode Zen…): cấu hình dưới provider `ai-gateway-chat` dùng `"npm": "@ai-sdk/openai-compatible"`, `"options": { "baseURL": "${origin}/v1", "apiKey": "${key}" }` (gọi `/v1/chat/completions`, tránh lỗi khi OpenCode bắn `/v1/responses` vào model không hỗ trợ).
     - **Nhóm OpenAI Responses API** (các alias trỏ trực tiếp tới provider `type === 'openai'` hỗ trợ `/v1/responses`): cung cấp khối/toggle riêng `ai-gateway-responses` dùng `"npm": "@ai-sdk/openai"`, `"options": { "baseURL": "${origin}/v1", "apiKey": "${key}" }` (hoặc tùy chọn gộp tất cả về Chat Completions bằng 1 công tắc nhỏ trên modal).
2. **Tab 2 — OpenAI Codex CLI:**
   - Sinh sẵn khối `~/.codex/config.toml` (`model_provider = "ai_gateway"`, `base_url = "${origin}/v1"`, `env_key = "AI_GATEWAY_API_KEY"`, chọn alias mặc định) + lệnh set biến môi trường (tabs nhỏ **PowerShell** / **Bash**).
3. **Tab 3 — Claude Code:**
   - Sinh sẵn lệnh **PowerShell** & **Bash** đặt `ANTHROPIC_BASE_URL="${origin}"`, `ANTHROPIC_API_KEY="${key}"`, `ANTHROPIC_MODEL="<alias>"`, kèm snippet `~/.claude/settings.json` mục `"env"`.
4. **Tab 4 — Cursor / VS Code Copilot:**
   - Các trường cấu hình rời kèm nút Copy từng dòng (`Override OpenAI Base URL: ${origin}/v1`, `API Key: ${key}`, danh sách Model ID chips từ active aliases để add 1 chạm).
5. **Tab 5 — cURL / SDK:**
   - 2 lệnh `curl` chạy thử ngay (`POST /v1/chat/completions` & `POST /v1/messages`) + snippet TypeScript tối giản dùng `openai` và `@anthropic-ai/sdk`.
- Mọi tab đều có nút **Copy** nổi bật ở góc phải với phản hồi `"Copied!"`.

---

## 4. Request Log Detail Drawer & Automatic Log Retention

### 4.1 Mở rộng `usage_logs` với cột `trace_json` an toàn tuyệt đối
- Migration idempotent: thêm cột `trace_json TEXT` (nullable) vào `usage_logs`.
- Kiểu dữ liệu chặt (`src/core/trace.ts`, **0 `any`**):
  ```ts
  export interface RequestTraceAttempt {
    attemptIndex: number;
    provider: string;
    model: string;
    credentialLabel: string | null;   // Chỉ label, TUYỆT ĐỐI không lưu secret/keyHint
    statusCode: number | null;
    latencyMs: number;
    ttftMs: number | null;
    errorCode: string | null;         // Chỉ mã lỗi chuẩn hóa, không lưu raw body
    outcome: 'success' | 'rotated_key' | 'fallback_next' | 'failed' | 'aborted';
  }

  export interface RequestTrace {
    endpoint:
      | '/v1/chat/completions'
      | '/v1/responses'
      | '/v1/messages'
      | '/v1/messages/count_tokens'
      | '/admin/playground/chat';
    protocolMode?: 'native_passthrough' | 'canonical_translation';
    requestedAlias?: string;
    attempts: RequestTraceAttempt[];
    toolNames?: string[];             // CHỈ tên hàm, TUYỆT ĐỐI không lưu arguments hay tool output
    clientAborted?: boolean;
    rejectionReason?: 'rate_limit_exceeded' | 'budget_exceeded_daily' | 'budget_exceeded_monthly';
  }
  ```
- **Hàm đóng gói allowlist (`serializeSafeTrace`):**
  - Chỉ giữ tối đa `20` attempts, tối đa `50` `toolNames` (mỗi tên tối đa 64 ký tự, lọc ký tự điều khiển), tổng chuỗi JSON tối đa **`8 KB`** (nếu vượt tự cắt bớt `attempts` giữ bản ghi đầu/cuối).
  - **Bất biến bảo mật:** Không bao giờ chứa prompt, completion, tool arguments, tool results, header `Authorization`, hay upstream error message tự do.

### 4.2 API & Web UI Detail Drawer
- **`GET /admin/logs/:id`**: trả chi tiết 1 dòng `usage_logs` kèm `virtualKeyName` và `trace` đã parse (hoặc `null` cho log cũ từ v1–v1.4). Trả `404` nếu không tồn tại.
- **Web UI (`LogsPage`):** Bấm vào bất kỳ dòng log nào mở **Detail Drawer** bên phải hiển thị:
  1. Thông tin tổng quan (Request ID + Copy, Timestamp UTC/Local, Endpoint, Protocol Mode, Virtual Key, Requested → Resolved Model, Status, Stream).
  2. Phân rã Token & Chi phí (Input, Output, Cache Read, Cache Write, Cost USD, TTFT vs Total Latency).
  3. **Fallback & Attempt Timeline** trực quan theo từng bước (`Attempt #1 → #2 → ...` với provider, model, credential label, status code, latency, error code, outcome badge).
  4. Danh sách `toolNames` (nếu có).

### 4.3 Automatic Log Retention & Batch Prune (`src/db/retention.ts`)
- **Bảng cài đặt gọn `gateway_settings`** (migration idempotent: `key TEXT PRIMARY KEY`, `value_json TEXT NOT NULL`, `updated_at INTEGER NOT NULL`) để lưu `logs.retentionDays` động qua Admin API/UI.
- **Thứ tự ưu tiên cấu hình `retentionDays`:** DB `gateway_settings` > env `LOG_RETENTION_DAYS` > `gateway.yaml` `logs.retentionDays` > mặc định **`30` ngày** (cho phép `0` = tắt tự động xóa, tối đa `3650`).
- **Thuật toán xóa theo batch tránh khóa SQLite WAL:**
  - `cutoffMs = now - retentionDays * 86_400_000`.
  - Lặp xóa từng lô **`1000` bản ghi**:
    ```sql
    DELETE FROM usage_logs
    WHERE id IN (
      SELECT id FROM usage_logs WHERE created_at < ? ORDER BY created_at ASC LIMIT 1000
    );
    ```
  - Nghỉ ngắn (`20ms` / `setImmediate`) giữa các batch để không tranh chấp lock với `UsageQueue` đang ghi live; sau khi xóa xong chạy `PRAGMA wal_checkpoint(PASSIVE)` (non-blocking).
  - Chặn chạy song song bằng cờ `isPruning` (trả `409 prune_in_progress` nếu đang có lượt dọn khác).
- **Lịch chạy nền:** Chạy 1 lần sau khi server khởi động **60 giây**, sau đó định kỳ mỗi **24 giờ** (mọi timer dùng `.unref()` và dọn sạch khi graceful shutdown).
- **Admin API:**
  - `GET /admin/logs/retention` → `{ retentionDays, source, lastPrunedAt, lastDeletedCount }`.
  - `PATCH /admin/logs/retention` → `{ retentionDays: number }` (lưu vào `gateway_settings`).
  - `POST /admin/logs/prune` → `{ retentionDays?: number, dryRun?: boolean }` → trả `{ deletedCount, cutoffIso, durationMs, dryRun }`.
- **Web UI:** Thanh điều khiển Retention gọn ở đầu trang `LogsPage` (xem/sửa số ngày lưu giữ + nút **Prune old logs** kèm hộp thoại xác nhận).

---

## 5. Dynamic Model Pricing Management (DB + Atomic Hot-Reload + Web UI)

### 5.1 Schema SQLite (`model_pricing`)
Migration idempotent (`CREATE TABLE IF NOT EXISTS` / kiểm tra căn chỉnh cột nếu bảng từ v1 đã tồn tại với tên cột cũ):
- `id`: `TEXT PRIMARY KEY` (nanoid)
- `provider_pattern`: `TEXT NOT NULL` (tên/type provider cụ thể như `'anthropic'`, `'openai'`, `'gemini'`, `'opencode-zen'`, hoặc `'*'` áp dụng mọi provider)
- `model_pattern`: `TEXT NOT NULL` (khớp chính xác hoặc wildcard hậu tố `'*'`, vd. `'claude-sonnet-4-5'`, `'gpt-4.1*'`)
- `input_per_1m`: `REAL NOT NULL` (`>= 0`)
- `output_per_1m`: `REAL NOT NULL` (`>= 0`)
- `cache_read_per_1m`: `REAL NOT NULL DEFAULT 0` (`>= 0`)
- `cache_write_per_1m`: `REAL NOT NULL DEFAULT 0` (`>= 0`)
- `is_active`: `INTEGER NOT NULL DEFAULT 1`
- `updated_at`: `INTEGER NOT NULL`
- Unique index: `uq_pricing_pattern (provider_pattern, model_pattern)`.

### 5.2 Quy tắc khớp giá & Atomic Hot-Reload (`src/core/pricing.ts` + `src/core/runtime.ts`)
- **Độ ưu tiên khớp (từ cao xuống thấp):**
  1. Quy tắc **DB custom** (`is_active = 1`) luôn thắng bảng giá **built-in** trong `src/core/pricing.ts`.
  2. Trong cùng 1 tầng (DB hoặc built-in):
     - Khớp chính xác `(provider, model)` > Khớp chính xác `('*', model)` > Prefix/wildcard dài nhất `(provider, prefix*)` > Prefix/wildcard dài nhất `('*', prefix*)`.
  3. Không khớp quy tắc nào → đơn giá `0` (không lỗi).
- **Atomic Hot-Reload:** Gắn `pricingCatalog: PricingCatalog` vào `RuntimeSnapshot` trong `src/core/runtime.ts`. Khi CRUD trên `/admin/pricing` thay đổi, gọi `runtime.reloadFromDb()` để hoán đổi snapshot nguyên tử trong khi **bảo toàn 100% cooldown/circuit-breaker** của `KeyPool`.

### 5.3 Admin API (`/admin/pricing`) & Web UI
- **`GET /admin/pricing`**: trả `{ custom: [...], builtin: [...], effective: [...] }` kèm cờ `source: 'db' | 'builtin' | 'override'` để UI đánh dấu rõ dòng nào đang ghi đè giá mặc định.
- **`POST /admin/pricing`**: tạo quy tắc giá mới (Zod validate pattern hợp lệ, đơn giá `>= 0` hữu hạn, trùng `(providerPattern, modelPattern)` trả `409`) → hot-reload.
- **`PATCH /admin/pricing/:id`**: cập nhật các mức giá hoặc bật/tắt `isActive` → hot-reload.
- **`DELETE /admin/pricing/:id`**: xóa quy tắc custom (tự động khôi phục giá built-in nếu có) → hot-reload.
- **Web UI:** Bổ sung tab thứ 4 **`Pricing`** trong trang **Providers & Routing** (`Providers | Upstream Keys | Model Aliases | Pricing`):
  - Tìm kiếm theo provider/model, bộ lọc `All Effective` / `Custom Only`.
  - Bảng hiển thị `Provider Pattern`, `Model Pattern`, `Source` badge (`Built-in` / `Custom` / `Override`), `Input`, `Output`, `Cache Read`, `Cache Write` (`$ / 1M`).
  - Nút **Override** ngay trên dòng built-in (mở modal điền sẵn pattern & giá hiện tại), cùng nút **Add Rule / Edit / Delete** cho quy tắc custom.

---

## 6. Kế hoạch chia 2 PR & Ma trận Kiểm thử bắt buộc

### 6.1 Lộ trình 2 PR gọn gàng cho Builder
- **PR 13 — Backend Migrations, RPM/Budget Guards, Trace/Retention & Dynamic Pricing:**
  1. Drizzle migrations idempotent: `virtual_keys` (`rpm_limit`, `max_usd_per_day`, `max_usd_per_month`), `usage_logs` (`trace_json`), `model_pricing`, `gateway_settings`.
  2. Xây dựng core modules (0 `any`): `src/core/rate-limiter.ts`, `src/core/budget-guard.ts`, `src/core/trace.ts`, `src/db/retention.ts`, mở rộng `src/core/pricing.ts` & `src/core/runtime.ts` (Atomic Hot-Reload pricing).
  3. Gắn RPM + Budget Guard và thu thập `trace_json` vào cả 3 inbound routes (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) với đúng OpenAI/Anthropic error envelope.
  4. Bổ sung Admin API: `PATCH /admin/virtual-keys/:id`, spend summary trong `GET /admin/virtual-keys`, `GET /admin/logs/:id`, `GET/PATCH /admin/logs/retention`, `POST /admin/logs/prune`, CRUD `/admin/pricing`.
  5. Viết đầy đủ Unit + Integration tests (Vitest) và lưu `docs/spec-v1.5.md`.
- **PR 14 — Web UI v1.5 (Budget/RPM UI, 1-Click Connect Modal, Log Drawer/Retention, Pricing Tab) & E2E Verification:**
  1. Áp dụng 2 skill **`frontend-design`** + **`vercel-react-best-practices`**.
  2. Cập nhật `VirtualKeysPage`: thanh tiến độ chi tiêu UTC ngày/tháng, badge RPM, modal Create/Edit limits, và **`ClientConfigModal` 5 tab** (OpenCode/Orca tách Responses vs Chat Completions, Codex CLI, Claude Code, Cursor/VS Code Copilot, cURL/SDK) đọc live từ `GET /admin/aliases`.
  3. Cập nhật `LogsPage`: bấm dòng mở **Log Detail Drawer** (fallback timeline + safe tool names) + thanh Retention & nút **Prune old logs**.
  4. Cập nhật `ProvidersPage`: thêm tab **`Pricing`** quản lý bảng giá built-in & custom overrides.
  5. Cập nhật `README.md`, kiểm chứng trực quan bằng Orca browser trên toàn bộ luồng mới + chạy xanh 100% `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`.

### 6.2 Ma trận Kiểm thử bắt buộc

| Nhóm kiểm thử | Kịch bản phải đạt xanh 100% |
|---|---|
| **RPM & Budget Guards** | (1) Sliding-window RPM chặn đúng ở request `rpmLimit + 1` với `429` + `Retry-After` (test cả envelope OpenAI lẫn Anthropic) và mở lại sau khi cửa sổ trôi; (2) Daily UTC & Monthly UTC budget chặn khi chạm ngưỡng `cost_usd`, phản ứng tức thời sau `UsageQueue.enqueue` và reset đúng khi đổi ngày/tháng UTC (mock clock); (3) Request bị chặn không gọi upstream và không tạo cooldown `KeyPool`. |
| **Trace & Privacy Audit** | (1) Multi-attempt fallback (Key 1 `429` → Key 2 `503` → Provider 2 `200`) ghi đúng timeline `attempts[]` trong `trace_json` và đọc ra qua `GET /admin/logs/:id`; (2) Audit tự động khẳng định `trace_json` **không** chứa chuỗi sentinel prompt, completion, tool arguments, hay API key; (3) Log cũ `trace_json = NULL` trả về sạch không lỗi. |
| **Log Retention & Prune** | (1) Seed 2.500 bản ghi cũ (>30 ngày) + 50 bản ghi mới → `POST /admin/logs/prune` xóa đủ 2.500 bản ghi theo nhiều batch 1.000 không dính `SQLITE_BUSY`, giữ nguyên 50 bản ghi mới; (2) `dryRun: true` đếm đúng mà không xóa; (3) `retentionDays = 0` tắt tự động xóa; (4) Chặn prune đồng thời (`409`). |
| **Dynamic Pricing & Hot-Reload** | (1) Thứ tự ưu tiên khớp: DB exact > DB wildcard > Built-in exact > Built-in wildcard; (2) Thêm/sửa/xóa qua `/admin/pricing` cập nhật `cost_usd` của request kế tiếp ngay lập tức mà **không** reset cooldown 429 đang có trên `KeyPool`; (3) Xóa override khôi phục giá built-in. |
| **Web UI & E2E Smoke** | (1) Modal Create/Edit Virtual Key lưu đúng limits & hiển thị thanh tiến độ; (2) 1-Click Connect Modal sinh đúng config 5 tab (OpenCode tách Chat vs Responses đúng theo alias active); (3) Bấm dòng log mở Detail Drawer hiện timeline fallback; (4) Tab Pricing thêm/sửa/xóa override mượt; (5) Toàn bộ `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` (root + `web` + `packages/cli-bridge`) xanh 100%. |
