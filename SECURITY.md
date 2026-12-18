# Chính sách Bảo mật & Quyền riêng tư (`wm`)

## 1. Dữ liệu nhạy cảm chỉ lưu cục bộ

Toàn bộ dữ liệu tài khoản của người dùng nằm trong thư mục `data/` (đã được chặn bởi `.gitignore`):

- `data/registry.json`: danh sách hồ sơ, đường dẫn dự án, thư mục quét và các tuỳ chọn cục bộ.
- `data/profiles/<tên>/.wrangler/config/default.toml`: phiên đăng nhập OAuth của Wrangler.
- `data/profiles/<tên>/token.env`: `CLOUDFLARE_API_TOKEN` (với hồ sơ dạng API token).
- `data/.ui-lock.json` & `data/.edge-app-profile/`: trạng thái chạy cục bộ của `WM Manager`.

**Không bao giờ commit thư mục `data/` lên Git.**

## 2. Không sao chép file `default.toml`

Cloudflare xoay vòng (rotate) refresh token của OAuth mỗi lần làm mới. Nếu hai thư mục cùng dùng chung bản sao của một file `default.toml`, lần làm mới của bên này sẽ làm hỏng phiên đăng nhập của bên kia. Khi cần dùng chung phiên đăng nhập có sẵn, hãy dùng `wm import <tên> <thư mục>` (trỏ trực tiếp, không sao chép) hoặc đăng nhập mới bằng `wm add <tên>`.

## 3. Bảo vệ giao diện cục bộ (`WM Manager`)

- Server chỉ lắng nghe trên loopback `127.0.0.1` với cổng ngẫu nhiên.
- Từ chối mọi request có `Host` không phải `127.0.0.1:<port>` hoặc `localhost:<port>` (chống DNS rebinding).
- Mỗi lần khởi động tạo một session token ngẫu nhiên 24 byte (kiểm tra bằng `crypto.timingSafeEqual` qua header `x-wm-token`, cookie `HttpOnly; SameSite=Strict` hoặc query ban đầu).
- API của `WM Manager` không bao giờ đọc hay trả về nội dung `default.toml` hoặc giá trị `CLOUDFLARE_API_TOKEN`.
- Tự động thoát tiến trình sau khi tất cả cửa sổ giao diện đã đóng.
