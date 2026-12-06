import { tool } from "ai";
import { z } from "zod";
import { db } from "../db";
import { bookingDates, formatHour } from "../booking";
import type { Venue } from "../../types/venue";
import { getVenueBySlug, getVenues } from "../../services/venue.service";
import { chatBookingDurationLimits, freeRanges, isChatBookingDate, loadBusyRows } from "../../services/court-availability.service";
import { listPublicCoachCatalog } from "../../services/public-coach-catalog";
import { getPublicOffers } from "../../services/partner.service";
import { listUserBookings } from "../../services/reservation.service";

const venueSummary = (v: Venue) => ({
  name: v.name,
  slug: v.slug,
  address: `${v.address}, ${v.district}, ${v.city}`,
  priceFromPerHour: v.priceFrom,
  rating: Number(v.ratingAvg.toFixed(1)),
  ratingCount: v.ratingCount,
  open: `${formatHour(v.openMin)}–${formatHour(v.closeMin)}`,
  url: `/venues/${v.slug}`,
  bookUrl: `/venues/${v.slug}/book`,
});

const slug = z.string().trim().min(1).max(120).describe("slug của sân, lấy từ searchVenues");

async function safeToolResult<T>(name: string, load: () => Promise<T>) {
  try { return await load(); }
  catch {
    // Chỉ tên công cụ: không log lỗi SDK/Prisma, câu hỏi hoặc dữ liệu tài khoản.
    console.warn(name);
    return { error: "Không thể tải dữ liệu lúc này. Vui lòng thử lại sau." };
  }
}

const publicTools = {
  searchVenues: tool({
    description: "Tìm sân cầu lông theo tên/khu vực/giá. Trả về tối đa 5 sân.",
    inputSchema: z.object({
      query: z.string().trim().max(100).optional().describe("tên sân hoặc từ khóa địa chỉ"),
      district: z.string().trim().max(60).optional().describe("quận/huyện, ví dụ Cầu Giấy"),
      maxPricePerHour: z.number().int().positive().optional(),
      sort: z.enum(["rating", "price_asc"]).optional(),
    }),
    execute: async ({ query, district, maxPricePerHour, sort }) => safeToolResult("searchVenues", async () =>
      (await getVenues({ q: query, district, maxPrice: maxPricePerHour, sort })).slice(0, 5).map(venueSummary)),
  }),

  getVenueDetail: tool({
    description: "Chi tiết một sân: giờ mở cửa, số sân con, bảng giá theo khung giờ, tiện ích, thời hạn tự hủy.",
    inputSchema: z.object({ slug }),
    execute: async ({ slug }) => safeToolResult("getVenueDetail", async () => {
      const v = await getVenueBySlug(slug);
      if (!v) return { error: "Không tìm thấy sân." };
      return {
        ...venueSummary(v),
        description: v.description.slice(0, 300),
        activeCourts: v.courts.filter(c => c.isActive).length,
        amenities: v.amenities,
        selfCancelBeforeHours: v.cancelBeforeHours,
        pricing: v.pricingRules.map(r => ({ days: r.daysOfWeek.map(d => (d === 7 ? "CN" : `T${d + 1}`)).join(","), time: `${formatHour(r.startMin)}–${formatHour(r.endMin)}`, pricePerHour: r.walkInPrice })),
      };
    }),
  }),

  checkAvailability: tool({
    description: "Các dải giá còn trống trong 7 ngày tới và giới hạn đặt trước của cơ sở. Chọn các ô 30 phút liên tục trên cùng courtId, đủ minBookingMinutes và không vượt maxBookingMinutes; một dải giá có thể ngắn hơn thời lượng tối thiểu.",
    inputSchema: z.object({ slug, date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD") }),
    execute: async ({ slug, date }) => safeToolResult("checkAvailability", async () => {
      const now = new Date();
      if (!bookingDates(now).some(d => d.value === date)) return { error: "Chỉ xem được lịch trống trong 7 ngày tới." };
      const stored = await db.venue.findFirst({
        where: { slug, status: "ACTIVE" },
        include: { courts: { orderBy: { sortOrder: "asc" } }, pricing: true },
      });
      if (!stored || stored.status !== "ACTIVE") return { error: "Cơ sở này chưa mở đặt sân trực tuyến." };
      if (!isChatBookingDate(stored, date, now)) return { error: "Ngày này nằm ngoài thời hạn đặt trước của cơ sở." };
      const v = {
        ...stored, pricingRules: stored.pricing,
        courts: stored.courts.map(c => ({ ...c, surface: c.surface || "", isActive: c.status === "ACTIVE" })),
      };
      const [items, blocks] = await loadBusyRows(db, v.id, new Date(`${date}T00:00:00Z`), now);
      return {
        venue: v.name, date, ...chatBookingDurationLimits(v),
        freeRanges: freeRanges(v, date, [...items, ...blocks], now), bookUrl: `/venues/${v.slug}/book`,
      };
    }),
  }),

  searchCoaches: tool({
    description: "Tìm huấn luyện viên theo từ khóa, chuyên môn hoặc khu vực. Trả về tối đa 5 HLV.",
    inputSchema: z.object({
      query: z.string().trim().max(100).optional(),
      specialty: z.string().trim().max(60).optional(),
      district: z.string().trim().max(60).optional(),
    }),
    execute: async ({ query, specialty, district }) => safeToolResult("searchCoaches", async () => {
      const { coaches } = await listPublicCoachCatalog(db, { q: query, specialty, district, limit: 5 });
      return coaches.map(c => ({
        name: c.name,
        specialties: c.specialties,
        experienceYears: c.experienceYears,
        hourlyRate: c.hourlyRate,
        bio: c.bio?.slice(0, 200) ?? null,
        venues: c.venues.map(v => v.name),
        url: `/coaches/${c.id}`,
      }));
    }),
  }),

  getOffers: tool({
    description: "Các ưu đãi/mã giảm giá đang áp dụng.",
    inputSchema: z.object({}),
    execute: async () => safeToolResult("getOffers", async () =>
      (await getPublicOffers(db, { limit: 5 })).map(o => ({
        title: o.title,
        code: o.voucherCode,
        discount: o.voucherType === "PERCENT" ? `${o.voucherValue}%${o.maxDiscount ? ` (tối đa ${o.maxDiscount}đ)` : ""}` : `${o.voucherValue}đ`,
        minAmount: o.minAmount,
        validTo: o.validTo.slice(0, 10),
        partner: o.partnerName,
      }))),
  }),
};

type UserBooking = Awaited<ReturnType<typeof listUserBookings>>[number];
const bookingSummary = (b: UserBooking) => ({
  code: b.code,
  venue: b.venueName,
  status: b.status,
  paymentStatus: b.paymentStatus,
  total: b.total,
  slots: b.items.map(i => `${i.date} ${formatHour(i.startMin)}–${formatHour(i.endMin)} ${i.courtName}`),
  coach: b.coach?.coachName ?? null,
  cancelRequested: Boolean(b.cancelRequestedAt),
  refundCompleted: Boolean(b.refundCompletedAt),
  url: "/bookings",
});

/** userId chỉ lấy từ cookie phiên ở route, không bao giờ từ input của model. */
export function chatTools(userId: string | null) {
  if (!userId) return publicTools;
  return {
    ...publicTools,
    getMyBookings: tool({
      description: "Danh sách 10 đơn đặt sân gần nhất của khách đang đăng nhập.",
      inputSchema: z.object({}),
      execute: async () => safeToolResult("getMyBookings", async () => (await listUserBookings(db, userId)).slice(0, 10).map(bookingSummary)),
    }),
    getBookingDetail: tool({
      description: "Chi tiết một đơn đặt sân của khách đang đăng nhập theo mã đơn.",
      inputSchema: z.object({ code: z.string().trim().min(3).max(40) }),
      execute: async ({ code }) => safeToolResult("getBookingDetail", async () => {
        const b = (await listUserBookings(db, userId)).find(x => x.code.toUpperCase() === code.toUpperCase());
        return b ? bookingSummary(b) : { error: "Không tìm thấy đơn này trong tài khoản của bạn." };
      }),
    }),
  };
}
