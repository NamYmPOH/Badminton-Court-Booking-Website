BEGIN;
-- Đánh dấu buổi dạy HLV đã được nhắc trước 1 giờ, để cron chạy lại không gửi trùng.
ALTER TABLE "CoachBooking" ADD COLUMN IF NOT EXISTS "reminderSentAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "CoachBooking_status_startsAt_idx" ON "CoachBooking"("status", "startsAt");
COMMIT;
