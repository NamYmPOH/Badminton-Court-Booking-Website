import type { NotificationType, Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;
export type BookingEvent = "PAID" | "CANCELLED" | "REFUNDED" | "RESCHEDULED";

const EVENTS: Record<BookingEvent, { type: NotificationType; title: string }> = {
  PAID: { type: "BOOKING_CONFIRMED", title: "Đặt sân thành công" },
  CANCELLED: { type: "BOOKING_CANCELLED", title: "Đơn đã bị hủy" },
  REFUNDED: { type: "SYSTEM", title: "Đã hoàn tiền" },
  RESCHEDULED: { type: "SYSTEM", title: "Đơn đã đổi lịch" },
};

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** Thông báo cho chủ tài khoản của đơn thường; đơn nhóm đã có thông báo riêng theo từng phần. */
export async function notifyBookingEvent(tx: Tx, bookingId: string, event: BookingEvent, note?: string) {
  if (!tx.notification) return;
  const booking = await tx.booking.findUnique({
    where: { id: bookingId },
    include: {
      venue: { select: { name: true } },
      group: { select: { id: true } },
      items: { where: { status: { in: ["HELD", "CONFIRMED"] } }, include: { court: { select: { name: true } } } },
    },
  });
  if (!booking?.userId || booking.group) return;
  const items = [...(booking.items ?? [])].sort((a, b) => +a.date - +b.date || a.startMin - b.startMin);
  // Gộp các ô liền nhau theo sân + ngày để nội dung gọn: "Sân 1 · 2026-12-09 09:00–10:00".
  const runs: { key: string; start: number; end: number }[] = [];
  for (const it of items) {
    const key = `${it.court?.name ?? "Sân"} · ${new Date(it.date).toISOString().slice(0, 10)}`;
    const last = runs.at(-1);
    if (last?.key === key && last.end === it.startMin) last.end = it.endMin;
    else runs.push({ key, start: it.startMin, end: it.endMin });
  }
  const slots = runs.map((r) => `${r.key} ${hhmm(r.start)}–${hhmm(r.end)}`);
  const { type, title } = EVENTS[event];
  const url = `/payment/result?booking=${encodeURIComponent(booking.code)}`;
  await tx.notification.create({
    data: {
      userId: booking.userId,
      type,
      title: `${title} · ${booking.code}`,
      body: [booking.venue?.name, slots.join("; "), note].filter(Boolean).join(" · "),
      data: { tag: `BOOKING_${event}`, bookingId: booking.id, bookingCode: booking.code, url },
    },
  });
}
