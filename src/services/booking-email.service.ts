import crypto from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { normalizeEmail } from "../lib/auth-validation";
import { bookingTimeRanges, formatHour } from "../lib/booking";
import {
  escapeHtml,
  getEmailAppOrigin,
  sendEmailViaResend,
} from "../lib/resend-email";

export const BOOKING_CONFIRMED_EVENT = "BOOKING_CONFIRMED";
export const RESEND_IDEMPOTENCY_SAFE_WINDOW_MS = 23 * 60 * 60 * 1000;
const CLAIM_LEASE_MS = 60 * 1000;
const DEFAULT_RETRY_BASE_MS = 60 * 1000;

export interface OutboxDispatchOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  retryBaseDelayMs?: number;
}

export interface ProcessOutboxItemResult {
  processed: boolean;
  status: string;
  outboxId: string;
  providerEmailId?: string | null;
  reason?: string;
}

export interface ProcessOutboxBatchResult {
  scanned: number;
  sent: number;
  skipped: number;
  failed: number;
  contended: number;
}

interface OutboxSafeTx {
  booking?: {
    findUnique?: (args: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  };
  user?: {
    findUnique?: (args: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  };
  emailOutbox?: {
    findUnique?: (args: Record<string, unknown>) => Promise<{ id: string } | null>;
    create?: (args: Record<string, unknown>) => Promise<{ id: string }>;
  };
}

interface BookingForEmail {
  id: string;
  code: string;
  userId: string | null;
  status: string;
  paymentStatus: string;
  total: number;
  customerName: string;
  user: {
    id: string;
    name: string;
    email: string | null;
    emailVerified: Date | null;
    status: string;
  } | null;
  venue: {
    id: string;
    name: string;
    address: string;
    ward: string | null;
    district: string;
    province: string;
  };
  group: {
    inviteToken: string;
  } | null;
  items: Array<{
    id: string;
    courtId: string;
    date: Date;
    startMin: number;
    endMin: number;
    status: string;
    court: {
      id: string;
      name: string;
    };
  }>;
  priceLines: Array<{
    type: string;
  }>;
  payments: Array<{
    amount: number;
    status: string;
    txnRef: string;
  }>;
}

function formatVndAmount(amount: number): string {
  return new Intl.NumberFormat("vi-VN", {
    style: "currency",
    currency: "VND",
  }).format(amount);
}

function formatSaigonDate(isoDate: string): string {
  return new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Saigon",
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date(`${isoDate}T00:00:00+07:00`));
}

function isCoachOnlyOrder(
  items: Array<{ status?: string }>,
  priceLines: Array<{ type: string }>
): boolean {
  const activeItems = items.filter(
    (item) => item.status !== "CANCELLED" && item.status !== "EXPIRED"
  );
  if (activeItems.length === 0) {
    return true;
  }
  if (priceLines.length > 0 && !priceLines.some((line) => line.type === "COURT")) {
    return true;
  }
  return false;
}

function computeConfirmedPaidAmount(booking: {
  total: number;
  paymentStatus: string;
  payments: Array<{ amount: number; status: string; txnRef: string }>;
}): number {
  const receipts = (booking.payments || []).filter(
    (p) =>
      p.status === "PAID" &&
      !p.txnRef.startsWith("REFUND-") &&
      !p.txnRef.startsWith("LATE-SEPAY-")
  );
  const sum = receipts.reduce((acc, p) => acc + p.amount, 0);
  if (sum === 0 && booking.paymentStatus === "PAID") {
    return booking.total;
  }
  return sum;
}

/**
 * Ghi sự kiện xác nhận đặt sân vào bảng outbox trong cùng transaction cập nhật đơn.
 * Idempotent theo khóa duy nhất (eventType, bookingId); bỏ qua an toàn nếu thiếu email xác minh
 * hoặc đơn không đủ điều kiện (chưa thanh toán đủ, đang giữ chỗ, chỉ thuê HLV).
 */
export async function enqueueBookingConfirmationOutbox(
  tx: Prisma.TransactionClient | Record<string, unknown>,
  bookingId: string
): Promise<string | null> {
  const safeTx = tx as unknown as OutboxSafeTx;
  if (
    !safeTx?.emailOutbox ||
    typeof safeTx.emailOutbox.findUnique !== "function" ||
    typeof safeTx.emailOutbox.create !== "function" ||
    typeof safeTx.booking?.findUnique !== "function"
  ) {
    return null;
  }

  const booking = (await safeTx.booking.findUnique({
    where: { id: bookingId },
    include: {
      items: { select: { id: true, status: true } },
      priceLines: { select: { type: true } },
      user: {
        select: {
          id: true,
          email: true,
          emailVerified: true,
          status: true,
        },
      },
    },
  })) as {
    id: string;
    userId: string | null;
    status: string;
    paymentStatus: string;
    items?: Array<{ id: string; status?: string }>;
    priceLines?: Array<{ type: string }>;
    user?: {
      id: string;
      email: string | null;
      emailVerified: Date | null;
      status: string;
    } | null;
  } | null;

  if (!booking) {
    return null;
  }

  if (booking.status !== "CONFIRMED" || booking.paymentStatus !== "PAID") {
    return null;
  }

  const items = Array.isArray(booking.items) ? booking.items : [];
  const priceLines = Array.isArray(booking.priceLines) ? booking.priceLines : [];
  if (isCoachOnlyOrder(items, priceLines)) {
    return null;
  }

  if (!booking.userId) {
    return null;
  }

  let owner = booking.user ?? null;
  if (!owner && typeof safeTx.user?.findUnique === "function") {
    owner = (await safeTx.user.findUnique({
      where: { id: booking.userId },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        status: true,
      },
    })) as typeof owner;
  }

  if (!owner || owner.status !== "ACTIVE" || !owner.email || !owner.emailVerified) {
    return null;
  }

  const existing = await safeTx.emailOutbox.findUnique({
    where: {
      eventType_bookingId: {
        eventType: BOOKING_CONFIRMED_EVENT,
        bookingId: booking.id,
      },
    },
    select: { id: true },
  });

  if (existing) {
    return null;
  }

  const recipientEmail = normalizeEmail(owner.email);
  const created = await safeTx.emailOutbox.create({
    data: {
      eventType: BOOKING_CONFIRMED_EVENT,
      bookingId: booking.id,
      recipientEmail,
      idempotencyKey: `booking-confirmed-${booking.id}`,
      status: "PENDING",
      attempts: 0,
      maxAttempts: 5,
    },
    select: { id: true },
  });

  return created?.id ?? null;
}

export function buildBookingConfirmationEmail(
  booking: BookingForEmail,
  origin: string
): {
  subject: string;
  html: string;
  text: string;
} {
  const activeItems = booking.items.filter(
    (item) => item.status !== "CANCELLED" && item.status !== "EXPIRED"
  );
  const ranges = bookingTimeRanges(
    activeItems.map((item) => ({
      date:
        item.date instanceof Date
          ? item.date.toISOString().slice(0, 10)
          : String(item.date).slice(0, 10),
      courtId: item.courtId,
      courtName: item.court?.name || "Sân",
      startMin: item.startMin,
      endMin: item.endMin,
    }))
  );

  const courtNames = Array.from(new Set(ranges.map((r) => r.courtName)));
  const baseAddress = (booking.venue.address || "").trim();
  const baseAddressLower = baseAddress.toLowerCase();
  const addressParts: string[] = [];
  if (baseAddress) addressParts.push(baseAddress);
  for (const part of [booking.venue.ward, booking.venue.district, booking.venue.province]) {
    const trimmed = part?.trim();
    if (!trimmed) continue;
    if (!baseAddressLower.includes(trimmed.toLowerCase())) {
      addressParts.push(trimmed);
    }
  }
  const venueAddress = addressParts.join(", ");

  const paidAmount = computeConfirmedPaidAmount(booking);
  const paidAmountText = formatVndAmount(paidAmount);

  const detailPath = booking.group?.inviteToken
    ? `/groups/${encodeURIComponent(booking.group.inviteToken)}`
    : `/payment/result?booking=${encodeURIComponent(booking.code)}`;
  const detailUrl = `${origin}${detailPath}`;

  const subject = `SmashBook xác nhận đặt sân #${booking.code}`;

  const slotRowsHtml = ranges
    .map((range) => {
      const dateText = formatSaigonDate(range.date);
      const timeText = `${formatHour(range.startMin)} – ${formatHour(range.endMin)}`;
      return `<li style="margin-bottom: 6px; color: #1e293b;">
        <strong>${escapeHtml(range.courtName)}</strong> · ${escapeHtml(dateText)} · <strong>${escapeHtml(timeText)}</strong> (Asia/Saigon)
      </li>`;
    })
    .join("");

  const slotRowsText = ranges
    .map((range) => {
      const dateText = formatSaigonDate(range.date);
      const timeText = `${formatHour(range.startMin)} – ${formatHour(range.endMin)}`;
      return `- ${range.courtName} | ${dateText} | ${timeText} (Asia/Saigon)`;
    })
    .join("\n");

  const safeCode = escapeHtml(booking.code);
  const safeCustomerName = escapeHtml(
    booking.user?.name || booking.customerName || "bạn"
  );
  const safeVenueName = escapeHtml(booking.venue.name);
  const safeCourts = escapeHtml(courtNames.join(", "));
  const safeVenueAddress = venueAddress ? escapeHtml(venueAddress) : "";
  const safePaidAmount = escapeHtml(paidAmountText);
  const safeDetailUrl = escapeHtml(detailUrl);

  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeCode} - Xác nhận đặt sân SmashBook</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #f8fafc; padding: 24px; color: #1e293b;">
  <div style="max-width: 580px; margin: 0 auto; background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
    <div style="text-align: center; margin-bottom: 24px;">
      <span style="font-size: 32px;">🏸</span>
      <h2 style="color: #0f172a; margin: 8px 0 0 0; font-size: 20px;">SmashBook</h2>
    </div>

    <p style="font-size: 14px; line-height: 1.6;">Xin chào <strong>${safeCustomerName}</strong>,</p>
    <p style="font-size: 14px; line-height: 1.6;">
      Đơn đặt sân <strong>#${safeCode}</strong> của bạn đã được xác nhận và thanh toán đầy đủ. Dưới đây là thông tin chi tiết lịch thi đấu:
    </p>

    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px; margin: 20px 0; font-size: 13px; line-height: 1.6;">
      <p style="margin: 0 0 6px 0;"><strong>Mã đơn:</strong> #${safeCode}</p>
      <p style="margin: 0 0 6px 0;"><strong>Địa điểm:</strong> ${safeVenueName}</p>
      ${safeVenueAddress ? `<p style="margin: 0 0 6px 0;"><strong>Địa chỉ:</strong> ${safeVenueAddress}</p>` : ""}
      <p style="margin: 0 0 6px 0;"><strong>Sân:</strong> ${safeCourts}</p>
      <p style="margin: 0 0 6px 0;"><strong>Khung giờ chơi (Asia/Saigon):</strong></p>
      <ul style="margin: 4px 0 10px 18px; padding: 0;">
        ${slotRowsHtml}
      </ul>
      <p style="margin: 0;"><strong>Số tiền đã thanh toán:</strong> <span style="color: #047857; font-weight: bold;">${safePaidAmount}</span></p>
    </div>

    <div style="text-align: center; margin: 28px 0;">
      <a href="${safeDetailUrl}" style="background-color: #1d3db8; color: #ffffff; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 14px; display: inline-block;">
        Xem đơn đặt sân
      </a>
    </div>

    <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
    <p style="font-size: 11px; color: #94a3b8; text-align: center; margin: 0;">
      SmashBook Badminton Court Booking · Thư xác nhận tự động, vui lòng không phản hồi thư này.
    </p>
  </div>
</body>
</html>`;

  const textLines = [
    `SmashBook xác nhận đặt sân #${booking.code}`,
    "",
    `Xin chào ${booking.user?.name || booking.customerName || "bạn"},`,
    `Đơn đặt sân #${booking.code} của bạn đã được xác nhận và thanh toán đủ.`,
    "",
    `Mã đơn: #${booking.code}`,
    `Địa điểm: ${booking.venue.name}`,
    ...(venueAddress ? [`Địa chỉ: ${venueAddress}`] : []),
    `Sân: ${courtNames.join(", ")}`,
    "Khung giờ chơi (Asia/Saigon):",
    slotRowsText,
    `Số tiền đã thanh toán: ${paidAmountText}`,
    "",
    `Xem đơn đặt sân: ${detailUrl}`,
  ];

  return {
    subject,
    html,
    text: textLines.join("\n"),
  };
}

function nextBackoffDate(
  attemptsAfterFailure: number,
  now: Date,
  baseDelayMs = DEFAULT_RETRY_BASE_MS
): Date {
  const factor = Math.pow(2, Math.max(0, attemptsAfterFailure - 1));
  const cappedMs = Math.min(factor * baseDelayMs, 60 * 60 * 1000);
  return new Date(now.getTime() + cappedMs);
}

/**
 * Xử lý 1 bản ghi EmailOutbox với cơ chế claim nguyên tử chống gửi trùng khi chạy đồng thời,
 * giữ nguyên Idempotency-Key khi retry trong cửa sổ 24h của Resend và chặn retry mù sau 23h nếu kết quả chưa chắc chắn.
 */
export async function processOutboxItem(
  db: PrismaClient,
  outboxId: string,
  options: OutboxDispatchOptions = {}
): Promise<ProcessOutboxItemResult> {
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;

  const existing = await db.emailOutbox.findUnique({
    where: { id: outboxId },
  });

  if (!existing) {
    return { processed: false, status: "NOT_FOUND", outboxId };
  }
  if (existing.status === "SENT" || existing.status === "SKIPPED") {
    return { processed: false, status: existing.status, outboxId };
  }
  if (
    existing.status === "PROCESSING" &&
    existing.lockedUntil &&
    existing.lockedUntil > now
  ) {
    return { processed: false, status: "LOCKED", outboxId };
  }
  if (existing.status === "FAILED") {
    if (
      existing.attempts >= existing.maxAttempts ||
      !existing.nextAttemptAt ||
      existing.nextAttemptAt > now
    ) {
      return { processed: false, status: "NOT_DUE", outboxId };
    }
  }

  // Nếu lần gọi trước đã gửi sang provider nhưng phản hồi bị mất (outcomeUncertain=true)
  // và cửa sổ Idempotency-Key 24h của Resend sắp/đã hết hạn -> dừng retry tự động để tránh gửi trùng thư.
  if (
    existing.outcomeUncertain &&
    existing.idempotencyStartedAt &&
    now.getTime() - existing.idempotencyStartedAt.getTime() >=
      RESEND_IDEMPOTENCY_SAFE_WINDOW_MS
  ) {
    await db.emailOutbox.updateMany({
      where: {
        id: existing.id,
        status: existing.status,
      },
      data: {
        status: "FAILED",
        nextAttemptAt: null,
        lockedAt: null,
        lockedUntil: null,
        lockToken: null,
        lastError: "IDEMPOTENCY_WINDOW_EXPIRED_UNCERTAIN_DELIVERY",
      },
    });
    return {
      processed: true,
      status: "FAILED",
      outboxId,
      reason: "IDEMPOTENCY_WINDOW_EXPIRED_UNCERTAIN_DELIVERY",
    };
  }

  // Nếu lỗi xác định trước khi provider gửi (>23h sau lần đầu), có thể xoay key mới an toàn.
  const canRotateDefinitiveKey =
    !existing.outcomeUncertain &&
    existing.idempotencyStartedAt &&
    now.getTime() - existing.idempotencyStartedAt.getTime() >=
      RESEND_IDEMPOTENCY_SAFE_WINDOW_MS;

  const activeIdempotencyKey = canRotateDefinitiveKey
    ? `booking-confirmed-${existing.bookingId}-a${existing.attempts + 1}`
    : existing.idempotencyKey;
  const activeIdempotencyStartedAt = canRotateDefinitiveKey
    ? now
    : existing.idempotencyStartedAt ?? now;

  const lockToken = crypto.randomUUID();
  const lockedUntil = new Date(now.getTime() + CLAIM_LEASE_MS);

  const claimed = await db.emailOutbox.updateMany({
    where: {
      id: existing.id,
      OR: [
        { status: "PENDING" },
        {
          status: "FAILED",
          attempts: { lt: existing.maxAttempts },
          nextAttemptAt: { lte: now },
        },
        {
          status: "PROCESSING",
          lockedUntil: { lte: now },
        },
      ],
    },
    data: {
      status: "PROCESSING",
      lockToken,
      lockedAt: now,
      lockedUntil,
      attempts: { increment: 1 },
      idempotencyKey: activeIdempotencyKey,
      idempotencyStartedAt: activeIdempotencyStartedAt,
      outcomeUncertain: true,
    },
  });

  if (claimed.count !== 1) {
    return { processed: false, status: "CONTENDED", outboxId };
  }

  const attemptsUsed = existing.attempts + 1;

  try {
    const booking = (await db.booking.findUnique({
      where: { id: existing.bookingId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            emailVerified: true,
            status: true,
          },
        },
        venue: {
          select: {
            id: true,
            name: true,
            address: true,
            ward: true,
            district: true,
            province: true,
          },
        },
        group: {
          select: {
            inviteToken: true,
          },
        },
        items: {
          include: {
            court: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        priceLines: {
          select: {
            type: true,
          },
        },
        payments: {
          where: { status: "PAID" },
          select: {
            amount: true,
            status: true,
            txnRef: true,
          },
        },
      },
    })) as BookingForEmail | null;

    if (
      !booking ||
      ["CANCELLED", "EXPIRED", "NO_SHOW"].includes(booking.status) ||
      booking.paymentStatus !== "PAID" ||
      isCoachOnlyOrder(booking.items || [], booking.priceLines || [])
    ) {
      await db.emailOutbox.updateMany({
        where: { id: existing.id, lockToken },
        data: {
          status: "SKIPPED",
          outcomeUncertain: false,
          nextAttemptAt: null,
          lockedAt: null,
          lockedUntil: null,
          lockToken: null,
          lastError: "BOOKING_NOT_ELIGIBLE_AT_DISPATCH",
        },
      });
      return {
        processed: true,
        status: "SKIPPED",
        outboxId,
        reason: "BOOKING_NOT_ELIGIBLE_AT_DISPATCH",
      };
    }

    if (
      !booking.user ||
      booking.user.status !== "ACTIVE" ||
      !booking.user.email ||
      !booking.user.emailVerified
    ) {
      await db.emailOutbox.updateMany({
        where: { id: existing.id, lockToken },
        data: {
          status: "SKIPPED",
          outcomeUncertain: false,
          nextAttemptAt: null,
          lockedAt: null,
          lockedUntil: null,
          lockToken: null,
          lastError: "OWNER_VERIFIED_EMAIL_MISSING",
        },
      });
      return {
        processed: true,
        status: "SKIPPED",
        outboxId,
        reason: "OWNER_VERIFIED_EMAIL_MISSING",
      };
    }

    const origin = getEmailAppOrigin({ requireHttps: true, env });
    const recipient = normalizeEmail(booking.user.email);
    const content = buildBookingConfirmationEmail(booking, origin);

    const sendResult = await sendEmailViaResend({
      to: recipient,
      subject: content.subject,
      html: content.html,
      text: content.text,
      idempotencyKey: activeIdempotencyKey,
      tags: [
        { name: "category", value: "booking_confirmed" },
        { name: "booking_id", value: booking.id.replace(/[^a-zA-Z0-9_-]/g, "_") },
      ],
      timeoutMs: options.timeoutMs ?? 5000,
      fetchImpl: options.fetchImpl,
      env,
    });

    if (sendResult.ok) {
      await db.emailOutbox.updateMany({
        where: { id: existing.id, lockToken },
        data: {
          recipientEmail: recipient,
          status: "SENT",
          providerEmailId: sendResult.providerEmailId,
          sentAt: new Date(),
          outcomeUncertain: false,
          lastError: null,
          nextAttemptAt: null,
          lockedAt: null,
          lockedUntil: null,
          lockToken: null,
        },
      });
      return {
        processed: true,
        status: "SENT",
        outboxId,
        providerEmailId: sendResult.providerEmailId,
      };
    }

    const hasMoreAttempts = attemptsUsed < existing.maxAttempts;
    const isPermanent4xx =
      sendResult.outcome === "DEFINITIVE_FAILURE" &&
      sendResult.httpStatus !== null &&
      [400, 422].includes(sendResult.httpStatus);

    await db.emailOutbox.updateMany({
      where: { id: existing.id, lockToken },
      data: {
        status: "FAILED",
        outcomeUncertain: sendResult.outcome === "UNCERTAIN_FAILURE",
        lastError: sendResult.code,
        nextAttemptAt:
          hasMoreAttempts && !isPermanent4xx
            ? nextBackoffDate(attemptsUsed, now, retryBaseDelayMs)
            : null,
        lockedAt: null,
        lockedUntil: null,
        lockToken: null,
      },
    });

    return {
      processed: true,
      status: "FAILED",
      outboxId,
      reason: sendResult.code,
    };
  } catch (error) {
    const isOriginError =
      error instanceof Error &&
      (error.message === "ORIGIN_HTTPS_REQUIRED" ||
        error.message === "ORIGIN_INVALID");
    const reason = isOriginError ? error.message : "DISPATCH_UNEXPECTED_ERROR";
    const hasMoreAttempts = attemptsUsed < existing.maxAttempts;

    await db.emailOutbox
      .updateMany({
        where: { id: existing.id, lockToken },
        data: {
          status: "FAILED",
          outcomeUncertain: !isOriginError,
          lastError: reason,
          nextAttemptAt: hasMoreAttempts
            ? nextBackoffDate(attemptsUsed, now, retryBaseDelayMs)
            : null,
          lockedAt: null,
          lockedUntil: null,
          lockToken: null,
        },
      })
      .catch(() => {
        console.warn("[EMAIL_OUTBOX] Không thể ghi trạng thái lỗi outbox:", outboxId);
      });

    return {
      processed: true,
      status: "FAILED",
      outboxId,
      reason,
    };
  }
}

/**
 * Quét hàng đợi outbox đến hạn xử lý (dùng cho Cron / worker nền).
 */
export async function processPendingEmailOutbox(
  db: PrismaClient,
  options: OutboxDispatchOptions & { limit?: number } = {}
): Promise<ProcessOutboxBatchResult> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 50;

  const candidates = await db.emailOutbox.findMany({
    where: {
      OR: [
        { status: "PENDING" },
        {
          status: "FAILED",
          nextAttemptAt: { lte: now },
        },
        {
          status: "PROCESSING",
          lockedUntil: { lte: now },
        },
      ],
    },
    orderBy: [{ createdAt: "asc" }],
    take: limit,
    select: { id: true, attempts: true, maxAttempts: true },
  });

  const summary: ProcessOutboxBatchResult = {
    scanned: candidates.length,
    sent: 0,
    skipped: 0,
    failed: 0,
    contended: 0,
  };

  for (const item of candidates) {
    if (item.attempts >= item.maxAttempts) continue;
    const outcome = await processOutboxItem(db, item.id, options);
    if (!outcome.processed) {
      summary.contended++;
    } else if (outcome.status === "SENT") {
      summary.sent++;
    } else if (outcome.status === "SKIPPED") {
      summary.skipped++;
    } else {
      summary.failed++;
    }
  }

  return summary;
}

/**
 * Thử gửi ngay sau khi transaction thanh toán/xác nhận đã commit.
 * Không bao giờ ném lỗi để tránh làm hỏng kết quả thanh toán của khách hàng.
 */
export async function dispatchBookingOutboxBestEffort(
  db: PrismaClient | Record<string, unknown>,
  outboxId: string | null | undefined,
  options: OutboxDispatchOptions = {}
): Promise<void> {
  if (!outboxId) return;
  const candidateDb = db as Partial<PrismaClient>;
  if (!candidateDb?.emailOutbox || typeof candidateDb.emailOutbox.findUnique !== "function") {
    return;
  }
  try {
    await processOutboxItem(candidateDb as PrismaClient, outboxId, options);
  } catch {
    console.warn("[EMAIL_OUTBOX] Gửi tức thì sau commit thất bại, sẽ thử lại qua outbox:", outboxId);
  }
}
