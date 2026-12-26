# Unified AI Provider (AI Gateway) — Technical Specification (v1.3: CLI Installer & Multi-Account Manager)

Tài liệu này mở rộng **v1.2 (`packages/cli-bridge`, `main @ 87292a0`)** để bổ sung trải nghiệm cài đặt/cập nhật CLI và quản lý **nhiều tài khoản (multi-account) kèm tự động xoay vòng khi gặp `429`/hết quota** trực tiếp trên Web UI của `ai-gateway`.

---

## 1. Mục tiêu v1.3 & Ranh giới an toàn

### 1.1 Mục tiêu v1.3
1. **Cài đặt & Cập nhật CLI ngay trên Web UI:** Cho phép cài/nâng cấp các CLI chính thức (`claude`, `gemini`, `codex`, `opencode`) qua npm mà **không cần quyền Admin/UAC trên Windows** (cài vào prefix cục bộ của bridge), theo dõi log cài đặt realtime qua SSE, và tự động nhận diện lại binary ngay sau khi xong. Với `agy` (không phát hành qua npm), hiển thị hướng dẫn cài chính thức + nút kiểm tra trạng thái.
2. **Quản lý Multi-Account cô lập theo Profile & Interactive Login trên Web UI:** Tạo nhiều profile tách biệt cho từng CLI, chạy lệnh đăng nhập chính thức (`agy login --no-browser`, `claude auth login`, `codex login --device-auth`, `gemini`, `opencode auth login`), tự bắt `authUrl` / `deviceCode` để hiện nút mở trình duyệt và ô dán authorization code (`stdin`) ngay trên modal Web UI.
3. **Account Pool & Tự động xoay vòng tài khoản:** Khi chạy `/v1/chat/completions` trên `cli-bridge`, tự động xoay vòng (Round-Robin) giữa các tài khoản `authenticated` + `healthy` của driver; nếu Account 1 gặp `429`/quota hoặc `401`/expired **trước first-byte**, đặt cooldown (hoặc đánh dấu `expired`) và tự xoay sang Account 2. Vẫn giữ **100% tương thích ngược** (dùng System Default Profile nếu chưa cấu hình account nào).
4. **Thin Admin Proxy ở `ai-gateway` + Màn hình `CLI Accounts` trên Web UI:** Web UI gọi qua `/admin/cli-bridge/*` của `ai-gateway` (dùng sẵn Admin Session Cookie + CSRF), không cần mở CORS trên `cli-bridge` và không bao giờ lộ `CLI_BRIDGE_API_KEY` xuống trình duyệt.

### 1.2 Ranh giới kiến trúc & Non-goals (BẮT BUỘC)
- **Core `ai-gateway` (`src/`) tuyệt đối không chạy subprocess:** Mọi thao tác cài CLI, tạo thư mục profile, spawn login/status/chat chỉ nằm trong **`packages/cli-bridge/`** (`127.0.0.1:8790`). Core `ai-gateway` chỉ thêm 1 route proxy HTTP mỏng (`src/routes/admin-cli-bridge.ts`).
- **Không bẻ OAuth/cookie/session:** Chỉ bọc lệnh `install` và `login` chính thức của từng CLI; không đọc/giải mã hay lưu plaintext password/OAuth token vào `accounts.json`.
- **Whitelist tuyệt đối gói cài đặt:** Không cho người dùng nhập tên gói npm hoặc lệnh shell tùy ý. Chỉ chấp nhận 5 `driverId` cố định với bảng cấu hình cứng:

| Driver ID | `installMethod` | Whitelisted Package Spec | `multiAccountSupport` |
|---|---|---|---|
| `claude` | `npm` | `@anthropic-ai/claude-code` | `isolated` |
| `gemini` | `npm` | `@google/gemini-cli` | `isolated` |
| `codex` | `npm` | `@openai/codex` | `isolated` |
| `opencode` | `npm` | `opencode-ai` | `isolated` |
| `agy` | `manual` | *(không qua npm — hiển thị hướng dẫn cài chính thức)* | `single-or-isolated` *(xem Mục 3.2)* |

---

## 2. CLI Installer & Job Streaming (`packages/cli-bridge`)

### 2.1 Cài đặt an toàn trên Windows (Tránh `npm.ps1` & Không cần quyền Admin/UAC)
- **Thư mục cài đặt quản lý riêng (`toolsDir`):**
  - Mặc định: `path.join(os.homedir(), '.ai-gateway', 'cli-tools')` (có thể ghi đè bằng `CLI_BRIDGE_TOOLS_DIR` hoặc `toolsDir` trong `cli-bridge.yaml`).
  - Tự động ưu tiên tìm binary trong `<toolsDir>/node_modules/.bin` trước khi dò trên `PATH` hệ thống → CLI vừa cài xong được `DriverRegistry` phát hiện ngay mà không cần sửa System `PATH` hay mở lại terminal.
- **Vượt lỗi PowerShell `npm.ps1` một cách an toàn (`shell: false`):**
  1. Tìm `npm-cli.js` đi kèm chính runtime Node đang chạy: kiểm tra `path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')` (và biến môi trường `CLI_BRIDGE_NPM_CLI_JS` phục vụ test/custom setup).
  2. Spawn trực tiếp **`process.execPath`** (`node.exe`) với `shell: false`:
     ```ts
     spawn(process.execPath, [
       npmCliJs, 'install',
       '--prefix', toolsDir,
       '--no-audit', '--no-fund', '--loglevel', 'http',
       `${whitelistedPkg}@latest`
     ], { shell: false, cwd: toolsDir, env: sanitizedEnv })
     ```
  3. Chỉ fallback sang `npm.cmd` (với danh sách args hằng số 100% không có input người dùng) nếu không tìm thấy `npm-cli.js`.

### 2.2 Quản lý Job Cài đặt (`src/installer/job-manager.ts`)
- **Giới hạn & Timeout:**
  - Tối đa **1 job install/update đang chạy cho mỗi driver** (gọi trùng lúc đang cài trả `409 Conflict` kèm `activeJobId` để UI gắn lại stream).
  - Hard timeout **5 phút** (`300_000 ms`); hỗ trợ hủy chủ động qua endpoint cancel và tự hủy khi server shutdown (dùng lại process-tree kill của v1.2).
  - Ring buffer log tối đa **500 dòng / 64 KB** cho mỗi job; lưu trạng thái job hoàn tất trong RAM 15 phút để client kết nối lại xem được kết quả cuối.
- **Tự động làm mới sau cài đặt:** Khi tiến trình thoát với `exitCode === 0`, tự động gọi `registry.refreshDriver(driver)` trước khi phát SSE event `done` kèm `{ version, binaryPath }`.

### 2.3 Endpoints quản trị CLI trên `cli-bridge` (Bearer `CLI_BRIDGE_API_KEY`)
- **`GET /admin/clis`** — Trả danh sách 5 CLI:
  ```json
  {
    "toolsDir": "C:\\Users\\...\\.ai-gateway\\cli-tools",
    "clis": [
      {
        "driver": "agy",
        "displayName": "Antigravity (agy)",
        "status": "detected",
        "binaryPath": "C:\\...\\agy.exe",
        "version": "1.x.x",
        "installMethod": "manual",
        "packageName": null,
        "manualInstallUrl": "https://...",
        "multiAccountSupport": "single-or-isolated",
        "activeJobId": null,
        "accounts": { "total": 1, "authenticated": 1, "healthy": 1 }
      }
    ]
  }
  ```
- **`POST /admin/clis/refresh`** — Quét lại toàn bộ 5 binary (có debounce nhẹ) và trả lại danh sách giống `GET /admin/clis`.
- **`POST /admin/clis/:driver/install`** — Validate `driver` nằm trong whitelist; nếu `installMethod === 'manual'` (`agy`) trả `400 { code: 'manual_install_required', manualInstallUrl }`; nếu đang cài trả `409 { code: 'install_in_progress', jobId }`; nếu hợp lệ tạo job và trả `202 { jobId, driver, packageName }`.
- **`GET /admin/clis/jobs/:jobId/stream`** — SSE (`text/event-stream`): phát lại các dòng trong ring buffer rồi stream realtime các event `log` (`{ stream: 'stdout' | 'stderr', line, ts }`), `status` (`running` | `succeeded` | `failed` | `cancelled`), và `done` (`{ ok, exitCode, cli }`).
- **`POST /admin/clis/jobs/:jobId/cancel`** — Kích hoạt `AbortController` kill cây tiến trình cài đặt.

---

## 3. Multi-Account Profile Isolation, Interactive Login & Quota Rotation

### 3.1 Lưu trữ Metadata Tài khoản (`src/accounts/store.ts`)
- Thư mục mặc định: `CLI_BRIDGE_PROFILES_DIR` (mặc định `<cli-bridge-root>/data/cli-profiles` hoặc `./data/cli-profiles`).
- File metadata: `<profilesDir>/accounts.json` (ghi nguyên tử qua file tạm `.tmp` + `fs.rename` để tránh hỏng file khi crash; quyền `0600` trên POSIX).
- **Tuyệt đối không lưu password, API key hay OAuth token thô trong `accounts.json`.**
- Schema mỗi bản ghi `CliAccount`:
  ```ts
  export interface CliAccount {
    id: string;                     // nanoid (vd. acc_8f2a1c...)
    driver: DriverId;               // 'agy' | 'claude' | 'gemini' | 'codex' | 'opencode'
    label: string;                  // ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$ (unique trong cùng driver)
    profileDir: string;             // <profilesDir>/<driver>/<id> (kiểm tra chống path traversal)
    status: 'pending' | 'authenticated' | 'expired' | 'error';
    isActive: boolean;
    cooldownUntil: number | null;   // epoch ms (lưu RAM + sync ra metadata khi cần)
    consecutiveErrors: number;
    lastErrorCode: string | null;
    lastUsedAt: number | null;
    createdAt: number;
    updatedAt: number;
  }
  ```

### 3.2 Chiến lược cô lập Profile theo từng CLI (`src/accounts/profile-env.ts`)
Khi chạy bất kỳ lệnh nào (`login`, `status`, `chat`) gắn với 1 `CliAccount`, `cli-bridge` tạo thư mục `profileDir` (nếu chưa có) và bơm tập biến môi trường cô lập đè lên môi trường sạch của subprocess (vẫn giữ `PATH`, `SYSTEMROOT`, `TEMP`, `TMP`, biến proxy; vẫn lọc bỏ `CLI_BRIDGE_API_KEY`, `ADMIN_MASTER_KEY`, `ENCRYPTION_MASTER_KEY`):

| Driver | Biến môi trường cô lập Profile | Ghi chú & Kiểm chứng thực tế |
|---|---|---|
| **`claude`** | `CLAUDE_CONFIG_DIR=<profileDir>` | Claude Code hỗ trợ chính thức biến `CLAUDE_CONFIG_DIR` cho auth/config tách biệt |
| **`codex`** | `CODEX_HOME=<profileDir>` | Codex CLI hỗ trợ chính thức `CODEX_HOME` |
| **`gemini`** | `HOME=<profileDir>`, `USERPROFILE=<profileDir>`, `XDG_CONFIG_HOME=<profileDir>/.config`, `GEMINI_CLI_HOME=<profileDir>` | Đảm bảo tách cả `.gemini` trên POSIX lẫn Windows |
| **`opencode`** | `XDG_CONFIG_HOME=<profileDir>/config`, `XDG_DATA_HOME=<profileDir>/data`, `XDG_STATE_HOME=<profileDir>/state` | OpenCode lưu `auth.json` và config theo chuẩn XDG |
| **`agy`** | `HOME=<profileDir>`, `USERPROFILE=<profileDir>`, `APPDATA=<profileDir>/AppData/Roaming`, `LOCALAPPDATA=<profileDir>/AppData/Local` | **Lưu ý kỹ thuật Windows:** Đánh dấu `multiAccountSupport: 'single-or-isolated'`. Nếu `agy.exe` trên Windows lưu token theo `APPDATA` thì chạy được nhiều tài khoản độc lập hoàn toàn; nếu `agy.exe` ghi đè chung 1 entry cố định trong Windows Credential Manager thì không làm hỏng tính năng — vẫn chạy mượt tối thiểu 1 tài khoản + UI hiển thị ghi chú rõ giới hạn Credential Manager cho `agy`. |

### 3.3 Luồng Interactive Login Session qua Web UI (`src/accounts/login-session.ts`)
- **Lệnh Login & Status Probe theo từng CLI** (cho phép ghi đè `extraLoginArgs` trong `cli-bridge.yaml`):
  - **`agy`**:
    - Login: `['login', '--no-browser']` *(đã xác minh từ `agy login --help`: in URL đăng nhập và đọc authorization code từ `stdin`)*.
    - Status probe: `['login', '--status']` *(exit `0` → `authenticated`, exit `1` → `pending`/`expired`)*.
  - **`claude`**: Login `['auth', 'login']` (status probe: `['auth', 'status']`, fallback kiểm tra file config trong `profileDir`).
  - **`codex`**: Login `['login', '--device-auth']` (status probe: `['login', 'status']`).
  - **`gemini`**: Login qua CLI chạy trong `profileDir` với `NO_BROWSER=true` / stdin sẵn sàng nhận auth code (cho phép override args trong YAML vì cờ auth của Gemini CLI có thể thay đổi giữa các phiên bản).
  - **`opencode`**: Login `['auth', 'login']` (status probe kiểm tra `auth.json` trong `XDG_DATA_HOME/opencode/`).
- **Trích xuất thông tin hỗ trợ UI tự động từ stream output:**
  - Regex `authUrl`: bắt URL `https://[^\s"'<>)\]]+` (bỏ dấu câu thừa cuối dòng) → phát SSE event `auth_url: { url }` để UI hiện nút **"Mở trang đăng nhập"** nổi bật.
  - Regex `deviceCode`: bắt mã device auth (vd. `ABCD-1234` cạnh từ khóa `code`/`enter`) → phát SSE event `device_code: { code }` để UI hiện nút Copy nhanh.
  - Regex `inputPrompt`: phát hiện dòng nhắc nhập mã (`paste`, `enter code`, `authorization code`, `verification code`) → phát SSE event `awaiting_input: { prompt }` để UI làm nổi bật ô dán mã.
- **Bảo mật phiên Login:**
  - Tối đa 1 phiên login đang chạy cho mỗi account (`409` nếu đã có), hard timeout **5 phút** (`300_000 ms`), chạy trong `cwd: isolatedEmptyDir`, kill sạch cây tiến trình khi hủy/timeout.
  - `POST /admin/accounts/:id/login/:sessionId/input` ghi `input.trim() + '\n'` vào `child.stdin` và **tuyệt đối không log lại hay phát ngược giá trị mã xác thực** qua SSE/server log (chỉ phát sự kiện `input_sent: { ok: true }`).
  - Khi tiến trình login thoát với `exitCode === 0`: tự chạy status probe (nếu driver có) hoặc cập nhật `account.status = 'authenticated'`, xóa cooldown cũ và phát SSE `done`.

### 3.4 Endpoints quản lý Tài khoản trên `cli-bridge` (Bearer `CLI_BRIDGE_API_KEY`)
- `GET /admin/accounts?driver=` — Liệt kê tài khoản kèm trạng thái `status`, `isActive`, `health` (`healthy` | `cooldown` + `cooldownRemainingSec`), `lastUsedAt`.
- `POST /admin/accounts` — Body `{ driver, label }`. Validate `label` (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$`), tạo `profileDir` rỗng, lưu `status: 'pending'`.
- `PATCH /admin/accounts/:id` — Đổi `label` hoặc bật/tắt `isActive`.
- `DELETE /admin/accounts/:id` — Hủy login session đang mở (nếu có), xóa bản ghi khỏi `accounts.json`, xóa đệ quy `profileDir` (sau khi xác minh `path.resolve(profileDir)` nằm gọn bên trong `profilesDir`).
- `POST /admin/accounts/:id/login/start` — Khởi chạy phiên login, trả `202 { sessionId, expiresAt }`.
- `GET /admin/accounts/:id/login/:sessionId/stream` — SSE stream (`log`, `auth_url`, `device_code`, `awaiting_input`, `input_sent`, `done`, `error`).
- `POST /admin/accounts/:id/login/:sessionId/input` — Body `{ input: string }` → bơm auth code vào `stdin` phiên đang mở.
- `POST /admin/accounts/:id/login/:sessionId/cancel` — Hủy phiên login.
- `POST /admin/accounts/:id/status` — Chạy status probe (`agy login --status`, v.v.) và cập nhật trạng thái thực tế vào `accounts.json`.

### 3.5 Account Pool & Quota Rotation trong `/v1/chat/completions` (`src/accounts/pool.ts`)
- **Mở rộng cú pháp `model` (tương thích ngược 100% với v1.2):**
  1. **Chế độ Auto-Rotation (mặc định):** `<driver>` hoặc `<driver>/<model>` (vd. `agy`, `claude/sonnet`, `opencode/anthropic/claude-sonnet-4-5`).
     - Nếu driver có ≥ 1 tài khoản trong `accounts.json`: chọn tài khoản có `isActive === true && status === 'authenticated'` đang không trong cooldown theo **Round-Robin**. Nếu có tài khoản đã cấu hình nhưng tất cả đang `pending`/`expired` hoặc đang cooldown → trả `503` / `429` rõ ràng (không tự ý rơi về tài khoản hệ thống gây nhầm billing).
     - Nếu driver có **0 tài khoản** trong `accounts.json`: tự động dùng **System Default Profile** của máy host giống hệt v1.2.
  2. **Chế độ Pinned Account (gọi đích danh):** `<driver>@<account-label>` hoặc `<driver>@<account-label>/<model>` (vd. `claude@acc2/sonnet`, `agy@work`).
     - Chạy đúng tài khoản có `label` đó, không tự xoay sang tài khoản khác; trả `404` nếu không tồn tại hoặc `503` nếu chưa đăng nhập/bị tắt.
- **Quy tắc xoay vòng First-Byte (BẮT BUỘC):**
  - Mọi xoay vòng chỉ diễn ra **trước khi gửi byte SSE / response đầu tiên** về client:
    - Nếu subprocess trả lỗi **rate-limit / quota** (`429`, stderr chứa `rate limit`, `quota`, `too many requests`, `429`, `usage limit`): đặt cooldown cho account hiện tại (**60 giây**, tăng gấp đôi nếu lỗi liên tiếp tối đa **15 phút**), sau đó lập tức thử account `healthy` kế tiếp của cùng driver.
    - Nếu subprocess trả lỗi **auth hết hạn** (`401`, stderr chứa `not logged in`, `unauthenticated`, `unauthorized`, `token expired`, `login required`): đánh dấu `account.status = 'expired'` trong store, rồi thử account `healthy` kế tiếp.
    - Nếu đã thử hết các account khả dụng mà đều lỗi → trả `429` (nếu có ít nhất 1 lỗi quota) hoặc `503` để **`ai-gateway` có thể tiếp tục fallback sang Official API provider** trong cùng Model Alias!
  - Nếu lỗi xảy ra **sau khi đã gửi byte đầu tiên** của SSE stream: **không** xoay tài khoản; phát SSE error sạch và đóng stream.
- **Response Headers quan sát:** `X-Cli-Bridge-Driver`, `X-Cli-Bridge-Account` (label hoặc `system-default`), `X-Cli-Bridge-Rotations` (số lần xoay tài khoản thành công).

---

## 4. Thin Admin Proxy ở `ai-gateway` & Web UI Tab `CLI Accounts`

### 4.1 Thin Admin Proxy (`src/routes/admin-cli-bridge.ts`)
- Gắn dưới `/admin/cli-bridge/*` và đi qua **đúng Admin Auth + CSRF middleware** hiện có của `ai-gateway` (cookie `HttpOnly; SameSite=Strict` + `X-Requested-With: fetch` cho Web UI; `Authorization: Bearer <ADMIN_MASTER_KEY>` cho CLI/script).
- **Cơ chế phân giải URL & Key của `cli-bridge`:**
  1. Ưu tiên biến môi trường `CLI_BRIDGE_URL` (cùng `CLI_BRIDGE_API_KEY` nếu đặt).
  2. Nếu không đặt env: đọc provider `host-cli-bridge` hiện hành từ `GatewayRuntime` (bỏ hậu tố `/v1` ở `baseUrl` để ra gốc `http://127.0.0.1:8790` hoặc `http://host.docker.internal:8790`, và lấy credential active tương ứng từ `KeyPool` nếu có).
  3. Mặc định cuối cùng: `http://127.0.0.1:8790`.
- **Whitelist đường dẫn proxy (chống SSRF / path traversal):** Chỉ cho phép forward các tuyến:
  - `GET /admin/cli-bridge/healthz` → `GET /healthz`
  - `GET /admin/cli-bridge/clis` → `GET /admin/clis`
  - `POST /admin/cli-bridge/clis/refresh` → `POST /admin/clis/refresh`
  - `POST /admin/cli-bridge/clis/:driver/install` → `POST /admin/clis/:driver/install`
  - `GET /admin/cli-bridge/clis/jobs/:jobId/stream` → `GET /admin/clis/jobs/:jobId/stream` (SSE passthrough + nối `c.req.raw.signal`)
  - `POST /admin/cli-bridge/clis/jobs/:jobId/cancel` → `POST /admin/clis/jobs/:jobId/cancel`
  - `GET/POST /admin/cli-bridge/accounts` và `PATCH/DELETE /admin/cli-bridge/accounts/:id`
  - `POST /admin/cli-bridge/accounts/:id/status`
  - `POST /admin/cli-bridge/accounts/:id/login/start`
  - `GET /admin/cli-bridge/accounts/:id/login/:sessionId/stream` (SSE passthrough + nối `c.req.raw.signal`)
  - `POST /admin/cli-bridge/accounts/:id/login/:sessionId/input`
  - `POST /admin/cli-bridge/accounts/:id/login/:sessionId/cancel`
- **Xử lý khi `cli-bridge` chưa chạy:** Bắt lỗi kết nối (`ECONNREFUSED`, timeout) và trả `503`:
  ```json
  {
    "error": {
      "code": "cli_bridge_offline",
      "message": "Host CLI Bridge is not reachable.",
      "targetUrl": "http://127.0.0.1:8790",
      "hint": "Run `pnpm dev:bridge` on the host machine."
    }
  }
  ```

### 4.2 Web UI Tab `CLI Accounts` (`web/src/pages/CliAccountsPage.tsx`)
Áp dụng đúng 2 skill đã cài (**`frontend-design`** + **`vercel-react-best-practices`**), đồng bộ hệ thống giao diện với 5 trang v1.1:
- **Trạng thái Offline Banner:** Nếu `/admin/cli-bridge/clis` trả `cli_bridge_offline`, hiển thị card hướng dẫn gọn rõ ràng (địa chỉ đang thử kết nối, lệnh `pnpm dev:bridge` có nút Copy, nút **Thử kết nối lại**).
- **Khu vực 1 — 5 Thẻ CLI (`agy`, `claude`, `gemini`, `codex`, `opencode`):**
  - Hiển thị tên, badge **Installed** (kèm version) hoặc **Missing**, số account `healthy / total`, gợi ý chuỗi model (vd. `agy`, `claude/sonnet`) có nút Copy nhanh để dán vào Model Aliases / Playground.
  - Với `claude`, `gemini`, `codex`, `opencode`: nút **Install** (khi missing) hoặc **Update** (khi đã cài) → mở **Install Log Drawer** stream SSE realtime + nút Cancel; cài xong tự cập nhật badge & version.
  - Với `agy`: nút **Hướng dẫn cài** (khi missing) hoặc trạng thái sẵn sàng (khi detected) vì không cài qua npm.
  - Nút **Refresh All** ở header để quét lại binary trên máy host.
- **Khu vực 2 — Quản lý Đa tài khoản (Multi-Account List):**
  - Bộ lọc theo CLI + nút **+ Add Account** (modal chọn CLI + nhập `label`, vd. `personal`, `work-2`).
  - Mỗi dòng tài khoản hiển thị: `Label`, `Driver`, cú pháp gọi đích danh (`<driver>@<label>`), badge Auth (`Authenticated` / `Pending` / `Expired` / `Error`), badge Pool Health (`Healthy` / đếm ngược `Cooldown Xs`), công tắc **Bật/Tắt**, và cụm hành động:
    1. **Login / Re-login** → mở **Interactive Login Modal**:
       - Khung terminal log live (SSE).
       - Khi bắt được `authUrl`: hiện nút chính nổi bật **"Mở trang đăng nhập"** (`target="_blank" rel="noopener noreferrer"`).
       - Khi bắt được `deviceCode`: hiện hộp mã lớn + nút Copy.
       - Ô **Dán Authorization Code** + nút **Gửi mã** (chủ yếu cho `agy login --no-browser` và CLI hỏi nhập code qua `stdin`), xóa trắng ngay sau khi gửi.
       - Tự cập nhật thành công khi phiên kết thúc, có nút Hủy phiên.
    2. **Check Status** → gọi `/status` cập nhật trạng thái thực tế.
    3. **Delete** → ConfirmDialog xác nhận xóa tài khoản và dọn `profileDir`.

---

## 5. Chiến lược Kiểm thử, Acceptance Criteria & Lộ trình 2 PR

### 5.1 Kiểm thử bằng Fake CLI & Fake npm (Vitest — không cần mạng hay cài thật đủ 5 CLI)
- Mở rộng `packages/cli-bridge/tests/fixtures/`:
  - `fake-npm-cli.mjs`: giả lập `npm-cli.js` ghi tạo 1 binary giả trong `<toolsDir>/node_modules/.bin`, in progress log nhiều dòng, hỗ trợ kịch bản thành công, lỗi exit 1, và hang để test Cancel/Abort.
  - Mở rộng `fake-cli.mjs`: hỗ trợ các lệnh con `login --no-browser` (in URL + chờ đọc auth code từ stdin + ghi file marker vào `profileDir`), `login --status` (kiểm tra marker trong `profileDir`), trả `429` theo từng `profileDir` để test xoay vòng tài khoản, và trả `401`/expired để test đánh dấu `expired` + xoay sang account 2.
- **Bộ test bắt buộc đạt xanh:**
  1. Installer whitelist: từ chối driver ngoài danh sách / `agy` (`400`), ngăn 2 job song song cùng driver (`409`), cài bằng `node.exe <fake-npm-cli.mjs>` với `shell: false`, SSE stream đủ log + auto-refresh registry, cancel kill sạch tiến trình.
  2. Account CRUD & Path Safety: tạo/sửa/xóa account, kiểm chứng xóa `profileDir` sạch và chặn path traversal, `accounts.json` không chứa secret.
  3. Interactive Login Flow: start → SSE phát đúng `auth_url` & `device_code` → POST `/input` gửi code qua stdin (không echo code ra SSE/log) → exit 0 cập nhật `authenticated` → `/status` xác nhận xanh.
  4. Account Pool & Rotation: 2 account cùng driver xoay vòng Round-Robin; Account 1 trả `429` trước first-byte → đặt cooldown & tự xoay sang Account 2 thành công (`X-Cli-Bridge-Rotations: 1`); Account 1 trả `401` → đánh dấu `expired` & xoay sang Account 2; gọi đích danh `<driver>@<label>` không xoay; 0 account → fallback System Default Profile; lỗi sau first-byte → không xoay.
  5. `ai-gateway` Admin Proxy: chặn unauthenticated (`401`), chặn cookie mutate thiếu `X-Requested-With` (`403`), chặn đường dẫn ngoài whitelist (`404`), trả `503 cli_bridge_offline` khi bridge tắt, forward SSE streaming + hủy `AbortSignal` sạch.

### 5.2 Tiêu chí hoàn thành v1.3 (Acceptance Criteria)
1. Core `src/` của `ai-gateway` giữ nguyên kỷ luật: **0 lệnh `spawn`/`exec`**; chỉ có thin HTTP proxy `/admin/cli-bridge/*`.
2. Trên máy Windows của chủ sở hữu: chạy `pnpm dev` + `pnpm dev:bridge`, mở `/ui` → vào tab **CLI Accounts** thấy đúng trạng thái hiện tại (`agy`, `opencode` detected; các CLI còn lại missing), cài thử 1 CLI npm không dính lỗi `npm.ps1` hay UAC và nhận diện ngay sau khi cài xong.
3. Tạo mới 1 account, bấm **Login** trên Web UI → nhận link đăng nhập + gửi auth code qua modal thành công (đặc biệt xác minh mượt luồng `agy login --no-browser` + `agy login --status`).
4. Khi 2 account đều `authenticated`: request gửi qua `ai-gateway` xoay vòng giữa 2 account; khi 1 account bị `429`/cooldown thì tự chuyển sang account còn lại không làm gián đoạn client.
5. Toàn bộ `pnpm typecheck`, `pnpm lint`, `pnpm test` (root + `web` + `packages/cli-bridge`), `pnpm build` đều xanh 100%, kèm dọn gọn 6 Nit còn lại từ PR 8.

### 5.3 Lộ trình chia 2 PR gọn gàng cho Builder
- **PR 9 — Backend CLI Installer, Multi-Account Profile Pool & Admin Proxy:**
  - Dọn gọn 6 Nit nhỏ từ PR 8 trong `packages/cli-bridge`.
  - Cài đặt `src/installer/` (whitelist 5 CLI, `node.exe <npm-cli.js>` prefix cục bộ, job manager + SSE log stream + cancel + auto-refresh).
  - Cài đặt `src/accounts/` (`accounts.json` atomic store, profile env isolator cho 5 CLI, interactive login session manager + URL/code extractor + stdin input + status probe, Round-Robin Account Pool + first-byte rotation & cooldown + cú pháp `<driver>@<label>`).
  - Bổ sung thin Admin Proxy `src/routes/admin-cli-bridge.ts` vào `ai-gateway` + cập nhật `docs/spec-v1.3.md`.
  - Bộ unit & integration tests đầy đủ bằng `fake-npm-cli.mjs` và `fake-cli.mjs`.
- **PR 10 — Web UI `CLI Accounts` Page & README v1.3:**
  - Áp dụng `frontend-design` + `vercel-react-best-practices` dựng `web/src/pages/CliAccountsPage.tsx`, tích hợp sidebar, API/SSE client trong `web/src/lib/api.ts`, Install Log Drawer, Interactive Login Modal (nút mở link + device code + ô dán auth code), và trạng thái Offline Banner.
  - Cập nhật `README.md` (hướng dẫn cài CLI qua Web UI, thêm nhiều tài khoản, cú pháp pinned `<driver>@<label>`, lưu ý `agy` Credential Manager trên Windows).
  - Kiểm chứng trực quan đầy đủ bằng Orca browser + toàn bộ lệnh `typecheck`, `lint`, `test`, `build`.
