import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { PaymentError } from "./sepay";

export const createGroupSchema = z
  .object({
    bookingCode: z.string().regex(/^DATSAN\d{1,10}$/),
    count: z.number().int().min(2).max(30),
    amounts: z
      .array(z.number().int().positive().max(100000000))
      .min(2)
      .max(30)
      .optional(),
  })
  .strict();
const ids = z
  .array(z.string().min(1).max(100))
  .min(1)
  .max(30)
  .refine((v) => new Set(v).size === v.length);
const reason = z.string().trim().min(5).max(500);
export const groupActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("JOIN"),
      position: z.number().int().min(1).max(30).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("METHOD"),
      method: z.enum(["CASH", "BANK_TRANSFER"]),
    })
    .strict(),
  z.object({ action: z.literal("COVER"), shareIds: ids }).strict(),
  z.object({ action: z.literal("REQUEST_CASH_ALL") }).strict(),
  z
    .object({ action: z.literal("APPROVE_CASH"), shareIds: ids, reason })
    .strict(),
  z
    .object({ action: z.literal("COLLECT_CASH"), shareIds: ids, reason })
    .strict(),
  z
    .object({
      action: z.literal("CHECK_IN_TICKET"),
      ticket: z.string().min(10).max(300),
      reason,
    })
    .strict(),
  z
    .object({
      action: z.literal("CANCEL"),
      reason,
      cancelOrigin: z
        .enum(["CUSTOMER_REQUEST", "VENUE_FAULT", "FORCE_MAJEURE"])
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("REFUND_DONE"),
      refundId: z.string().min(1).max(100),
      amount: z.number().int().positive(),
      reference: z.string().trim().min(5).max(160),
      reason,
    })
    .strict(),
]);
export type GroupAction = z.infer<typeof groupActionSchema>;

export function splitAmounts(total: number, count: number, custom?: number[]) {
  if (!Number.isSafeInteger(total) || total < count || count < 1 || count > 30)
    throw new PaymentError(400, "Số người hoặc tổng tiền không hợp lệ.");
  if (count === 1) {
    if (custom && (custom.length !== 1 || custom[0] !== total)) {
      throw new PaymentError(400, "Tổng các phần phải bằng tiền đơn và mỗi phần lớn hơn 0đ.");
    }
    return [total];
  }
  const amounts =
    custom ||
    Array.from(
      { length: count },
      (_, i) => Math.floor(total / count) + (i < total % count ? 1 : 0),
    );
  if (
    amounts.length !== count ||
    amounts.some((a) => !Number.isSafeInteger(a) || a <= 0) ||
    amounts.reduce((a, b) => a + b, 0) !== total
  )
    throw new PaymentError(
      400,
      "Tổng các phần phải bằng tiền đơn và mỗi phần lớn hơn 0đ.",
    );
  return amounts;
}

export function extractGroupCode(content: string) {
  const codes = Array.from(
    // Ngân hàng có thể bỏ khoảng trắng: "SEVQRGP..." vẫn phải nhận ra mã.
    content.replace(/SEVQR/gi, " ").matchAll(/(?<![A-Z0-9])GP([A-F0-9]{24})(?![A-Z0-9])/gi),
    (m) => `GP${m[1].toUpperCase()}`,
  );
  const unique = Array.from(new Set(codes));
  // Reject mixed references rather than accidentally paying a legacy order.
  return unique.length === 1 && !/DATSAN\d/i.test(content) ? unique[0] : null;
}

export function groupTotals(
  shares: {
    amount: number;
    paymentId: string | null;
    cashApprovedAt: Date | null;
  }[],
) {
  const total = shares.reduce((s, v) => s + v.amount, 0);
  const received = shares
    .filter((s) => s.paymentId)
    .reduce((sum, s) => sum + s.amount, 0);
  return {
    total,
    received,
    remaining: total - received,
    canConfirm: shares.every((s) => s.amount === 0 || s.paymentId || s.cashApprovedAt),
  };
}

export function slotTime(
  item: { date: Date; startMin: number },
  endMin?: number,
) {
  return (
    new Date(
      item.date.toISOString().slice(0, 10) + "T00:00:00+07:00",
    ).getTime() +
    (endMin ?? item.startMin) * 60000
  );
}

/** Vé nhận sân chỉ dùng từ 15 phút trước giờ chơi tới khi ô giờ kết thúc. */
export function inCheckInWindow(items: { date: Date; startMin: number; endMin: number }[], now = Date.now()) {
  return items.some((i) => now >= slotTime(i) - 15 * 60000 && now < slotTime(i, i.endMin));
}
function signTicket(prefix: string, scope: string, id: string, nonce: string, secret: string) {
  if (secret.length < 32)
    throw new PaymentError(503, "Chưa cấu hình vé nhận sân.");
  return `${prefix}.${id}.${createHmac("sha256", secret).update(`${scope}:${id}:${nonce}`).digest("hex")}`;
}
function sameTicket(ticket: string, expected: string) {
  const a = Buffer.from(expected);
  const b = Buffer.from(ticket);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function ticketValue(
  share: { id: string; ticketNonce: string },
  secret = process.env.AUTH_SECRET || "",
) {
  return signTicket("GT", "group-ticket", share.id, share.ticketNonce, secret);
}
export function validTicket(
  ticket: string,
  share: { id: string; ticketNonce: string },
) {
  return sameTicket(ticket, ticketValue(share));
}
/** Vé đơn thường: ký theo mã đơn + tài khoản đặt, cùng khóa AUTH_SECRET với vé nhóm. */
export function bookingTicketValue(
  booking: { id: string; userId: string },
  secret = process.env.AUTH_SECRET || "",
) {
  return signTicket("BT", "booking-ticket", booking.id, booking.userId, secret);
}
export function validBookingTicket(
  ticket: string,
  booking: { id: string; userId: string | null },
  secret = process.env.AUTH_SECRET || "",
) {
  return !!booking.userId && sameTicket(ticket, bookingTicketValue({ id: booking.id, userId: booking.userId }, secret));
}
export const bookingIdFromTicket = (ticket: string) => /^BT\.([^.]{1,100})\.[a-f0-9]{64}$/.exec(ticket)?.[1] ?? null;
