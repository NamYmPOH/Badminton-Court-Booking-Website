-- Chạy trước khi triển khai mã xác thực có tokenVersion.
-- Token cũ không chứa version sẽ bị từ chối, người dùng cần đăng nhập lại.
BEGIN;
ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 0;
COMMIT;
