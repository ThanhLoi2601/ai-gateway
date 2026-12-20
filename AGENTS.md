# AGENTS.md — Unified AI Provider (AI Gateway)

Tài liệu quy ước dùng chung cho **Builder**, **Reviewer** và mọi worker làm việc trên repository này. Đọc kỹ `docs/spec.md` trước khi code.

## 1. Tech Stack & Runtime
- **Runtime:** Node.js **22 LTS** (không dùng API đặc thù của Bun; Docker chạy `node:22-slim`).
- **Ngôn ngữ:** TypeScript 5.x (`"strict": true`, ESM).
- **Package Manager:** `pnpm` (v9+).
- **Framework & Thư viện cốt lõi:** Hono (`@hono/node-server`), Zod, Drizzle ORM + `better-sqlite3` (SQLite WAL), Vitest, Biome.

## 2. Lệnh phát triển chuẩn
```bash
pnpm install              # Cài dependencies
pnpm dev                  # Chạy local dev server (watch mode)
pnpm build                # Build TypeScript sang dist/
pnpm typecheck            # tsc --noEmit
pnpm lint                 # biome check .
pnpm lint:fix             # biome check --write .
pnpm test                 # Chạy toàn bộ Vitest (unit + adapter contracts + integration)
pnpm test:watch           # Chạy Vitest watch mode
pnpm db:generate          # Sinh migration SQL mới từ src/db/schema.ts
pnpm db:migrate           # Chạy migration lên DATABASE_PATH
pnpm cli -- --help        # Chạy admin CLI (key create/list/revoke, usage)
docker compose up --build # Build và chạy gateway trong Docker
```

## 3. Ranh giới kiến trúc
- **Hub-and-Spoke qua Canonical IR:** Mọi Inbound Adapter (`src/adapters/inbound/*`) và Upstream Adapter (`src/adapters/upstream/*`) chỉ trao đổi qua kiểu dữ liệu trong `src/core/canonical.ts`. Không để Inbound Adapter gọi trực tiếp Upstream Adapter hoặc đọc trực tiếp JSON thô của provider khác.
- **Bảo toàn đường nâng cấp v1.1 (`/v1/messages`):** Không cắt bỏ các trường `thinking`/`signature`, `cacheControl`, `cacheReadTokens`, `cacheWriteTokens` khỏi Canonical IR dù OpenAI Chat ở v1 chưa dùng hết.
- **Không dùng `any`** trong `src/core/`, `src/adapters/`, `src/security/`; dùng `unknown` + Zod hoặc type guard tường minh.

## 4. Quy tắc kỹ thuật bắt buộc (Invariants)
1. **`AbortSignal` end-to-end:** Mọi cuộc gọi `fetch` tới upstream và vòng lặp retry/fallback **bắt buộc** nhận và kiểm tra `AbortSignal` gắn với request của client (`c.req.raw.signal`). Khi client ngắt kết nối, hủy upstream stream ngay lập tức và dừng fallback.
2. **Ranh giới First-Byte cho Fallback:**
   - Chỉ retry / xoay vòng key / fallback sang provider kế tiếp **trước khi byte response hoặc SSE chunk đầu tiên** được gửi cho client, và chỉ cho lỗi retryable (`429`, `5xx`, timeout mạng, hoặc `401/403` khi còn key/target dự phòng).
   - **Tuyệt đối không** fallback khi lỗi là `400`/`413`/`422` từ client.
   - **Tuyệt đối không** fallback im lặng sau khi đã gửi SSE chunk đầu; phải phát SSE error event sạch và đóng stream.
3. **SQLite WAL & Ghi Usage bất đồng bộ:**
   - Luôn bật `PRAGMA journal_mode = WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`.
   - Không ghi `usage_logs` đồng bộ trong luồng trả response; luôn đẩy qua `usageQueue` (batch transaction) và xả sạch (`flushNow()`) khi nhận `SIGTERM`/`SIGINT`. Lỗi ghi usage không bao giờ được làm lỗi response của client.
4. **Bảo mật & Redaction:**
   - Virtual Key chỉ lưu **SHA-256 hash**; plaintext key chỉ hiển thị 1 lần lúc tạo.
   - Admin auth dùng `crypto.timingSafeEqual` trên buffer cùng độ dài (hash trước hoặc so sánh chuẩn an toàn độ dài).
   - Mọi secret lưu trong DB (bảng `provider_credentials`) bắt buộc mã hóa **AES-256-GCM** qua `src/security/crypto.ts`.
   - Không gửi API key qua URL query string (Gemini dùng header `x-goog-api-key`).
   - **Tuyệt đối không log** `Authorization`, `x-api-key`, `x-goog-api-key`, giá trị Virtual Key, hoặc nội dung prompt/completion trong log mặc định.
5. **Streaming & Buffer an toàn:**
   - Không buffer toàn bộ upstream response stream vào RAM; chuyển đổi theo kiểu streaming (`AsyncIterable` / `TransformStream`).
   - SSE parser phải chịu được TCP chunk bị cắt giữa dòng hoặc giữa chuỗi JSON/UTF-8.
6. **Contract / Golden Fixture Tests bắt buộc:**
   - Mọi Upstream Adapter mới hoặc chỉnh sửa đều phải có golden fixture tests trong `tests/fixtures/<provider>/` và `tests/adapters/` bao phủ đủ 5 tình huống: (1) non-stream text, (2) SSE streaming text + usage, (3) tool calling đa lượt (`tool_use` + `tool_result`), (4) error mapping (`400`, `401`, `429`, `500`), (5) abort giữa chừng stream.
   - Gemini adapter bắt buộc có unit test cho `sanitizeGeminiSchema` và map `tool_call_id ↔ functionResponse.name`.

## 5. Quy ước bàn giao PR (Builder → Reviewer)
Trước khi đánh dấu hoàn thành hoặc mở PR, Builder phải:
1. Chạy đầy đủ và đạt xanh 100% các lệnh:
   - `pnpm typecheck`
   - `pnpm lint`
   - `pnpm test`
   - `pnpm build`
   (Với PR có chạm Dockerfile/runtime, chạy thêm `docker compose build` và smoke test `/healthz`.)
2. Kèm trong mô tả PR/báo cáo: tóm tắt thay đổi theo Milestone trong `docs/spec.md`, danh sách file chính, và **bằng chứng output thực tế** của các lệnh kiểm thử vừa chạy.
3. Không commit `.env`, file `.sqlite`/`.sqlite-wal`/`.sqlite-shm`, hay bất kỳ API key thật nào vào Git.
