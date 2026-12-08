import type { PrismaClient } from "@prisma/client";
import { db } from "../lib/db";

export const COACH_REMINDER_LEAD_MS = 60 * 60 * 1000;

const timeFormat = new Intl.DateTimeFormat("vi-VN", {
  timeZone: "Asia/Ho_Chi_Minh",
  hour: "2-digit",
  minute: "2-digit",
  day: "2-digit",
  month: "2-digit",
});

/**
 * Gửi thông báo cho HLV và học viên với các buổi dạy bắt đầu trong vòng 1 giờ tới.
 * Mỗi buổi chỉ được "nhận" một lần qua updateMany(reminderSentAt = null), nên cron
 * chạy lặp hoặc chạy song song cũng không tạo thông báo trùng.
 * Truyền userId để chỉ quét các buổi liên quan tới người dùng đó (dùng khi tải thông báo).
 */
export async function sendDueCoachReminders(
  database: PrismaClient = db,
  options: { now?: Date; userId?: string; limit?: number } = {}
) {
  const now = options.now ?? new Date();
  const horizon = new Date(now.getTime() + COACH_REMINDER_LEAD_MS);

  const due = await database.coachBooking.findMany({
    where: {
      status: "CONFIRMED",
      reminderSentAt: null,
      startsAt: { gt: now, lte: horizon },
      ...(options.userId
        ? {
            OR: [
              { coach: { userId: options.userId } },
              { bookingItem: { booking: { userId: options.userId } } },
            ],
          }
        : {}),
    },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      coach: { select: { userId: true, user: { select: { name: true } } } },
      bookingItem: {
        select: {
          court: { select: { name: true, venue: { select: { name: true } } } },
          booking: { select: { code: true, userId: true, customerName: true } },
        },
      },
    },
    orderBy: { startsAt: "asc" },
    take: options.limit ?? 200,
  });

  let sent = 0;
  for (const item of due) {
    const { court, booking } = item.bookingItem;
    const when = `${timeFormat.format(item.startsAt)} – ${timeFormat.format(item.endsAt)}`;
    const place = `${court.name} · ${court.venue.name}`;
    const data = { coachBookingId: item.id, bookingCode: booking.code, startsAt: item.startsAt.toISOString() };

    const notifications = [
      {
        userId: item.coach.userId,
        type: "BOOKING_REMINDER" as const,
        title: "Sắp đến giờ dạy",
        body: `Buổi dạy với ${booking.customerName} bắt đầu lúc ${when} tại ${place}.`,
        data: { ...data, audience: "COACH" },
      },
      ...(booking.userId && booking.userId !== item.coach.userId
        ? [
            {
              userId: booking.userId,
              type: "BOOKING_REMINDER" as const,
              title: "Sắp đến giờ học với HLV",
              body: `Buổi học với HLV ${item.coach.user.name} bắt đầu lúc ${when} tại ${place}.`,
              data: { ...data, audience: "CUSTOMER" },
            },
          ]
        : []),
    ];

    const claimed = await database.$transaction(async (tx) => {
      const claim = await tx.coachBooking.updateMany({
        where: { id: item.id, reminderSentAt: null },
        data: { reminderSentAt: now },
      });
      if (claim.count !== 1) return false;
      await tx.notification.createMany({ data: notifications });
      return true;
    });
    if (claimed) sent += 1;
  }

  return { checked: due.length, sent };
}
