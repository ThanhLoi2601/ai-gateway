# AGENTS.md â€” Unified AI Provider (AI Gateway)

TÃ i liá»‡u quy Æ°á»›c dÃ¹ng chung cho **Builder**, **Reviewer** vÃ  má»i worker lÃ m viá»‡c trÃªn repository nÃ y. Äá»c ká»¹ `docs/spec.md` trÆ°á»›c khi code.

## 1. Tech Stack & Runtime
- **Runtime:** Node.js **22 LTS** (khÃ´ng dÃ¹ng API Ä‘áº·c thÃ¹ cá»§a Bun; Docker cháº¡y `node:22-slim`).
- **NgÃ´n ngá»¯:** TypeScript 5.x (`"strict": true`, ESM).
- **Package Manager:** `pnpm` (v9+).
- **Framework & ThÆ° viá»‡n cá»‘t lÃµi:** Hono (`@hono/node-server`), Zod, Drizzle ORM + `better-sqlite3` (SQLite WAL), Vitest, Biome.

## 2. Lá»‡nh phÃ¡t triá»ƒn chuáº©n
```bash
pnpm install              # CÃ i dependencies
pnpm dev                  # Cháº¡y local dev server (watch mode)
pnpm build                # Build TypeScript sang dist/
pnpm typecheck            # tsc --noEmit
pnpm lint                 # biome check .
pnpm lint:fix             # biome check --write .
pnpm test                 # Cháº¡y toÃ n bá»™ Vitest (unit + adapter contracts + integration)
pnpm test:watch           # Cháº¡y Vitest watch mode
pnpm db:generate          # Sinh migration SQL má»›i tá»« src/db/schema.ts
pnpm db:migrate           # Cháº¡y migration lÃªn DATABASE_PATH
pnpm cli -- --help        # Cháº¡y admin CLI (key create/list/revoke, usage)
docker compose up --build # Build vÃ  cháº¡y gateway trong Docker
```

## 3. Ranh giá»›i kiáº¿n trÃºc
- **Hub-and-Spoke qua Canonical IR:** Má»i Inbound Adapter (`src/adapters/inbound/*`) vÃ  Upstream Adapter (`src/adapters/upstream/*`) chá»‰ trao Ä‘á»•i qua kiá»ƒu dá»¯ liá»‡u trong `src/core/canonical.ts`. KhÃ´ng Ä‘á»ƒ Inbound Adapter gá»i trá»±c tiáº¿p Upstream Adapter hoáº·c Ä‘á»c trá»±c tiáº¿p JSON thÃ´ cá»§a provider khÃ¡c.
- **Báº£o toÃ n Ä‘Æ°á»ng nÃ¢ng cáº¥p v1.1 (`/v1/messages`):** KhÃ´ng cáº¯t bá» cÃ¡c trÆ°á»ng `thinking`/`signature`, `cacheControl`, `cacheReadTokens`, `cacheWriteTokens` khá»i Canonical IR dÃ¹ OpenAI Chat á»Ÿ v1 chÆ°a dÃ¹ng háº¿t.
- **KhÃ´ng dÃ¹ng `any`** trong `src/core/`, `src/adapters/`, `src/security/`; dÃ¹ng `unknown` + Zod hoáº·c type guard tÆ°á»ng minh.

## 4. Quy táº¯c ká»¹ thuáº­t báº¯t buá»™c (Invariants)
1. **`AbortSignal` end-to-end:** Má»i cuá»™c gá»i `fetch` tá»›i upstream vÃ  vÃ²ng láº·p retry/fallback **báº¯t buá»™c** nháº­n vÃ  kiá»ƒm tra `AbortSignal` gáº¯n vá»›i request cá»§a client (`c.req.raw.signal`). Khi client ngáº¯t káº¿t ná»‘i, há»§y upstream stream ngay láº­p tá»©c vÃ  dá»«ng fallback.
2. **Ranh giá»›i First-Byte cho Fallback:**
   - Chá»‰ retry / xoay vÃ²ng key / fallback sang provider káº¿ tiáº¿p **trÆ°á»›c khi byte response hoáº·c SSE chunk Ä‘áº§u tiÃªn** Ä‘Æ°á»£c gá»­i cho client, vÃ  chá»‰ cho lá»—i retryable (`429`, `5xx`, timeout máº¡ng, hoáº·c `401/403` khi cÃ²n key/target dá»± phÃ²ng).
   - **Tuyá»‡t Ä‘á»‘i khÃ´ng** fallback khi lá»—i lÃ  `400`/`413`/`422` tá»« client.
   - **Tuyá»‡t Ä‘á»‘i khÃ´ng** fallback im láº·ng sau khi Ä‘Ã£ gá»­i SSE chunk Ä‘áº§u; pháº£i phÃ¡t SSE error event sáº¡ch vÃ  Ä‘Ã³ng stream.
3. **SQLite WAL & Ghi Usage báº¥t Ä‘á»“ng bá»™:**
   - LuÃ´n báº­t `PRAGMA journal_mode = WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`, `foreign_keys = ON`.
   - KhÃ´ng ghi `usage_logs` Ä‘á»“ng bá»™ trong luá»“ng tráº£ response; luÃ´n Ä‘áº©y qua `usageQueue` (batch transaction) vÃ  xáº£ sáº¡ch (`flushNow()`) khi nháº­n `SIGTERM`/`SIGINT`. Lá»—i ghi usage khÃ´ng bao giá» Ä‘Æ°á»£c lÃ m lá»—i response cá»§a client.
4. **Báº£o máº­t & Redaction:**
   - Virtual Key chá»‰ lÆ°u **SHA-256 hash**; plaintext key chá»‰ hiá»ƒn thá»‹ 1 láº§n lÃºc táº¡o.
   - Admin auth dÃ¹ng `crypto.timingSafeEqual` trÃªn buffer cÃ¹ng Ä‘á»™ dÃ i (hash trÆ°á»›c hoáº·c so sÃ¡nh chuáº©n an toÃ n Ä‘á»™ dÃ i).
   - Má»i secret lÆ°u trong DB (báº£ng `provider_credentials`) báº¯t buá»™c mÃ£ hÃ³a **AES-256-GCM** qua `src/security/crypto.ts`.
   - KhÃ´ng gá»­i API key qua URL query string (Gemini dÃ¹ng header `x-goog-api-key`).
   - **Tuyá»‡t Ä‘á»‘i khÃ´ng log** `Authorization`, `x-api-key`, `x-goog-api-key`, giÃ¡ trá»‹ Virtual Key, hoáº·c ná»™i dung prompt/completion trong log máº·c Ä‘á»‹nh.
5. **Streaming & Buffer an toÃ n:**
   - KhÃ´ng buffer toÃ n bá»™ upstream response stream vÃ o RAM; chuyá»ƒn Ä‘á»•i theo kiá»ƒu streaming (`AsyncIterable` / `TransformStream`).
   - SSE parser pháº£i chá»‹u Ä‘Æ°á»£c TCP chunk bá»‹ cáº¯t giá»¯a dÃ²ng hoáº·c giá»¯a chuá»—i JSON/UTF-8.
6. **Contract / Golden Fixture Tests báº¯t buá»™c:**
   - Má»i Upstream Adapter má»›i hoáº·c chá»‰nh sá»­a Ä‘á»u pháº£i cÃ³ golden fixture tests trong `tests/fixtures/<provider>/` vÃ  `tests/adapters/` bao phá»§ Ä‘á»§ 5 tÃ¬nh huá»‘ng: (1) non-stream text, (2) SSE streaming text + usage, (3) tool calling Ä‘a lÆ°á»£t (`tool_use` + `tool_result`), (4) error mapping (`400`, `401`, `429`, `500`), (5) abort giá»¯a chá»«ng stream.
   - Gemini adapter báº¯t buá»™c cÃ³ unit test cho `sanitizeGeminiSchema` vÃ  map `tool_call_id â†” functionResponse.name`.

## 5. Quy Æ°á»›c bÃ n giao PR (Builder â†’ Reviewer)
TrÆ°á»›c khi Ä‘Ã¡nh dáº¥u hoÃ n thÃ nh hoáº·c má»Ÿ PR, Builder pháº£i:
1. Cháº¡y Ä‘áº§y Ä‘á»§ vÃ  Ä‘áº¡t xanh 100% cÃ¡c lá»‡nh:
   - `pnpm typecheck`
   - `pnpm lint`
   - `pnpm test`
   - `pnpm build`
   (Vá»›i PR cÃ³ cháº¡m Dockerfile/runtime, cháº¡y thÃªm `docker compose build` vÃ  smoke test `/healthz`.)
2. KÃ¨m trong mÃ´ táº£ PR/bÃ¡o cÃ¡o: tÃ³m táº¯t thay Ä‘á»•i theo Milestone trong `docs/spec.md`, danh sÃ¡ch file chÃ­nh, vÃ  **báº±ng chá»©ng output thá»±c táº¿** cá»§a cÃ¡c lá»‡nh kiá»ƒm thá»­ vá»«a cháº¡y.
3. KhÃ´ng commit `.env`, file `.sqlite`/`.sqlite-wal`/`.sqlite-shm`, hay báº¥t ká»³ API key tháº­t nÃ o vÃ o Git.

## 6. Quy Æ°á»›c bá»• sung cho v1.1 (Dynamic DB, Anthropic API & Web UI)

### 6.1 Lá»‡nh phÃ¡t triá»ƒn má»Ÿ rá»™ng (Backend + Web UI)
```bash
pnpm dev                  # Cháº¡y backend Hono (port 8787)
pnpm dev:web              # Cháº¡y Vite dev server cho web/ (proxy /admin -> :8787)
pnpm build                # Build cáº£ backend (dist/) vÃ  frontend (web/dist/)
pnpm typecheck            # Typecheck cáº£ backend vÃ  web/
pnpm lint                 # Biome check cáº£ backend vÃ  web/
pnpm test                 # Cháº¡y toÃ n bá»™ Vitest suite
```

### 6.2 Quy táº¯c báº¯t buá»™c má»›i cá»§a v1.1
1. **Giá»¯ Core sáº¡ch khá»i Pro/Subscription hacks:** Tuyá»‡t Ä‘á»‘i khÃ´ng thÃªm OAuth/cookie reverse-engineered hay subprocess gá»i CLI (`claude`/`agy`/`codex`) vÃ o core `ai-gateway`. CÃ¡c gÃ³i Pro cÃ³ API chuáº©n dÃ¹ng Provider Presets (`openai_compat`/`anthropic`); bridge ngoÃ i káº¿t ná»‘i qua HTTP (`host.docker.internal`) nhÆ° Custom Provider.
2. **Atomic Hot-Reload & Báº£o toÃ n Cooldown:** Má»i thay Ä‘á»•i DB trÃªn `providers`, `provider_credentials`, `model_aliases` pháº£i cáº­p nháº­t `GatewayRuntime` qua hoÃ¡n Ä‘á»•i snapshot nguyÃªn tá»­ vÃ  **báº£o toÃ n tráº¡ng thÃ¡i cooldown/circuit-breaker** cá»§a cÃ¡c key cÃ³ `(providerId, runtimeId, secretFingerprint)` khÃ´ng Ä‘á»•i. Khi key Ä‘á»•i secret, reset cooldown cá»§a riÃªng key Ä‘Ã³.
3. **KhÃ´ng giáº£i mÃ£ secret khi liá»‡t kÃª:** `GET /admin/credentials` chá»‰ Ä‘á»c `key_hint` Ä‘Ã£ lÆ°u sáºµn; chá»‰ giáº£i mÃ£ `encrypted_secret` bÃªn trong `GatewayRuntime` khi náº¡p `KeyPool` hoáº·c khi cháº¡y `POST /admin/credentials/:id/test`.
4. **Báº£o máº­t Admin Session Cookie:**
   - Frontend tuyá»‡t Ä‘á»‘i khÃ´ng lÆ°u `ADMIN_MASTER_KEY` trong `localStorage`/`sessionStorage`.
   - Má»i request thay Ä‘á»•i tráº¡ng thÃ¡i (`/admin/*` dÃ¹ng cookie) báº¯t buá»™c kiá»ƒm tra header `X-Requested-With: fetch` cÃ¹ng cookie `HttpOnly; SameSite=Strict`.
   - LuÃ´n giá»¯ tÆ°Æ¡ng thÃ­ch ngÆ°á»£c vá»›i `Authorization: Bearer <ADMIN_MASTER_KEY>` cho CLI/script.
5. **Anthropic `/v1/messages` Fast-Path & Strict SSE Sequencing:**
   - NhÃ¡nh Fast-Path Pass-Through chá»‰ forward header trong whitelist (`anthropic-version`, `anthropic-beta`), khÃ´ng bao giá» forward credential header cá»§a client, vÃ  khÃ´ng buffer toÃ n bá»™ SSE body.
   - NhÃ¡nh Translation báº¯t buá»™c Ä‘Ã³ng block hiá»‡n táº¡i (`content_block_stop`) trÆ°á»›c khi má»Ÿ block má»›i (`content_block_start`) Ä‘á»ƒ tÆ°Æ¡ng thÃ­ch nghiÃªm ngáº·t vá»›i Claude Code & Anthropic SDK; má»i lá»—i tráº£ vá» pháº£i Ä‘Ãºng Anthropic Error Envelope.
6. **Ká»¹ nÄƒng Ã¡p dá»¥ng cho Web UI (`web/`):** Khi xÃ¢y dá»±ng hoáº·c review PR 7 (`web/`), tuÃ¢n thá»§ hÆ°á»›ng dáº«n tá»« 2 skill Ä‘Ã£ Ä‘Æ°á»£c chá»§ sá»Ÿ há»¯u duyá»‡t: **`frontend-design`** vÃ  **`vercel-react-best-practices`**.
