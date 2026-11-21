# Đánh giá sân và ảnh đính kèm

- Nút Đánh giá sân tại Lịch của tôi mở `/venues/[slug]/reviews?booking=...`.
- Trang đánh giá gộp phản hồi người chơi và dữ liệu mẫu. Điểm = tổng sao / tổng số đánh giá; luôn công bố số mẫu. Bộ lọc và phân trang không thay đổi điểm tổng hợp.
- Các trường ratingAvg/ratingCount lưu trong Venue vẫn là tổng hợp đánh giá người chơi. Lớp hiển thị cộng dữ liệu mẫu đúng một lần, không tạo Booking hay Payment giả.
- Chỉ chủ đơn COMPLETED đã qua giờ kết thúc được gửi. Mỗi đơn một đánh giá; retry cùng nội dung/ảnh không tạo trùng.
- Chấp nhận tối đa 3 ảnh JPEG/PNG/WebP, mỗi ảnh tối đa 2 MiB, tổng tối đa 3 MiB. Backend kiểm tra MIME, chữ ký file và giải mã đầy đủ bằng `sharp@0.35.5`; từ chối ảnh hỏng và ảnh vượt 40 megapixel.
- Ảnh mới được xoay theo EXIF orientation, thu nhỏ để cạnh dài tối đa 1600 px (không phóng lớn), encode WebP quality 82 và loại toàn bộ metadata EXIF/GPS, ICC, XMP, IPTC. Giải mã lần lượt để hạn chế bộ nhớ. Hạn mức 2 MiB/ảnh, 3 MiB tổng áp dụng cả sau xử lý, phù hợp ràng buộc BYTEA của database.
- `mimeType` và `sha256` lưu theo ảnh WebP đã làm sạch. Retry cùng upload được so với hash ảnh đã xử lý; với đánh giá lịch sử, chấp nhận thêm hash bytes gốc để giữ tương thích, nhưng không lưu thêm hash hoặc bản gốc cho ảnh mới.
- Ảnh được lưu dạng BYTEA trong ReviewImage, cùng transaction tạo Review. Không cần cấu hình dịch vụ lưu trữ khác. Ảnh được phục vụ qua `/api/review-images/[id]` cho đánh giá thuộc sân đang hoạt động.

## Ảnh lịch sử và môi trường chạy

- Pipeline mới áp dụng cho ảnh được gửi sau thay đổi. Ảnh đã có trong `ReviewImage` vẫn được phục vụ nguyên trạng và có thể còn EXIF/GPS. Chủ repo cần sao lưu, rồi lập một đợt re-encode dữ liệu cũ trong môi trường được cho phép, cập nhật đồng thời `data`, `mimeType`, `sha256`; tác vụ sửa mã này không kết nối hay thay đổi database thật.
- Cần Node.js >= 20.9 và các optional dependency binary của Sharp. Giữ lockfile hỗ trợ cả Windows khi phát triển và Linux trên Vercel. Pin Sharp và cấu hình encoder giúp retry cùng upload tạo bytes/hash ổn định; khi nâng Sharp/libvips sau này cần kiểm tra lại test retry.
- Theo [tài liệu Sharp](https://sharp.pixelplumbing.com/api-output/), `toBuffer()` mặc định bỏ metadata; không thêm `keepMetadata()` hay `withMetadata()` vào pipeline xử lý upload.

## Cập nhật môi trường khác

1. Áp dụng `prisma/patches/20261105_review_images.sql` vào đúng database của môi trường.
2. Chạy `npx prisma generate`. Nếu Windows khóa query_engine-windows.dll.node, dừng dev server trước rồi chạy lại.
3. Khởi động lại dev server để nạp Prisma Client mới.

Bảng `ReviewImage` được định nghĩa trong patch lịch sử `20261105_review_images.sql`; chủ repo cần kiểm tra tình trạng áp dụng tại từng môi trường trước khi triển khai. Đợt sửa P0 ngày 21/11/2026 chỉ thay đổi mã và kiểm thử bằng fixture, không kết nối hoặc thay đổi database, Redis hay bản production nào.

## Kiểm tra

`npx tsc --noEmit`

`node --test tests/review.test.cjs tests/review-images.test.cjs tests/review-summary.test.cjs tests/venue-reviews-api.test.cjs`

`npm run lint`

Kiểm thử dịch vụ dùng database fixture có rollback; không tự ghi đánh giá thử vào tài khoản khách thật. Các kiểm tra HTTP local sử dụng GET và không thay đổi dữ liệu.
