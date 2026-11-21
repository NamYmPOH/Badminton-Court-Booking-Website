import { db } from "@/lib/db";
import { requirePaymentUser } from "@/lib/payment-session";
import { bookingRequestSchema } from "@/lib/booking-request";
import { PaymentError, paymentErrorResponse, readPaymentBody } from "@/lib/sepay";
import { bookingDetails, createReservation, publicBooking } from "@/services/reservation.service";
import { assertSameOrigin } from "@/lib/admin-policy";
import { rateLimitIp, rateLimitIdentifier, rateLimitErrorResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const userId = await requirePaymentUser();
    await rateLimitIp(request, "BOOKING_IP");
    await rateLimitIdentifier("BOOKING_USER", userId);
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { role: true, status: true },
    });
    if (!user || user.status !== "ACTIVE") {
      throw new PaymentError(403, "Tài khoản không hoạt động.");
    }
    if (user.role === "STAFF") {
      throw new PaymentError(403, "Tài khoản nhân viên không sử dụng luồng đặt sân online cá nhân.");
    }
    const raw = await readPaymentBody(request, 16384);
    let body: unknown;
    try { body = JSON.parse(raw.toString("utf8")); } catch { throw new PaymentError(400, "JSON không hợp lệ."); }
    const parsed = bookingRequestSchema.safeParse(body);
    if (!parsed.success) throw new PaymentError(400, "Thông tin đặt sân không hợp lệ.");
    const booking = await createReservation(db, userId, parsed.data);
    return Response.json({ success: true, booking: publicBooking(booking) }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return rateLimitErrorResponse(error) ?? paymentErrorResponse(error); }
}

export async function GET() {
  try {
    const userId = await requirePaymentUser();
    const bookings = await db.booking.findMany({ where: { OR: [{ userId }, { group: { shares: { some: { userId } } } }] }, include: bookingDetails, orderBy: { createdAt: "desc" }, take: 100 });
    return Response.json({ success: true, bookings: bookings.map(b => { const data = publicBooking(b); return b.userId === userId ? data : { ...data, contactName: "", contactPhone: "", note: null, canReview: false }; }) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return paymentErrorResponse(error); }
}
