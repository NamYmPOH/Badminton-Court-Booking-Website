import type { PrismaClient } from "@prisma/client";
import type { Venue } from "../types/venue";
import { bookingDates, formatHour, isPastSlot, slotPrice } from "../lib/booking";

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

export interface BookingLimits { advanceDays: number; minBookingMin: number; maxBookingMin: number }
type AvailabilityVenue = Pick<Venue, "openMin" | "closeMin" | "pricingRules" | "courts"> & Partial<BookingLimits>;
export interface FreeRange { from: string; to: string; freeCourts: number; pricePerHour: number; courtIds: string[] }

/** Giao diện chatbot giữ cửa sổ 7 ngày; giới hạn cơ sở tính cả hôm nay, không gồm ngày advanceDays. */
export function isChatBookingDate(venue: Partial<BookingLimits>, date: string, now = new Date()) {
  const delta = bookingDates(now).findIndex(day => day.value === date);
  return delta >= 0 && delta < (venue.advanceDays ?? 7);
}

export function chatBookingDurationLimits(venue: Partial<BookingLimits>) {
  return {
    minBookingMinutes: Math.max(30, Math.ceil((venue.minBookingMin ?? 30) / 30) * 30),
    maxBookingMinutes: Math.min(8 * 30, Math.floor((venue.maxBookingMin ?? 240) / 30) * 30),
  };
}

/** Dải giá gộp khi cùng tập sân trống; mỗi ô phải thuộc một lượt chơi hợp lệ trên cùng sân. */
export function freeRanges(
  venue: AvailabilityVenue,
  date: string,
  busy: { courtId: string; startMin: number; endMin: number }[],
  now = new Date(),
): FreeRange[] {
  if (!isChatBookingDate(venue, date, now)) return [];
  const { minBookingMinutes, maxBookingMinutes } = chatBookingDurationLimits(venue);
  if (!Number.isFinite(minBookingMinutes) || !Number.isFinite(maxBookingMinutes) || minBookingMinutes > maxBookingMinutes) return [];
  const courts = venue.courts.filter(c => c.isActive).sort((a, b) => a.id.localeCompare(b.id));
  const slots: { start: number; price: number | null; eligible: Set<string> }[] = [];
  for (let start = venue.openMin; start + 30 <= venue.closeMin; start += 30) {
    const price = slotPrice(venue, date, start, start + 30);
    slots.push({ start, price: price !== null && price > 0 && !isPastSlot(date, start, now) ? price : null, eligible: new Set() });
  }
  for (const court of courts) {
    let run: number[] = [];
    const flush = () => {
      if (run.length * 30 >= minBookingMinutes) {
        for (const index of run) slots[index].eligible.add(court.id);
      }
      run = [];
    };
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index];
      if (slot.price === null || busy.some(b => b.courtId === court.id && b.startMin < slot.start + 30 && b.endMin > slot.start)) flush();
      else run.push(index);
    }
    flush();
  }
  const ranges: FreeRange[] = [];
  const starts: number[] = [];
  for (const slot of slots) {
    const courtIds = Array.from(slot.eligible);
    if (slot.price === null || !courtIds.length) continue;
    const last = ranges[ranges.length - 1];
    const pricePerHour = slot.price * 2;
    if (last && last.to === formatHour(slot.start) && last.pricePerHour === pricePerHour
      && last.courtIds.join("\0") === courtIds.join("\0")
      && slot.start + 30 - starts[starts.length - 1] <= maxBookingMinutes) last.to = formatHour(slot.start + 30);
    else {
      ranges.push({ from: formatHour(slot.start), to: formatHour(slot.start + 30), freeCourts: courtIds.length, pricePerHour, courtIds });
      starts.push(slot.start);
    }
  }
  return ranges;
}
