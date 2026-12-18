# wm — Trình quản lý nhiều tài khoản Cloudflare cho Wrangler

Mỗi dự án được **gắn** với một hồ sơ Cloudflare và `account_id` riêng. Khi chạy Wrangler qua `wm` (CLI) hoặc **WM Manager** (giao diện desktop), công cụ tự nạp đúng tài khoản của dự án đó — không cần đăng xuất/đăng nhập qua lại và có chốt chặn chống deploy nhầm tài khoản.

- **Không phụ thuộc gói ngoài** (Node.js thuần, ESM).
- Tương thích mọi phiên bản **Wrangler 3 & 4** nhờ tách đăng nhập bằng `XDG_CONFIG_HOME` và `CLOUDFLARE_ACCOUNT_ID`.
- Có cả **CLI (`wm`)** lẫn **giao diện desktop (`wm ui` / `wm-ui.vbs`)** trên Windows.

## Khái niệm

- **Hồ sơ (Profile):** một lần đăng nhập Cloudflare (OAuth qua trình duyệt, hoặc API Token). Mỗi hồ sơ có thư mục cấu hình riêng trong `data/profiles/<tên>`, nên các tài khoản không ghi đè lên nhau.
- **Gắn dự án (Link):** ánh xạ `<thư mục dự án> → <hồ sơ> + <account_id>`. Gắn ở thư mục cha sẽ tự động áp dụng cho mọi thư mục con bên trong (ví dụ một thư mục monorepo chứa nhiều Worker).

## Cài đặt nhanh

1. Clone repo này về máy (cần Node.js 18+):
   ```powershell
   git clone https://github.com/NovWyatt/wm.git
   ```
2. Thêm thư mục `wm` vào biến môi trường `PATH` của người dùng để gõ `wm` ở bất kỳ đâu (hoặc gọi trực tiếp `node wm.mjs`).
3. (Tuỳ chọn) Cài một bản Wrangler dự phòng để dùng cho các dự án không có `node_modules/wrangler`:
   ```powershell
   npm install --prefix .\data\wrangler-cli wrangler@latest
   ```
   Hoặc chỉ định bản Wrangler có sẵn qua biến môi trường `WM_WRANGLER` (hoặc trường `fallbackWrangler` trong `data/registry.json`).

## Dùng hằng ngày (CLI)

```powershell
cd C:\Projects\my-worker
wm                      # xem thư mục này đang gắn tài khoản nào
wm w deploy             # = wrangler deploy bằng đúng tài khoản đã gắn
wm w tail               # xem log realtime
wm w deploy --dry-run   # kiểm tra đóng gói trước khi deploy
wm run npm run deploy   # chạy script npm có gọi wrangler bên trong
wm -C C:\Projects\app w whoami
```

Mỗi lần chạy, `wm` in một dòng `[wm] hồ sơ · email · account · phiên bản wrangler` trước khi thực thi.

## Thêm tài khoản và gắn dự án

```powershell
# 1. Thêm hồ sơ (OAuth được khuyên dùng cho hằng ngày vì tự đủ mọi quyền wrangler)
wm add personal                   # mở trình duyệt để đăng nhập Cloudflare
wm add work --no-browser          # in link: mở ở cửa sổ ẩn danh nếu trình duyệt đang login tài khoản khác
wm add ci --token                 # dùng API token: dán token vào file token.env, rồi chạy wm refresh ci
wm import legacy <thư mục>        # dùng chung thư mục XDG_CONFIG_HOME có sẵn .wrangler (không sao chép token)

# 2. Gắn & khoá dự án
wm link personal --dir C:\Projects\my-worker
wm pin --dir C:\Projects\my-worker  # ghi account_id vào wrangler.jsonc/toml
wm projects                         # quét các thư mục dự án, phát hiện chưa gắn / lệch tài khoản
wm unlink --dir C:\Projects\my-worker
```

### Nên dùng OAuth hay API Token?

- **OAuth (khuyên dùng hằng ngày):** chỉ đăng nhập 1 lần qua trình duyệt là đủ toàn bộ quyền cho Workers, D1, KV, R2, Pages, Queues, secrets… không phải chọn quyền thủ công.
- **API Token:** phù hợp cho CI/tự động hoá hoặc khi bạn muốn tránh hết hạn phiên OAuth. Tạo token tại Cloudflare Dashboard với template **Edit Cloudflare Workers** (thêm quyền D1/KV/R2/Pages/Queues nếu cần).
- **Gắn / gỡ / pin dự án:** thao tác hoàn toàn cục bộ trên `data/registry.json`, không cần token.

## Giao diện desktop (`WM Manager`)

```powershell
wm ui
```

Trên Windows, bạn cũng có thể chạy [wm-ui.vbs](wm-ui.vbs) (chạy ẩn, không hiện cửa sổ console) hoặc tạo shortcut trỏ tới `wscript.exe "<đường dẫn>\wm-ui.vbs"` kèm icon [assets/wm.ico](assets/wm.ico).

Tính năng của **WM Manager**:
- Mở cửa sổ ứng dụng riêng bằng Microsoft Edge (`--app`) trên `127.0.0.1` với token phiên ngẫu nhiên mỗi lần chạy và tự tắt sau khi đóng cửa sổ.
- Quét và hiển thị tất cả dự án theo trạng thái: **Đã gắn**, **Chưa gắn**, **Lệch account**, **Mất thư mục**.
- Chọn thư mục dự án bằng hộp thoại Windows chuẩn để **Gắn / Đổi / Gỡ / Pin `account_id`**.
- Chạy nhanh `wm w deploy --dry-run`, mở PowerShell ngay tại dự án với `wm` sẵn sàng, mở thư mục Explorer.
- Quản lý hồ sơ Cloudflare (OAuth, OAuth ẩn danh, dán API Token trực tiếp, Import, Kiểm tra/Refresh, Đặt mặc định).
- Tùy chọn hiển thị nút liên kết nhanh tới dashboard theo dõi tài khoản bằng cách đặt `WM_DASHBOARD_URL` hoặc trường `dashboardUrl` trong `data/registry.json`.

## Chốt chặn an toàn

- Thư mục chưa gắn → `wm w` từ chối chạy (trừ khi bạn chủ động đặt mặc định bằng `wm use <hồ sơ>`).
- `account_id` trong `wrangler.jsonc/json/toml` khác với account đã gắn → dừng ngay và báo **LỆCH TÀI KHOẢN**.
- `wm link` từ chối gắn account mà hồ sơ đó không có quyền truy cập.
- `wm pin` ghi cứng `account_id` vào file config dự án để lỡ chạy `wrangler deploy` trần bằng tài khoản khác cũng bị Cloudflare từ chối.

## Biến môi trường

| Biến | Tác dụng |
|---|---|
| `WM_HOME` | Đổi thư mục lưu dữ liệu (mặc định: `./data`). |
| `WM_WRANGLER` | Đường dẫn tới `wrangler/bin/wrangler.js` dự phòng. |
| `WM_DASHBOARD_URL` | URL nút mở nhanh dashboard Cloudflare trong **WM Manager** (tuỳ chọn). |

## Ghi chú kỹ thuật & Bảo mật

- Toàn bộ registry và phiên đăng nhập nằm trong `data/` (đã chặn trong `.gitignore`). Xem thêm [SECURITY.md](SECURITY.md).
- Trên Windows, tránh lưu phiên đăng nhập trong `%APPDATA%` nếu dùng song song các ứng dụng đóng gói MSIX (do ảo hoá `AppData`), nên `wm` lưu riêng trong `data/profiles/` qua `XDG_CONFIG_HOME`.

## Giấy phép

[MIT](LICENSE)
