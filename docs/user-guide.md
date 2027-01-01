# Hướng dẫn sử dụng Unified AI Provider (`ai-gateway`)

Tài liệu hướng dẫn từng bước, kèm ảnh màn hình thực tế từ Web UI, giúp bạn thiết lập và sử dụng **Unified AI Provider (`ai-gateway`)** chỉ trong vài phút — từ đăng nhập lần đầu, thêm API Key / tài khoản CLI Pro, cấu hình Fallback tự động cho đến kết nối vào OpenCode, Codex CLI, GitHub Copilot (VS Code), Claude Code, Cursor hay Cline.

> **Chưa cài đặt gateway?** Xem nhanh phần **[3-Minute Quick Start](../README.md#3-minute-quick-start)** hoặc hướng dẫn cài đặt đầy đủ cho Windows, Linux & Docker tại **[Getting Started](./getting-started.md)**.

---

## Mục lục

1. [Tổng quan giao diện & Đăng nhập lần đầu](#1-tổng-quan-giao-diện--đăng-nhập-lần-đầu)
2. [Thêm Provider & API Key](#2-thêm-provider--api-key)
3. [Cài đặt & Đăng nhập CLI Accounts 1-click (dùng gói Pro)](#3-cài-đặt--đăng-nhập-cli-accounts-1-click-dùng-gói-pro)
4. [Tạo Model Alias, chọn 3 dropdown CLI/Account/Model & Xếp tầng Fallback](#4-tạo-model-alias-chọn-3-dropdown-cliaccountmodel--xếp-tầng-fallback)
5. [Tạo Virtual Key & Kết nối vào ứng dụng](#5-tạo-virtual-key--kết-nối-vào-ứng-dụng)
6. [Test trực tiếp trên Chat Playground & Theo dõi Request Logs](#6-test-trực-tiếp-trên-chat-playground--theo-dõi-request-logs)
7. [Xử lý nhanh các lỗi thường gặp (Troubleshooting)](#7-xử-lý-nhanh-các-lỗi-thường-gặp-troubleshooting)

---

## 1. Tổng quan giao diện & Đăng nhập lần đầu

Sau khi khởi chạy `ai-gateway`, mở trình duyệt và truy cập:

```text
http://127.0.0.1:8787/ui/
```

*(Truy cập `http://127.0.0.1:8787/` sẽ tự động chuyển hướng sang `/ui/`.)*

### 1.1 Đăng nhập bằng `ADMIN_MASTER_KEY`

1. Mở file `.env` trong thư mục chạy gateway và copy giá trị `ADMIN_MASTER_KEY` (tối thiểu 32 ký tự).
2. Dán vào ô **Admin master key** rồi bấm **Sign in**.
3. Phiên đăng nhập được lưu bằng **HttpOnly cookie** (`SameSite=Strict`, hiệu lực 12 giờ) — khóa quản trị **không bao giờ** bị lưu vào `localStorage` hay `sessionStorage` của trình duyệt.

![Màn hình đăng nhập Web UI](./assets/screenshots/01-login.png)

### 1.2 Làm quen với Dashboard Overview

Sau khi đăng nhập, bạn sẽ vào trang **Overview** — bảng điều khiển tổng quan theo thời gian thực:

- **Menu bên trái** gồm 6 màn hình chính: **Overview**, **Virtual keys**, **Providers**, **CLI Accounts**, **Request logs**, và **Playground**.
- **Bộ lọc nhanh** ở góc trên phải: chuyển cửa sổ thời gian (`24h`, `7d`, `30d`), lọc theo từng **Virtual key** hoặc **Provider**, và bấm **Refresh**.
- **4 thẻ chỉ số chính**: tổng số request (kèm tỷ lệ thành công/lỗi), tổng token (`In / Out / Cache`), chi phí ước tính (`Estimated cost`), và độ trễ trung bình + thời gian ra token đầu tiên (`TTFT` + tỷ lệ `Fallback`).
- **Biểu đồ trực quan**: xem xu hướng chi phí/token theo ngày (**Usage over time**) và phân bổ theo từng model hoặc từng ứng dụng (**Spend and token breakdown**).

![Dashboard Overview với biểu đồ usage và chi phí](./assets/screenshots/02-overview.png)

---

## 2. Thêm Provider & API Key

Vào mục **Providers** trên menu bên trái. Trang **Providers and routing** có 3 tab chính:

1. **Providers**: danh sách nhà cung cấp upstream (OpenAI, Anthropic, Gemini, OpenRouter, Ollama, Host CLI Bridge...).
2. **Upstream keys**: quản lý API key đã mã hóa AES-256-GCM cho từng provider.
3. **Model aliases**: định nghĩa tên gọi chung (alias) và chuỗi Fallback tự động.

### 2.1 Thêm Provider (Preset 1-click hoặc Custom)

- **Cách nhanh nhất — Add from preset**: bấm **Add from preset**, chọn sẵn **OpenAI**, **Anthropic**, **Google Gemini**, **OpenRouter**, **OpenCode Zen / Go**, **Ollama**, hoặc **Host CLI Bridge**. Base URL, kiểu giao thức và timeout mặc định sẽ được điền tự động.
- **Tự khai báo — Custom provider**: bấm **Custom provider** khi bạn muốn trỏ tới proxy nội bộ, gateway khác hoặc một server OpenAI-compatible tự host. Bạn có thể tùy chỉnh `timeoutMs` (ví dụ `60000` ms cho API thường, `120000` ms cho model suy luận lâu hoặc CLI Bridge).

### 2.2 Thêm & Kiểm tra API Key (0-token probe)

1. Chuyển sang tab **Upstream keys** → bấm **Add key**.
2. Chọn **Provider**, đặt tên gợi nhớ (label) và dán API key thật. Key được mã hóa **AES-256-GCM** trước khi lưu vào SQLite và chỉ hiển thị dạng ẩn (`sk-...`) trên giao diện.
3. Bấm **Test** để chạy kiểm tra kết nối **0-token** (không tốn phí suy luận) nhằm xác nhận key hoạt động tốt.
4. **Mẹo xoay vòng nhiều key**: bạn có thể thêm nhiều API key cho cùng 1 provider. Gateway sẽ tự động chia tải vòng tròn (**round-robin**) và tạm nghỉ (**cooldown**) key nào bị `429 Rate Limit` mà không làm gián đoạn ứng dụng của bạn.

---

## 3. Cài đặt & Đăng nhập CLI Accounts 1-click (dùng gói Pro)

Nếu bạn đang dùng sẵn các gói trả phí theo tháng như **Antigravity (`agy`)**, **Claude Code**, **Gemini CLI**, **OpenAI Codex CLI**, hoặc **OpenCode CLI**, bạn có thể gom tất cả về chung một API chuẩn OpenAI thông qua **Host CLI Bridge** (`http://127.0.0.1:8790`).

Vào mục **CLI Accounts** trên menu bên trái:

![Trang CLI Accounts — Cài đặt, đăng nhập 1-click và quản lý nhiều tài khoản](./assets/screenshots/04-cli-accounts.png)

### 3.1 Cài đặt & Đăng nhập chỉ với 1 cú click

1. Đảm bảo sidecar **Host CLI Bridge** đang chạy (ví dụ `corepack.cmd pnpm dev:bridge` trên Windows hoặc service `ai-gateway-cli-bridge` trên Linux).
2. Trên thẻ của từng CLI:
   - Nếu chưa cài: bấm **Install** (1-click tự động cài đặt).
   - Nếu đã cài: bạn có thể bấm **Update** khi có bản mới, bấm **Sign in** để đăng nhập tài khoản đầu tiên, hoặc **+ Add account** để thêm thêm tài khoản phụ.
3. Sau khi đăng nhập, tài khoản xuất hiện ở bảng **Accounts** bên dưới với trạng thái **Signed in** và công tắc **Enabled**.

### 3.2 Xoay vòng nhiều tài khoản khi hết quota (Multi-Account Pool)

- Bạn có thể đăng nhập nhiều tài khoản cho cùng 1 CLI (ví dụ `codex-1`, `codex-2`).
- Khi tài khoản đang chạy gặp giới hạn tốc độ (`429`) hoặc hết phiên (`401`), **Host CLI Bridge** tự động chuyển sang tài khoản khỏe mạnh tiếp theo trong pool.
- Ở bảng **Accounts**, bạn có các nút thao tác nhanh:
  - **Copy**: sao chép nhanh model ID (ví dụ `codex@codex-1` hoặc `agy@agy-1`).
  - **Use in alias**: nhảy thẳng sang trang tạo Model Alias và điền sẵn tài khoản đó.
  - **Check / Re-login**: kiểm tra trạng thái đăng nhập hoặc đăng nhập lại khi phiên hết hạn.

> **Lưu ý trên Windows với Antigravity (`agy`)**: giao diện sẽ hiển thị nhắc nhở giữ một tài khoản hoạt động tại mỗi thời điểm cho `agy` trên Windows.

---

## 4. Tạo Model Alias, chọn 3 dropdown CLI/Account/Model & Xếp tầng Fallback

**Model Alias** giúp ứng dụng của bạn chỉ cần gọi một cái tên ngắn gọn, cố định (ví dụ `smart`, `code`, `gpt-6.2-sol`, `gemini-4-neon-high`) còn phía sau gateway tự điều hướng sang đúng provider, tài khoản và dự phòng khi lỗi.

Vào **Providers → tab Model aliases → + Create alias** (hoặc bấm **Edit** trên một alias có sẵn):

![Cấu hình Model Alias với 3 dropdown CLI / Account / Model và chuỗi Fallback](./assets/screenshots/03-providers-routing.png)

### 4.1 Chọn mục tiêu CLI Bridge bằng 3 dropdown trực quan

Khi bạn chọn provider là **`host-cli-bridge`**, bạn không cần nhớ cú pháp đường dẫn phức tạp — chỉ cần chọn lần lượt **3 dropdown**:

1. **CLI**: chọn công cụ muốn dùng (`Antigravity (agy)`, `OpenAI Codex CLI (codex)`, `Claude Code (claude)`, `Gemini CLI (gemini)`, `OpenCode CLI (opencode)`).
2. **Account**: chọn `Auto rotate` (tự động xoay vòng mọi tài khoản đang bật) hoặc ghim đích danh một tài khoản (ví dụ `codex-1 (ready)`).
3. **Model**: chọn model có sẵn trong danh mục hoặc chọn `Custom model...` để nhập tên model cụ thể (ví dụ `gpt-6.2-sol`).

Gateway sẽ tự ghép ra đích chuẩn ở dòng **Target** (ví dụ `codex@codex-1/gpt-6.2-sol`). Nếu muốn gõ tay, bạn có thể bấm nút **`</> Raw input`**.

### 4.2 Xếp tầng Fallback tự động

1. Bấm **+ Add target** để thêm tầng dự phòng thứ 2, thứ 3...
2. Dùng mũi tên lên/xuống để sắp xếp thứ tự ưu tiên từ trên xuống dưới.
3. Ví dụ thực tế:
   - **Tầng 1**: `host-cli-bridge` → `codex@codex-1/gpt-6.2-sol` (ưu tiên dùng gói Pro).
   - **Tầng 2**: `openai` → `gpt-6.1-sol` (tự động dự phòng bằng API trả phí nếu tầng 1 bị `429` / `5xx` / timeout).
4. Bấm **Save changes**. Thay đổi có hiệu lực **ngay lập tức (zero-restart hot-reload)** mà vẫn giữ nguyên trạng thái cooldown của các key đang chạy.

> **An toàn luồng stream**: Gateway chỉ thực hiện fallback **trước khi byte phản hồi đầu tiên** được gửi về client, và không bao giờ fallback khi lỗi đến từ phía request (`400`/`413`/`422`).

---

## 5. Tạo Virtual Key & Kết nối vào ứng dụng

Không bao giờ đưa trực tiếp API key thật của OpenAI/Anthropic vào các công cụ lập trình. Thay vào đó, hãy cấp cho mỗi ứng dụng một **Virtual Key** riêng.

Vào mục **Virtual keys**:

![Quản lý Virtual Keys cho từng ứng dụng](./assets/screenshots/05-virtual-keys.png)

### 5.1 Tạo Virtual Key mới

1. Bấm **+ Create key** ở góc trên phải.
2. Đặt tên theo ứng dụng (ví dụ: `orca-opencode`, `codex-cli`, `vscode-copilot`, `claude-code`, `cursor`).
3. *(Tùy chọn)* Giới hạn danh sách model được phép dùng (**Allowed models**), giới hạn số request/phút (**RPM cap**), hoặc trần ngân sách tháng (**Budget cap**).
4. Bấm tạo và **copy ngay chuỗi `vkey_...`** — key plaintext chỉ hiển thị **đúng 1 lần duy nhất**. Trên bảng quản lý, hệ thống chỉ lưu mã băm **SHA-256** và hiển thị phần đầu rút gọn (ví dụ `vkey_PI_cLL_...`). Khi không dùng nữa, bấm **Revoke** để thu hồi ngay lập tức.

### 5.2 Kết nối vào các công cụ lập trình phổ biến

Xem hướng dẫn copy-paste đầy đủ (mỗi công cụ chỉ gồm **3 bước**: Tạo Virtual Key → Dán config → Test thử) tại **[Client Integration Guides (`docs/client-guides.md`)](./client-guides.md)**:

| Ứng dụng / Client | Endpoint sử dụng | Điểm nổi bật |
| :--- | :--- | :--- |
| **[OpenCode / Orca](./client-guides.md#1-opencode--orca)** | `/v1/responses` & `/v1/chat/completions` | Tách rõ Responses API (`gpt-6-luna`, `gpt-6.1-sol`) + Chat Completions + **v1.4 CLI Bridge `tool_calls`** (`tool_call: true`) |
| **[OpenAI Codex CLI](./client-guides.md#2-openai-codex-cli)** | `/v1/responses` | Khai báo nhanh trong `~/.codex/config.toml` với `wire_api = "responses"` |
| **[GitHub Copilot (VS Code)](./client-guides.md#3-github-copilot-trên-vs-code-byok)** | `/v1/chat/completions` | Dùng trực tiếp qua **Manage Models → OpenAI Compatible** (Bring Your Own Key) |
| **[Claude Code](./client-guides.md#4-claude-code-v1messages)** | `/v1/messages` | Hỗ trợ Fast-Path Pass-Through (prompt cache, extended thinking) & Cross-Provider SSE |
| **[Cursor](./client-guides.md#5-cursor)** | `/v1/chat/completions` | Override OpenAI Base URL, dùng mọi alias `smart`, `code`, `gpt-6-luna` |
| **[Cline & Roo Code](./client-guides.md#6-cline--roo-code-vs-code)** | `/v1/chat/completions` | Chọn provider `OpenAI Compatible` ngay trong cài đặt extension |
| **[Continue.dev](./client-guides.md#7-continuedev)** | `/v1/chat/completions` | Cấu hình `config.yaml` chuẩn OpenAI-compatible |
| **[OpenAI / Anthropic SDK & cURL](./client-guides.md#8-openai--anthropic-sdk-nodejs--python)** | Tất cả `/v1/*` | Code mẫu TypeScript, Python và cURL sẵn sàng chạy |

---

## 6. Test trực tiếp trên Chat Playground & Theo dõi Request Logs

### 6.1 Thử nghiệm model ngay trên Chat Playground

Trước khi đưa alias vào IDE, hãy vào **Playground** để kiểm tra nhanh:

![Chat Playground với Markdown và Temperature Default](./assets/screenshots/06-playground.png)

- Chọn **Model or alias** ở cột **Parameters** bên phải.
- Chọn giao thức test (**OpenAI** hoặc **Anthropic**).
- **Temperature**: mặc định là **`Default`** (không gửi trường `temperature` trong request — tránh lỗi trên các model reasoning như `gpt-6*`). Nếu cần chỉnh tay, bấm **Set**.
- Nội dung phản hồi được hiển thị dạng **Markdown** sạch đẹp, kèm thanh thông số ngay bên dưới mỗi câu trả lời: `Provider`, `Model`, `Fallbacks`, `TTFT`, `Total`, `Tokens (in/out)` và chi phí ước tính.

### 6.2 Giám sát lưu lượng & chi phí tại Request Logs

Vào **Request logs** để kiểm tra lịch sử gọi API từ mọi ứng dụng (`API`) và từ `Playground`:

![Request Logs — Theo dõi route, latency, token và chi phí](./assets/screenshots/07-request-logs.png)

- Lọc theo khoảng thời gian, Virtual Key, Provider, tên model/alias, trạng thái (`200`, `400`, `429`, `500`...) hoặc nguồn (`API` / `Playground`).
- Cột **Model route** cho thấy rõ client yêu cầu gì (`req:`) và gateway đã điều hướng tới đâu (`res:`), cùng số lần **Fallback**, số token (`in / out / cache`), độ trễ (`TTFT / Latency`) và chi phí (`Cost`).
- **Quyền riêng tư**: Request Logs chỉ lưu **metadata** — nội dung prompt, câu trả lời và API key **không bao giờ** bị lưu hay ghi vào log.

---

## 7. Xử lý nhanh các lỗi thường gặp (Troubleshooting)

| Triệu chứng / Lỗi | Nguyên nhân thường gặp | Cách xử lý nhanh |
| :--- | :--- | :--- |
| **Quên hoặc sai `ADMIN_MASTER_KEY`** | Nhập nhầm khoảng trắng hoặc quên key đã tạo | Mở file `.env` trên máy chủ, xem dòng `ADMIN_MASTER_KEY=...`. Nếu muốn đổi mới, sinh chuỗi 48 ký tự hex, cập nhật `.env` rồi khởi động lại gateway. |
| **Trang `CLI Accounts` báo không kết nối được Bridge** | Sidecar Host CLI Bridge (`:8790`) chưa chạy hoặc sai `CLI_BRIDGE_URL` | Chạy `corepack.cmd pnpm dev:bridge` (Windows) hoặc kiểm tra `systemctl --user status ai-gateway-cli-bridge` (Linux). Nếu gateway chạy trong Docker, đặt `CLI_BRIDGE_URL=http://host.docker.internal:8790`. |
| **`400 tools_not_supported` khi dùng CLI Bridge trong OpenCode** | Đang chạy bản CLI Bridge cũ (`<= v1.3`) hoặc tắt `toolCalling` | Cập nhật lên **v1.4+** (`corepack.cmd pnpm build`), đảm bảo `toolCalling.enabled: true` trong cấu hình CLI Bridge và bật `"tool_call": true` cho model trong `opencode.json`. |
| **`400 invalid_request_error` với model reasoning (`gpt-6*`)** | Gửi `temperature` không được model hỗ trợ hoặc gọi tools qua Chat Completions không phù hợp | Trên Playground để **Temperature = Default**. Với OpenCode/Codex CLI, ưu tiên dùng endpoint **`POST /v1/responses`** (`@ai-sdk/openai` hoặc `wire_api = "responses"`). |
| **`504 Gateway Timeout` khi prompt dài / suy luận lâu** | Timeout của Provider hoặc reverse proxy (Nginx/Caddy) quá ngắn | Vào **Providers → Edit** tăng `timeoutMs` lên `120000` (120 giây). Nếu đi qua Nginx/Caddy, kiểm tra cấu hình SSE không buffer trong [docs/linux-deploy.md](./linux-deploy.md). |
| **Liên tục gặp `401` hoặc `429` từ upstream** | API key hết hạn/hết tiền hoặc tài khoản CLI hết phiên/hết quota | Vào **Providers → Upstream keys** bấm **Test** để kiểm tra key, hoặc vào **CLI Accounts** bấm **Check / Re-login** và thêm tài khoản dự phòng thứ 2 để tự động xoay vòng. |

---

### Tài liệu liên quan

- **[Client Integration Guides (`docs/client-guides.md`)](./client-guides.md)** — Cấu hình copy-paste cho OpenCode, Codex CLI, GitHub Copilot (VS Code), Claude Code, Cursor, Cline/Roo Code, Continue.dev, SDK & cURL.
- **[Getting Started (`docs/getting-started.md`)](./getting-started.md)** — Cài đặt chi tiết trên Windows, Linux, Docker và bảng tham chiếu đầy đủ biến môi trường `.env`.
- **[Linux Deployment & Operations (`docs/linux-deploy.md`)](./linux-deploy.md)** — Triển khai production trên Linux VPS, `systemd`, Caddy/Nginx và SSH tunnel.
