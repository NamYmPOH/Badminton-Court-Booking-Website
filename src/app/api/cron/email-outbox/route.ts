import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { PaymentError, paymentErrorResponse } from "@/lib/sepay";
import { processPendingEmailOutbox } from "@/services/booking-email.service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret?.trim()) {
      throw new PaymentError(503, "Tác vụ gửi email nền chưa được cấu hình xác thực.");
    }

    const supplied = Buffer.from(request.headers.get("authorization") || "", "utf8");
    const expected = Buffer.from(`Bearer ${cronSecret}`, "utf8");
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      throw new PaymentError(401, "Không có quyền thực hiện tác vụ gửi email nền.");
    }

    const outbox = await processPendingEmailOutbox(db);

    return NextResponse.json(
      {
        success: true,
        outbox,
        timestamp: new Date().toISOString(),
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    const response = paymentErrorResponse(error);
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  }
}

export async function POST(request: Request) {
  return GET(request);
}
