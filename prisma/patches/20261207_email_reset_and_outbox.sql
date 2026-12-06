-- ==============================================================================
-- SmashBook Patch: Đặt lại mật khẩu qua email & Outbox gửi email xác nhận đặt sân
-- Ngày tạo: 07/12/2026
-- Lưu ý:
--   - Chỉ áp dụng cho PostgreSQL / Supabase thông qua đường dẫn migration của dự án.
--   - Không tự chạy lên Production; bật RLS và thu hồi quyền anon/authenticated.
-- ==============================================================================

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'EmailOutboxStatus') THEN
    CREATE TYPE "EmailOutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'SKIPPED');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "PasswordResetRequest" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "tokenVersion" INTEGER NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "invalidatedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "PasswordResetRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PasswordResetRequest_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "PasswordResetRequest_tokenHash_key"
  ON "PasswordResetRequest"("tokenHash");

CREATE INDEX IF NOT EXISTS "PasswordResetRequest_userId_usedAt_invalidatedAt_expiresAt_idx"
  ON "PasswordResetRequest"("userId", "usedAt", "invalidatedAt", "expiresAt");

CREATE TABLE IF NOT EXISTS "EmailOutbox" (
  "id" TEXT NOT NULL,
  "eventType" TEXT NOT NULL,
  "bookingId" TEXT NOT NULL,
  "recipientEmail" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "idempotencyStartedAt" TIMESTAMP(3),
  "outcomeUncertain" BOOLEAN NOT NULL DEFAULT false,
  "status" "EmailOutboxStatus" NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 5,
  "nextAttemptAt" TIMESTAMP(3),
  "lockedAt" TIMESTAMP(3),
  "lockedUntil" TIMESTAMP(3),
  "lockToken" TEXT,
  "providerEmailId" TEXT,
  "lastError" TEXT,
  "sentAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "EmailOutbox_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EmailOutbox_bookingId_fkey"
    FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "EmailOutbox_idempotencyKey_key"
  ON "EmailOutbox"("idempotencyKey");

CREATE UNIQUE INDEX IF NOT EXISTS "EmailOutbox_eventType_bookingId_key"
  ON "EmailOutbox"("eventType", "bookingId");

CREATE INDEX IF NOT EXISTS "EmailOutbox_status_nextAttemptAt_idx"
  ON "EmailOutbox"("status", "nextAttemptAt");

CREATE INDEX IF NOT EXISTS "EmailOutbox_status_lockedUntil_idx"
  ON "EmailOutbox"("status", "lockedUntil");

ALTER TABLE "PasswordResetRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "EmailOutbox" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON "PasswordResetRequest" FROM anon;
    REVOKE ALL ON "EmailOutbox" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON "PasswordResetRequest" FROM authenticated;
    REVOKE ALL ON "EmailOutbox" FROM authenticated;
  END IF;
END
$$;

COMMIT;
