# Unified AI Provider (AI Gateway) — Technical Specification (v1.2: Host CLI Bridge Sidecar)

Tài liệu này đặc tả **v1.2 — Host CLI Bridge (`packages/cli-bridge`)**, một tiến trình sidecar độc lập chạy trên máy host (Windows / macOS / Linux) để bọc 5 CLI chính thức đã đăng nhập sẵn (**`agy`**, **`claude`**, **`gemini`**, **`codex`**, **`opencode`**) thành một HTTP API chuẩn OpenAI để cắm vào `ai-gateway` như một Upstream Provider thông thường.

---

## 1. Mục tiêu v1.2 & Ranh giới tuyệt đối với Core `ai-gateway`

### 1.1 Mục tiêu v1.2
- Cung cấp một HTTP bridge gọn nhẹ trong workspace riêng **`packages/cli-bridge/`** (Node.js 22 LTS + TypeScript + Hono + Zod + Vitest), chạy trực tiếp trên máy host để truy cập được credential store bản địa (Windows Credential Manager / macOS Keychain / Linux secret service) và các binary CLI trên host.
- Tự động dò khả dụng từng CLI trong 5 CLI (`agy`, `claude`, `gemini`, `codex`, `opencode`) lúc khởi động và theo yêu cầu (`available` / `missing` + đường dẫn + version). Máy chỉ cài **1/5 CLI** (hiện tại là `agy`) vẫn khởi chạy sạch sẽ, tuyệt đối không crash vì 4 CLI còn lại chưa cài.
- Expose OpenAI-compatible API (`GET /healthz`, `GET /v1/models`, `POST /v1/chat/completions` cả non-stream và SSE streaming) để kết nối trực tiếp vào `ai-gateway` qua `OpenAIUpstreamAdapter` có sẵn, hưởng trọn Virtual Keys, Model Aliases, Ordered Fallback, Cooldown và Usage/Cost tracking của `ai-gateway`.
- Bổ sung preset **`host-cli-bridge`** trong `src/core/presets.ts` của `ai-gateway` (mặc định `http://127.0.0.1:8790/v1`, kèm ghi chú `http://host.docker.internal:8790/v1` khi `ai-gateway` chạy trong Docker).

### 1.2 Ranh giới kiến trúc & Non-goals (BẮT BUỘC)
- **Tuyệt đối không** nhúng `child_process.spawn`, đường dẫn CLI hay logic gọi subprocess vào core `src/` của `ai-gateway`. `ai-gateway` chỉ giao tiếp với `cli-bridge` qua HTTP chuẩn `openai_compat`.
- **Không** reverse-engineer OAuth/cookie/session token của bất kỳ nhà cung cấp nào; chỉ gọi CLI chính thức do chủ sở hữu tự cài và tự đăng nhập.
- **Không** hỗ trợ client-side tool calling (`tools` / `functions`), multimodal ảnh/audio, hay cho phép CLI đọc/ghi file trong workspace thật.
- **Không** biến `cli-bridge` thành agent server stateful (không lưu session hội thoại trong DB; mỗi request là stateless single-turn chạy với prompt được đóng gói từ mảng `messages`).

---

## 2. Cấu trúc thư mục (`packages/cli-bridge/`)

```text
packages/cli-bridge/
├── package.json                  # @ai-gateway/cli-bridge (Node 22 LTS, Hono, Zod, yaml, Vitest)
├── tsconfig.json
├── cli-bridge.example.yaml       # Cấu hình mẫu (binary override, extra args, concurrency, timeouts)
├── src/
│   ├── index.ts                  # Entrypoint: load config, detect CLIs, start Hono server, graceful shutdown
│   ├── app.ts                    # Hono app: auth middleware, /healthz, /v1/models, /v1/chat/completions
│   ├── config/
│   │   ├── schema.ts             # Zod schema cho env & cli-bridge.yaml
│   │   └── loader.ts             # Đọc env + optional YAML (zero-YAML boot hợp lệ)
│   ├── core/
│   │   ├── types.ts              # CliDriver, DriverRunOptions, StreamChunk, CliAvailability
│   │   ├── prompt-formatter.ts   # Đóng gói system + multi-turn messages → stdin prompt có cấu trúc
│   │   ├── process-runner.ts     # Safe spawn (shell:false), Windows .cmd resolver, isolated cwd, AbortSignal tree kill
│   │   ├── concurrency.ts        # Semaphore giới hạn số subprocess song song + queue timeout
│   │   ├── ndjson-parser.ts      # Incremental line/NDJSON stream parser + plain-text fallback
│   │   └── auth.ts               # timingSafeEqual Bearer auth + bind-address safety guard
│   └── drivers/
│       ├── registry.ts           # Quản lý 5 drivers, auto-detect, parse "<driver>[/<model>]"
│       ├── agy.ts                # Antigravity CLI driver
│       ├── claude.ts             # Claude Code CLI driver
│       ├── gemini.ts             # Gemini CLI driver
│       ├── codex.ts              # OpenAI Codex CLI driver
│       └── opencode.ts           # OpenCode CLI driver
└── tests/
    ├── fixtures/
    │   └── fake-cli.mjs          # Node script giả lập hành vi 5 CLI (NDJSON, plain-text, hang/abort, exit error, version)
    ├── unit/                     # prompt-formatter, ndjson-parser, process-runner, concurrency, auth, drivers
    └── integration/              # Full Hono app tests + E2E nối với OpenAIUpstreamAdapter của ai-gateway
```

---

## 3. Thiết kế Bảo mật & An toàn bắt buộc

Vì các CLI được bọc đều là **coding agents** có khả năng chạy lệnh và sửa file nếu cấu hình sai, `cli-bridge` phải tuân thủ 6 chốt chặn bắt buộc sau:

### 3.1 Chống Command Injection & Vượt giới hạn dòng lệnh Windows
- **Không bao giờ nối prompt vào `args`:** Toàn bộ nội dung hội thoại được truyền qua **`stdin`** (`child.stdin.end(formattedPrompt)`). Cách này triệt tiêu đồng thời nguy cơ command injection qua prompt và giới hạn 8.191 ký tự dòng lệnh của Windows (`CreateProcess`).
- **`spawn(binary, args, { shell: false })` bắt buộc:**
  - Validate nghiêm ngặt tên model nhận từ client bằng regex `^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$` (chặn chuỗi bắt đầu bằng `-` để tránh option injection như `--model=--exec=...`).
  - **Xử lý `.cmd`/`.bat` trên Windows mà không bật `shell: true` với input không tin cậy:**
    1. Khi dò binary trên Windows (`where.exe` hoặc tìm trên `PATH`), ưu tiên `.exe` (vd. `agy.exe`, `claude.exe`).
    2. Nếu CLI được cài qua npm/pnpm dạng `.cmd` shim (vd. `gemini.cmd`, `codex.cmd`, `opencode.cmd`): đọc shim tìm target JS script (hoặc gọi `node.exe <resolved-entry.js> ...args` với `shell: false`). Nếu không phân giải được entry JS, **chỉ** gọi `process.env.ComSpec` với `/d /s /c` sau khi đã validate 100% từng phần tử `args` chỉ gồm ký tự an toàn (`^[a-zA-Z0-9._:@/=+-]+$`) — tuyệt đối không bao giờ đi đường dẫn này với user text tự do.

### 3.2 Cô lập Thư mục làm việc (Chống CLI đọc/sửa repo)
- Mỗi request tạo một **thư mục tạm rỗng cô lập** dưới `os.tmpdir()/ai-gw-cli-bridge/<requestId>` (quyền `0700` trên POSIX), truyền làm `cwd` cho subprocess, và dọn sạch bằng `fs.rm(..., { recursive: true, force: true })` trong khối `finally` ngay khi tiến trình thoát.
- Đặt môi trường sạch hơn cho subprocess: giữ lại các biến hệ thống cần thiết để CLI tìm được binary/credential (`PATH`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `SYSTEMROOT`, `TEMP`, `TMP`, `XDG_*`, proxy env nếu có), **lọc bỏ** `CLI_BRIDGE_API_KEY`, `ADMIN_MASTER_KEY`, `ENCRYPTION_MASTER_KEY` để CLI không thể đọc bí mật của gateway.
- Luôn truyền cờ tắt công cụ sửa file / bật sandbox read-only của từng CLI (chi tiết ở Mục 4).

### 3.3 Từ chối rõ `tools` phức tạp
- Trong `POST /v1/chat/completions`:
  - Nếu `req.tools` có phần tử (`Array.isArray(tools) && tools.length > 0`) hoặc `req.functions` có phần tử: trả ngay HTTP **`400`** với OpenAI error envelope:
    ```json
    {
      "error": {
        "message": "CLI Bridge only supports text chat completions and does not support client-side tool calling (tools/functions).",
        "type": "invalid_request_error",
        "param": "tools",
        "code": "tools_not_supported"
      }
    }
    ```
  - Nếu `messages` chứa `role: 'tool'` hoặc `tool_calls`: trả `400 invalid_request_error` tương tự (tránh gửi lịch sử tool vỡ định dạng xuống CLI agent).

### 3.4 Xác thực Local & Bảo vệ Bind Address
- Mặc định bind **`HOST=127.0.0.1`**, **`PORT=8790`**.
- Xác thực qua `Authorization: Bearer <CLI_BRIDGE_API_KEY>` (so sánh bằng `crypto.timingSafeEqual` trên bản băm SHA-256) trên `/v1/*` (`/healthz` công khai local, chỉ trả metadata không chứa bí mật).
- **Fail-Closed Guard:**
  - Nếu `CLI_BRIDGE_API_KEY` được cấu hình: bắt buộc mọi request `/v1/*` phải khớp key.
  - Nếu `HOST` khác loopback (`127.0.0.1`, `::1`, `localhost`) — ví dụ `0.0.0.0` để Docker container gọi qua `host.docker.internal` — **bắt buộc** phải có `CLI_BRIDGE_API_KEY` dài tối thiểu 16 ký tự; nếu thiếu, server từ chối khởi động ngay lúc boot với thông báo lỗi rõ ràng.

### 3.5 Quản lý Cây tiến trình, `AbortSignal`, Timeout & Concurrency
- **Concurrency Limiter (`src/core/concurrency.ts`):**
  - Mặc định `MAX_CONCURRENCY=3`, `MAX_QUEUE_SIZE=10`, `QUEUE_TIMEOUT_MS=15000`.
  - Khi hàng đợi đầy hoặc quá `QUEUE_TIMEOUT_MS`: trả HTTP `429 rate_limit_error` (để `ai-gateway` có thể fallback sang provider khác hoặc áp cooldown hợp lý!).
- **Hard Request Timeout:** Mặc định `REQUEST_TIMEOUT_MS=180000` (3 phút, có thể cấu hình riêng theo từng driver).
- **Kill toàn bộ cây tiến trình khi `AbortSignal` kích hoạt hoặc Timeout:**
  - Nối `c.req.raw.signal` + `AbortSignal.timeout(timeoutMs)` thành `effectiveSignal`.
  - **Trên Windows:** gọi `spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true })` (vì `child.kill()` trên Windows chỉ giết tiến trình cha, để sót tiến trình con do CLI sinh ra).
  - **Trên macOS/Linux:** spawn với `detached: true`, khi hủy gửi `process.kill(-child.pid, 'SIGTERM')`, sau 3 giây nếu chưa thoát thì `process.kill(-child.pid, 'SIGKILL')`.
- **Giới hạn bộ đệm stderr:** Thu giữ tối đa `16 KB` cuối của `stderr` (cắt bớt nếu dài hơn, redact secret trước khi log) để tránh rò rỉ RAM khi CLI in trace dài.

---

## 4. Đặc tả 5 CLI Drivers (Pluggable)

### 4.1 Quy ước tên Model
Client (hoặc Model Alias trong `ai-gateway`) truyền trường `model` theo 1 trong 2 dạng:
- `<driver>` — dùng model mặc định của CLI đó (vd. `agy`, `claude`, `gemini`, `codex`, `opencode`).
- `<driver>/<model-id>` — chỉ định rõ model cho CLI đó (vd. `agy/gemini-2.5-pro`, `claude/sonnet`, `gemini/gemini-2.5-flash`, `codex/gpt-5`, `opencode/anthropic/claude-sonnet-4-5`).
  *(Parse bằng dấu `/` đầu tiên: phần trước là `driverId`, phần sau nguyên vẹn là `upstreamModel` — giữ tương thích cho `opencode` vốn dùng định dạng `provider/model`.)*

### 4.2 Chuẩn hóa Prompt Multi-Turn qua `stdin` (`src/core/prompt-formatter.ts`)
Vì CLI chạy non-interactive single-prompt, toàn bộ mảng `messages` được chuẩn hóa xác định:
- Nếu chỉ có 1 message `user` (không có `system` hay lịch sử): gửi thẳng nội dung text để tối ưu độ sạch và tốc độ.
- Nếu có `system` hoặc nhiều lượt (`user` / `assistant`):
  ```text
  <system>
  {nội dung gộp các system messages}
  </system>

  <conversation>
  <turn role="user">
  ...
  </turn>
  <turn role="assistant">
  ...
  </turn>
  <turn role="user">
  ...
  </turn>
  </conversation>

  Respond concisely to the latest user turn as the assistant. Do not inspect files or run tools.
  ```
- Lưu ý: Với CLI có hỗ trợ cờ system prompt riêng mà vẫn an toàn (hoặc chỉ truyền qua stdin để tránh giới hạn CLI Windows), **ưu tiên truyền toàn bộ qua `stdin`** làm mặc định đồng nhất cho cả 5 driver.

### 4.3 Bảng đặc tả 5 Drivers

| Driver | Binary mặc định | Lệnh dò & Version | Cờ thực thi Non-Interactive & An toàn (Mặc định) | Định dạng Output & Parser |
|---|---|---|---|---|
| **`agy`** *(đã xác minh cờ trên máy host)* | `agy` (`agy.exe`) | `agy --version` + optional `agy models` | `['--print', '--output-format', 'stream-json', '--disable-slash-commands', '--sandbox', '--mode', 'plan', '--print-timeout', '<sec>s']` + (`['--model', model]` nếu có) + (`['--effort', effort]` nếu cấu hình) | **NDJSON (`stream-json`)** đọc text delta, reasoning delta (nếu có) & usage; tự fallback sang **plain-text** nếu dòng không phải JSON hợp lệ |
| **`claude`** | `claude` | `claude --version` | `['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '', '--permission-mode', 'plan', '--max-turns', '1', '--no-session-persistence']` + (`['--model', model]` nếu có) | **NDJSON (`stream-json`)** của Claude Code (`stream_event` / `assistant` / `result` chứa `usage`); fallback plain-text |
| **`gemini`** | `gemini` | `gemini --version` | `['-p', '', '--output-format', 'stream-json', '--sandbox']` + (`['-m', model]` nếu có) *(prompt đọc từ stdin; không dùng `--yolo`)* | **NDJSON (`stream-json`)** (`message` delta + `result` stats); fallback plain-text nếu bản CLI cũ không hỗ trợ `stream-json` |
| **`codex`** | `codex` | `codex --version` | `['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-']` + (`['-m', model]` nếu có) *(dấu `-` yêu cầu đọc prompt từ stdin)* | **NDJSON (`--json`)** đọc `item.completed` / agent message delta + `turn.completed` usage; fallback plain-text |
| **`opencode`** | `opencode` | `opencode --version` | `['run', '--format', 'json']` + (`['-m', model]` nếu có) *(chạy trong isolated empty `cwd` + env tắt auto-edit; prompt qua stdin)* | **NDJSON (`--format json`)** đọc text part / step usage; fallback plain-text |

### 4.4 Cơ chế Parser NDJSON + Fallback Plain-Text (`src/core/ndjson-parser.ts`)
Vì các CLI cập nhật schema NDJSON theo phiên bản, mỗi driver dùng bộ phân tích 2 lớp chống vỡ:
1. **Lớp 1 — Driver NDJSON Mapper:** Đọc stdout theo dòng UTF-8 hoàn chỉnh (chịu chunk bị cắt giữa dòng/UTF-8). Thử `JSON.parse(line)`:
   - Nếu là JSON hợp lệ: trích xuất chuẩn hóa về sự kiện nội bộ `{ type: 'text_delta', text } | { type: 'reasoning_delta', text } | { type: 'usage', inputTokens, outputTokens } | { type: 'ignore' } | { type: 'error', message }`.
   - Hỗ trợ nhận diện đa hình các cấu trúc JSON phổ biến (vd. Anthropic `stream_event.delta.text`, `assistant.message.content[].text`, `delta`/`text`/`content`, `result.usage`/`stats`).
2. **Lớp 2 — Plain-Text Fallback:** Nếu output của CLI không phải JSON (hoặc người dùng cấu hình `outputMode: 'text'` trong YAML override) → phát thẳng text chunk về SSE `choices[0].delta.content`.
3. **Ước lượng Usage dự phòng:** Nếu CLI không trả token usage trong stream/result, tự tính heuristic `prompt_tokens = ceil(promptChars / 4)`, `completion_tokens = ceil(outputChars / 4)` để `ai-gateway` vẫn ghi nhận được thống kê tương đối.

### 4.5 Cấu hình Override (`cli-bridge.example.yaml` & Env)
Cho phép người dùng chỉnh binary path, đổi cờ hoặc truyền `extraArgs` mà không cần sửa code khi một CLI nâng cấp phiên bản:
```yaml
server:
  host: 127.0.0.1
  port: 8790
  maxConcurrency: 3
  maxQueueSize: 10
  queueTimeoutMs: 15000
  requestTimeoutMs: 180000

drivers:
  agy:
    enabled: true
    binaryPath: agy              # Hoặc đường dẫn tuyệt đối C:\...\agy.exe
    defaultModel: ""             # Trống = dùng mặc định của CLI
    effort: medium               # none | low | medium | high | xhigh | max
    extraArgs: []
    timeoutMs: 180000
  claude:
    enabled: true
    binaryPath: claude
    extraArgs: []
  gemini:
    enabled: true
    binaryPath: gemini
    extraArgs: []
  codex:
    enabled: true
    binaryPath: codex
    extraArgs: []
  opencode:
    enabled: true
    binaryPath: opencode
    extraArgs: []
```
Env hỗ trợ ghi đè nhanh (không cần tạo YAML): `CLI_BRIDGE_HOST`, `CLI_BRIDGE_PORT`, `CLI_BRIDGE_API_KEY`, `CLI_BRIDGE_CONFIG_PATH`, `CLI_BRIDGE_MAX_CONCURRENCY`, `CLI_BRIDGE_AGY_BIN`, `CLI_BRIDGE_CLAUDE_BIN`, `CLI_BRIDGE_GEMINI_BIN`, `CLI_BRIDGE_CODEX_BIN`, `CLI_BRIDGE_OPENCODE_BIN`.

---

## 5. HTTP Endpoints & Tích hợp với `ai-gateway`

### 5.1 Endpoints của `packages/cli-bridge`
1. **`GET /healthz`** *(public local, không cần Bearer)*
   ```json
   {
     "status": "ok",
     "uptimeSec": 42,
     "concurrency": { "active": 0, "queued": 0, "max": 3 },
     "drivers": {
       "agy": { "status": "detected", "binaryPath": "C:\\...\\agy.exe", "version": "1.x.x", "activeProcesses": 0 },
       "claude": { "status": "missing", "binaryPath": null, "version": null, "activeProcesses": 0 },
       "gemini": { "status": "missing", "binaryPath": null, "version": null, "activeProcesses": 0 },
       "codex": { "status": "missing", "binaryPath": null, "version": null, "activeProcesses": 0 },
       "opencode": { "status": "missing", "binaryPath": null, "version": null, "activeProcesses": 0 }
     }
   }
   ```
   *(Hỗ trợ query `?refresh=1` có rate-limit nhẹ để quét lại binary mới cài mà không cần restart bridge.)*

2. **`GET /v1/models`** *(Bearer nếu có `CLI_BRIDGE_API_KEY`)*
   - Chỉ liệt kê các model thuộc những driver đang ở trạng thái `detected` (ví dụ khi máy chỉ có `agy`, trả `agy` + danh sách model đọc từ `agy models` có cache TTL 5 phút nếu chạy thành công, fallback tối thiểu gồm `id: "agy"`).
   - Định dạng chuẩn OpenAI `{ object: "list", data: [{ id, object: "model", owned_by: "cli-bridge:<driver>" }] }`.

3. **`POST /v1/chat/completions`** *(Bearer nếu có `CLI_BRIDGE_API_KEY`)*
   - Nhận request OpenAI Chat Completions (`model`, `messages`, `stream`, `max_tokens`, `temperature`…; từ chối `400` nếu `tools`/`functions` non-empty).
   - Nếu driver chưa cài trên máy (`missing`) → trả HTTP **`503`** (`code: "cli_driver_unavailable"`) để `ai-gateway` có thể **fallback tự động** sang Official API provider trong cùng Model Alias!
   - Nếu `stream: false`: gom output đến khi CLI exit `0`, trả JSON ChatCompletion đầy đủ kèm `usage`. Nếu CLI exit khác `0` → trả `502` (hoặc `429` nếu stderr khớp pattern rate-limit/quota của provider để `ai-gateway` kích hoạt cooldown!).
   - Nếu `stream: true`: phát SSE chuẩn OpenAI (`data: {"id":...,"object":"chat.completion.chunk",...}\n\n`), kết thúc bằng chunk `finish_reason: "stop"`, chunk `usage` (nếu `stream_options.include_usage`), và `data: [DONE]\n\n`. Tuân thủ đúng quy tắc first-byte: lỗi xảy ra sau khi đã gửi chunk đầu thì phát SSE error sạch và đóng stream.

### 5.2 Tích hợp vào `ai-gateway` (Thay đổi cực mỏng phía Core)
- Thêm 1 mục preset mới trong `src/core/presets.ts`:
  - `id: 'host-cli-bridge'`
  - `displayName: 'Host CLI Bridge (agy / claude / gemini / codex / opencode)'`
  - `type: 'openai_compat'`
  - `baseUrl: 'http://127.0.0.1:8790/v1'` *(description ghi rõ đổi thành `http://host.docker.internal:8790/v1` khi `ai-gateway` chạy trong Docker)*
  - `supportsStreamIncludeUsage: true`
- Không thêm bất kỳ dependency subprocess hay code CLI nào vào core `ai-gateway`.

---

## 6. Chiến lược Kiểm thử (Vitest với Fake CLI Scripts) & Acceptance Criteria

### 6.1 Bộ Test với Fake CLI Scripts (`packages/cli-bridge/tests/fixtures/fake-cli.mjs`)
Không yêu cầu máy CI cài thật đủ 5 CLI. Xây dựng 1 script Node `fake-cli.mjs` nhận kịch bản qua env/args để mô phỏng chính xác cả 5 driver:
- **Unit & Driver Contract Tests:**
  1. **Prompt formatter:** single user turn vs system + multi-turn history.
  2. **NDJSON parser & fallback:** chunk cắt giữa dòng UTF-8, stream JSON hợp lệ của từng driver (`agy`, `claude`, `gemini`, `codex`, `opencode`), và fallback sang plain-text stream.
  3. **Security & Isolation:** xác nhận mọi driver đều spawn với `shell: false`, `cwd` là thư mục tạm rỗng khác `process.cwd()` và bị xóa sạch sau khi chạy xong; từ chối model ID chứa ký tự injection (`--model=-x`, `; rm -rf`); lọc bỏ `CLI_BRIDGE_API_KEY` khỏi env subprocess; fail-closed khi `HOST=0.0.0.0` mà không có API key.
  4. **Tools Rejection:** request có `tools: [...]` hoặc `role: 'tool'` trả `400 invalid_request_error`.
  5. **Graceful Missing CLIs:** chỉ trỏ 1 driver tới `fake-cli.mjs` và 4 driver còn lại tới binary không tồn tại → `/healthz` trả `1 detected / 4 missing`, `/v1/models` chỉ liệt kê driver có sẵn, gọi driver `missing` trả `503`.
  6. **`AbortSignal` Process Tree Kill:** fake CLI sinh thêm 1 child process ngủ 30s; hủy HTTP request sau 150ms → kiểm tra cả cha lẫn con đều bị tiêu diệt trong <2s (test chạy xanh trên cả Windows lẫn Linux).
  7. **Concurrency Limit:** `maxConcurrency: 1`, `maxQueueSize: 0` → bắn 2 request song song, request 1 chạy thành công, request 2 nhận `429`.
- **Integration Test End-to-End với `ai-gateway`:**
  - Dựng `cli-bridge` (trỏ driver `agy` vào `fake-cli.mjs`) + gọi qua `OpenAIUpstreamAdapter` của `ai-gateway` (cả non-stream lẫn SSE streaming) → xác nhận text delta, `usage`, và trường hợp `cli-bridge` trả `503`/`429` kích hoạt fallback sang provider dự phòng trong `ai-gateway`.

### 6.2 Tiêu chí hoàn thành v1.2 (Acceptance Criteria)
1. `packages/cli-bridge` tách biệt hoàn toàn khỏi `src/` của `ai-gateway`; core `src/` không chứa bất kỳ lệnh `spawn`/`exec` nào.
2. Chạy `pnpm dev:bridge` trên máy Windows hiện tại của chủ sở hữu: `/healthz` nhận diện đúng **`agy` = `detected`** (kèm đường dẫn + version) và `claude`/`gemini`/`codex`/`opencode` = `missing` không lỗi.
3. Gọi `POST /v1/chat/completions` (stream & non-stream) qua `ai-gateway` (dùng preset `Host CLI Bridge`) với model `agy` nhận về phản hồi hợp lệ; có ghi nhận usage trên Web UI Dashboard của `ai-gateway`.
4. Tất cả chốt chặn bảo mật đạt test xanh: `shell: false`, stdin prompt, isolated empty `cwd` được dọn sạch, từ chối `tools` (`400`), fail-closed `0.0.0.0` không key, `AbortSignal` kill cây tiến trình, concurrency limit (`429`).
5. Toàn bộ `pnpm typecheck`, `pnpm lint`, `pnpm test` (cả root + `web` + `packages/cli-bridge`), `pnpm build` đều xanh 100%.

---

## 7. Lộ trình chia PR gọn gàng cho Builder

Khuyến nghị gom gọn thành **1 PR tập trung (PR 8)** — hoặc tách thành 2 bước commit rõ trong cùng PR vì toàn bộ mã nằm gọn trong workspace mới `packages/cli-bridge/` và chỉ chạm 1 file preset + README ở root:

- **PR 8 — Host CLI Bridge Sidecar (`packages/cli-bridge`) + `Host CLI Bridge` Preset:**
  1. Khởi tạo workspace `packages/cli-bridge/` (`package.json`, `tsconfig.json`, root scripts `dev:bridge`, `build:bridge`, `test:bridge`).
  2. Xây dựng core engine: `config`, `auth` (timingSafeEqual + bind guard), `concurrency`, `prompt-formatter`, `ndjson-parser`, `process-runner` (`shell: false`, Windows `.cmd` safe handling, isolated `cwd`, tree kill).
  3. Cài đặt đủ 5 drivers (`agy`, `claude`, `gemini`, `codex`, `opencode`) + registry tự dò binary + 3 endpoints (`/healthz`, `/v1/models`, `/v1/chat/completions`).
  4. Bộ unit + integration tests bằng `fake-cli.mjs` (kể cả E2E với `OpenAIUpstreamAdapter`).
  5. Thêm preset `host-cli-bridge` vào `src/core/presets.ts`, cập nhật `README.md` (hướng dẫn chạy `cli-bridge` trên Windows host và kết nối với `ai-gateway` local / Docker qua `host.docker.internal:8790/v1`) và bổ sung `docs/spec-v1.2.md`.
