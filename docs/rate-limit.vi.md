# Giới hạn tần suất các thao tác dễ bị lạm dụng

`src/lib/rate-limit.ts` dùng cửa sổ cố định tính từ request đầu tiên. Với Redis,
Lua thực hiện `INCR`, đọc TTL và đặt TTL trong cùng một thao tác nguyên tử;
request tiếp theo không kéo dài cửa sổ. Các instance cùng môi trường phải dùng
cùng `REDIS_URL` và `RATE_LIMIT_PREFIX`. Limiter dùng client riêng với timeout
kết nối 300 ms, lệnh 250 ms, không xếp lệnh offline hay tự retry, tương tự cấu
hình cache công khai. `PUBLIC_CACHE_ENABLED=false` không tắt limiter.

| Policy | Giới hạn mặc định | Định danh |
| --- | --- | --- |
| `LOGIN_IP` | 20 / 15 phút | IP |
| `LOGIN_IDENTIFIER` | 8 / 15 phút | Số điện thoại/email nhập đăng nhập |
| `REGISTER_IP` | 10 / giờ | IP |
| `REGISTER_IDENTIFIER` | 3 / giờ | Số điện thoại và email nếu có |
| `OFFERS_IP` | 30 / phút | IP, dùng chung giữa các mã voucher |
| `VERIFY_EMAIL_IP` | 10 / giờ | IP |
| `VERIFY_EMAIL_IDENTIFIER` | 5 / giờ | userId và email đích, mỗi loại có khóa riêng |
| `BOOKING_IP` | 10 / 5 phút | IP, dùng chung giữa các tài khoản |
| `BOOKING_USER` | 5 / 5 phút | userId |
| `REVIEW_IP` | 10 / 10 phút | IP |
| `REVIEW_USER` | 5 / 10 phút | userId |

Đặt `RATE_LIMIT_<POLICY>_MAX` và `RATE_LIMIT_<POLICY>_WINDOW_SECONDS` để ghi đè.
Giá trị hợp lệ lần lượt là số nguyên 1–100.000 và 1–86.400 giây. Thiếu biến
thì dùng mặc định; helper cũng dùng mặc định khi gặp giá trị không hợp lệ,
không cho phép cấu hình 0 vô tình tắt bảo vệ. Schema môi trường kiểm tra cùng
giới hạn. Prefix nên tách local, preview và production rõ ràng.

IP lấy từ phần tử đầu `x-forwarded-for`, sau đó `x-real-ip`; IPv6 được chuẩn
hóa. Header không có IP hợp lệ dùng nhóm `unknown`. Hạ tầng proxy cần ghi đè
các header này trước khi chuyển request đến ứng dụng. Không tin các phần tử
phía sau trong chuỗi forwarded. IP và định danh đều được SHA-256 trước khi
làm khóa; định danh được trim/lowercase. Không ghi IP, email, số điện thoại,
URL Redis hoặc đối tượng lỗi Redis vào log.

Limiter đăng nhập/đăng ký chạy theo IP trước khi đọc body, rồi theo định danh
trước công việc mật khẩu. Các route thanh toán kiểm tra same-origin và xác
thực sẵn có, rồi giới hạn trước thao tác nghiệp vụ; đánh giá được giới hạn
trước khi đọc stream ảnh. Gửi email chỉ giới hạn action `send`; xác nhận và
hủy xác thực không tiêu thụ hạn mức gửi lại. Lượt không thành công cũng tiêu
thụ hạn mức. Giới hạn giữ chỗ bổ sung cho giới hạn 3 đơn đang chờ/tài khoản;
không thay thế giới hạn hiện tại.

Khi vượt ngưỡng, API trả 429 với thông báo tiếng Việt, `Retry-After` tính theo
TTL còn lại và `Cache-Control: no-store`. Định dạng lỗi auth/payment giữ nguyên.

Nếu không có `REDIS_URL`, limiter dùng Map chung trong từng process, hỗ trợ
hot reload, tự hết hạn và tối đa 10.000 khóa. Counter còn hạn không bị loại
để mở lại hạn mức; đầy bộ nhớ trả 503 với `Retry-After: 60` cho khóa mới. Các
instance hoặc lần khởi động khác nhau không chia sẻ Map, nên cấu hình Redis
là cần thiết khi muốn giới hạn đồng bộ trên nhiều instance.

Nếu đã cấu hình Redis nhưng kết nối/lệnh lỗi, timeout hoặc phản hồi sai,
đăng nhập fail-closed bằng 503 với `Retry-After: 5`; các thao tác còn lại
fail-open để giữ luồng hiện tại. Log cảnh báo tĩnh `[RATE_LIMIT_REDIS_UNAVAILABLE]`
tối đa một lần mỗi cửa sổ lỗi 5 giây. Request trong cooldown không kéo dài
cooldown; sau 5 giây có thể thử kết nối lại. Việc fail-open có nghĩa bảo vệ
phân tán của các luồng còn lại tạm giảm khi Redis lỗi; giới hạn 3 đơn/tài
khoản của service vẫn có hiệu lực.

Kiểm thử tự động dùng Redis giả và service giả, không cần dịch vụ thật:

```powershell
node --test tests/rate-limit.test.cjs tests/rate-limit-routes.test.cjs tests/review-post-api.test.cjs
```

Các suite bao phủ cửa sổ/TTL, request đồng thời, nhiều instance, cấu hình,
hash/chuẩn hóa định danh, lỗi/timeout/cooldown Redis, giới hạn bộ nhớ,
response 429/503 và việc cả sáu route chặn trước side effect.
