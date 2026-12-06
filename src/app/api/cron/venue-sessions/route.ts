import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  autoApproveOverdueCancellations,
  processOverdueAndCompletions,
} from "@/services/venue-session.service";
import { cleanupExpiredBookings } from "@/services/booking-cleanup.service";
import { PaymentError, paymentErrorResponse } from "@/lib/sepay";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    // Không mở tác vụ bảo trì khi môi trường chưa cấu hình secret.
    if (!cronSecret?.trim()) {
      throw new PaymentError(503, "Tác vụ bảo trì chưa được cấu hình xác thực.");
    }
    const supplied = Buffer.from(request.headers.get("authorization") || "", "utf8");
    const expected = Buffer.from(`Bearer ${cronSecret}`, "utf8");
    // So độ dài bytes trước: timingSafeEqual sẽ ném lỗi nếu hai Buffer khác độ dài.
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new PaymentError(401, "Không có quyền thực hiện tác vụ bảo trì.");
    }

    const [sessionResult, cleanupResult, autoApproveResult] = await Promise.all([
      processOverdueAndCompletions(db),
      cleanupExpiredBookings(db),
      autoApproveOverdueCancellations(db),
    ]);

    return NextResponse.json({
      success: true,
      ...sessionResult,
      cleanup: cleanupResult,
      autoApprove: autoApproveResult,
      timestamp: new Date().toISOString(),
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const response = paymentErrorResponse(error);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
}

export async function POST(request: Request) {
  return GET(request);
}
