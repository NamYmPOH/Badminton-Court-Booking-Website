-- ==============================================================================
-- SmashBook Patch: Chính sách hủy sân/nhóm, khách hủy riêng HLV,
-- hàng đợi đối soát và đồng bộ hết hạn giữ chỗ đơn nhóm
-- Ngày tạo: 06/12/2026
-- Lưu ý:
--   1. KHÔNG dùng ADD COLUMN ... DEFAULT '2026-v2' để tránh gán nhầm chính sách mới
--      cho các đơn và nhóm cũ đã tồn tại trước thời điểm triển khai.
--   2. Thực hiện theo thứ tự: thêm enum -> thêm cột nullable -> backfill tường minh.
-- ==============================================================================

-- 1. Bổ sung loại dòng giá phí hủy HLV giữ lại
ALTER TYPE "PriceLineType" ADD VALUE IF NOT EXISTS 'COACH_CANCEL_FEE';

-- 2. Thêm cột chính sách & đối soát cho Booking (nullable, không DEFAULT policy mới)
ALTER TABLE "Booking"
  ADD COLUMN IF NOT EXISTS "policyVersion" TEXT,
  ADD COLUMN IF NOT EXISTS "customerTier" TEXT,
  ADD COLUMN IF NOT EXISTS "refundTierCutoffHours" INTEGER,
  ADD COLUMN IF NOT EXISTS "cancelOrigin" TEXT,
  ADD COLUMN IF NOT EXISTS "reconciliationRequired" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "reconciliationNote" TEXT;

-- 3. Thêm cột phiên bản chính sách cho BookingGroup (nullable, không DEFAULT)
ALTER TABLE "BookingGroup"
  ADD COLUMN IF NOT EXISTS "policyVersion" TEXT;

-- 4. Thêm cột nguồn chính cho hủy HLV trên CoachBooking
ALTER TABLE "CoachBooking"
  ADD COLUMN IF NOT EXISTS "cancelledBy" TEXT,
  ADD COLUMN IF NOT EXISTS "cancelPolicyRate" INTEGER,
  ADD COLUMN IF NOT EXISTS "refundAmount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "forfeitedFee" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "cancelCalculation" JSONB;

-- 5. Backfill tường minh các đơn và nhóm cũ (giữ nguyên số tiền đã chốt trên yêu cầu chờ duyệt)
BEGIN;

UPDATE "BookingGroup"
SET "policyVersion" = '2026-v1-group'
WHERE "policyVersion" IS NULL;

UPDATE "Booking" b
SET "policyVersion" = '2026-v1-group'
WHERE b."policyVersion" IS NULL
  AND EXISTS (
    SELECT 1 FROM "BookingGroup" g WHERE g."bookingId" = b.id
  );

UPDATE "Booking"
SET "policyVersion" = COALESCE("cancelPolicyVersion", '2026-v1')
WHERE "policyVersion" IS NULL;

-- Giữ nguồn hủy và khoản hoàn của lịch HLV cũ theo dữ liệu đã ghi nhận.
-- Trạng thái CANCELLED có thể do hủy cả đơn, hết hạn giữ chỗ hoặc HLV hủy.

CREATE INDEX IF NOT EXISTS "Booking_cancelRequestedAt_cancelApprovedAt_idx"
  ON "Booking"("status", "cancelRequestedAt", "cancelApprovedAt");

-- 6. Đồng bộ hàm hết hạn giữ chỗ nhóm trên PostgreSQL với sổ hoàn chung:
--    Giữ Payment.status = 'PAID' khi tạo GroupRefund PENDING (chỉ chuyển REFUNDED khi chi đủ)
--    để thống nhất với refundLedger() và không làm lệch báo cáo doanh thu.
CREATE OR REPLACE FUNCTION smashbook_private.expire_group_bookings()
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  target record;
  affected integer := 0;
BEGIN
  FOR target IN
    SELECT b.id AS booking_id, g.id AS group_id
    FROM public."Booking" b
    JOIN public."BookingGroup" g ON g."bookingId" = b.id
    WHERE b.status = 'PENDING_PAYMENT'
      AND b."paymentStatus" != 'PAID'
      AND g."closedAt" IS NULL
      AND (
        (b."expiresAt" IS NOT NULL AND b."expiresAt" <= CURRENT_TIMESTAMP)
        OR
        (b."expiresAt" IS NULL AND NOT EXISTS (
          SELECT 1 FROM public."GroupShare" s WHERE s."groupId" = g.id AND s."cashApprovedAt" IS NOT NULL
        ))
      )
    ORDER BY b."expiresAt" NULLS FIRST
    LIMIT 100
    FOR UPDATE OF b, g SKIP LOCKED
  LOOP
    INSERT INTO public."GroupRefund" (id, "paymentId", amount, reason, status, "createdAt")
      SELECT 'expiry-' || p.id, p.id, p.amount,
        'Hết hạn giữ sân khi nhóm chưa hoàn tất thanh toán', 'PENDING', CURRENT_TIMESTAMP
      FROM public."Payment" p
      WHERE p."bookingId" = target.booking_id
        AND p.status IN ('PAID', 'REFUND_PENDING')
        AND NOT p."txnRef" LIKE 'REFUND-%'
        AND NOT p."txnRef" LIKE 'LATE-SEPAY-%'
      ON CONFLICT ("paymentId") DO UPDATE
        SET amount = EXCLUDED.amount,
            reason = public."GroupRefund".reason || '; Bổ sung hoàn tiền khi đơn nhóm hết hạn',
            status = CASE
              WHEN public."GroupRefund"."completedAmount" >= EXCLUDED.amount THEN 'COMPLETED'
              ELSE 'PENDING'
            END,
            "completedAt" = CASE
              WHEN public."GroupRefund"."completedAmount" >= EXCLUDED.amount THEN COALESCE(public."GroupRefund"."completedAt", CURRENT_TIMESTAMP)
              ELSE NULL
            END
        WHERE public."GroupRefund".amount < EXCLUDED.amount;

    UPDATE public."GroupPaymentIntent" SET status = 'CLOSED'
      WHERE "groupId" = target.group_id AND status = 'OPEN';

    UPDATE public."BookingGroup" SET "closedAt" = CURRENT_TIMESTAMP WHERE id = target.group_id;

    UPDATE public."BookingItem" SET status = 'EXPIRED'
      WHERE "bookingId" = target.booking_id AND status = 'HELD';

    UPDATE public."CoachBooking" cb
    SET status = 'CANCELLED',
        "cancelledAt" = CURRENT_TIMESTAMP,
        "cancelReason" = 'Hết hạn giữ sân khi nhóm chưa hoàn tất thanh toán',
        "cancelledBy" = COALESCE(cb."cancelledBy", 'SYSTEM'),
        "updatedAt" = CURRENT_TIMESTAMP
    FROM public."BookingItem" bi
    WHERE cb."bookingItemId" = bi.id
      AND bi."bookingId" = target.booking_id
      AND cb.status IN ('HELD', 'CONFIRMED');

    UPDATE public."OfferUsage"
    SET state = 'RELEASED',
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "bookingId" = target.booking_id
      AND state = 'RESERVED';

    UPDATE public."Booking" SET status = 'EXPIRED', "expiresAt" = NULL,
      "updatedAt" = CURRENT_TIMESTAMP,
      "cancelOrigin" = 'SYSTEM_EXPIRED',
      "cancelReason" = 'Hết hạn giữ sân khi nhóm chưa hoàn tất thanh toán',
      "cancelApprovedAt" = CURRENT_TIMESTAMP,
      "refundAmountApproved" = COALESCE((
        SELECT SUM(r.amount)
        FROM public."GroupRefund" r
        JOIN public."Payment" p ON p.id = r."paymentId"
        WHERE p."bookingId" = target.booking_id
      ), 0),
      "paymentStatus" = CASE WHEN EXISTS (
        SELECT 1 FROM public."GroupRefund" r JOIN public."Payment" p ON p.id = r."paymentId"
        WHERE p."bookingId" = target.booking_id AND r.status = 'PENDING'
      ) THEN 'REFUND_PENDING'::public."PaymentStatus" ELSE "paymentStatus" END
      WHERE id = target.booking_id;

    affected := affected + 1;
  END LOOP;
  RETURN affected;
END;
$$;

COMMIT;
