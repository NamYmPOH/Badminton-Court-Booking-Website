import type { PrismaClient } from "@prisma/client";
import type { Venue } from "../types/venue";
import { formatHour, isPastSlot, slotPrice } from "../lib/booking";

/** Ô giờ đang bận (đơn đã xác nhận, đơn giữ chỗ còn hạn) và ô bị khóa của một cơ sở trong một ngày. */
export function loadBusyRows(database: PrismaClient, venueId: string, date: Date, now: Date) {
  return Promise.all([
    database.bookingItem.findMany({
      where: {
        court: { venueId },
        date,
        status: { in: ["HELD", "CONFIRMED"] },
        booking: {
          OR: [
            { status: { in: ["CONFIRMED", "CHECKED_IN", "COMPLETED", "NO_SHOW"] } },
            { status: "PENDING_PAYMENT", expiresAt: { gt: now } },
          ],
        },
      },
      select: {
        courtId: true,
        startMin: true,
        endMin: true,
        status: true,
        booking: {
          select: {
            status: true,
            expiresAt: true,
            userId: true,
            code: true,
            group: { select: { inviteToken: true, closedAt: true } },
          },
        },
      },
    }),
    database.courtBlock.findMany({
      where: { court: { venueId }, date },
      select: { courtId: true, startMin: true, endMin: true },
    }),
  ]);
}

export interface FreeRange { from: string; to: string; freeCourts: number; pricePerHour: number }

/** Gộp các ô 30 phút còn trống (cùng số sân trống và cùng giá) thành khoảng giờ dễ đọc. */
export function freeRanges(
  venue: Pick<Venue, "openMin" | "closeMin" | "pricingRules" | "courts">,
  date: string,
  busy: { courtId: string; startMin: number; endMin: number }[],
  now = new Date(),
): FreeRange[] {
  const courts = venue.courts.filter(c => c.isActive);
  const ranges: FreeRange[] = [];
  for (let start = venue.openMin; start + 30 <= venue.closeMin; start += 30) {
    const price = slotPrice(venue, date, start, start + 30);
    if (price === null || isPastSlot(date, start, now)) continue;
    const freeCourts = courts.filter(c => !busy.some(b => b.courtId === c.id && b.startMin < start + 30 && b.endMin > start)).length;
    if (!freeCourts) continue;
    const pricePerHour = price * 2;
    const last = ranges[ranges.length - 1];
    if (last && last.to === formatHour(start) && last.freeCourts === freeCourts && last.pricePerHour === pricePerHour) last.to = formatHour(start + 30);
    else ranges.push({ from: formatHour(start), to: formatHour(start + 30), freeCourts, pricePerHour });
  }
  return ranges;
}
