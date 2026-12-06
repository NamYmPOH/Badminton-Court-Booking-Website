import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requirePaymentUser } from "@/lib/payment-session";
import { PaymentError, paymentErrorResponse } from "@/lib/sepay";
import { previewCustomerCoachCancellation } from "@/services/coach.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: { code: string } }
) {
  try {
    const userId = await requirePaymentUser();
    const actor = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true },
    });
    if (!actor || actor.status !== "ACTIVE") {
      throw new PaymentError(403, "Tài khoản của bạn đã bị khóa hoặc chưa kích hoạt.");
    }

    const coachBookingId =
      new URL(request.url).searchParams.get("coachBookingId") || undefined;
    const preview = await previewCustomerCoachCancellation(
      db,
      actor.id,
      params.code,
      coachBookingId
    );

    return NextResponse.json(
      { success: true, ...preview },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    return paymentErrorResponse(error);
  }
}
