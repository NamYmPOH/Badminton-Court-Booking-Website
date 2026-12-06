import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requirePaymentUser } from "@/lib/payment-session";
import { assertSameOrigin } from "@/lib/admin-policy";
import { PaymentError, paymentErrorResponse, readPaymentBody } from "@/lib/sepay";
import { cancelCoachBookingByCustomer } from "@/services/coach.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cancelCoachSchema = z
  .object({
    reason: z.string().trim().min(5, "Vui lòng nhập lý do hủy ít nhất 5 ký tự.").max(500),
    coachBookingId: z.string().min(1).max(100).optional(),
  })
  .strict();

export async function POST(
  request: Request,
  { params }: { params: { code: string } }
) {
  try {
    assertSameOrigin(request);
    const userId = await requirePaymentUser();
    const actor = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true },
    });
    if (!actor || actor.status !== "ACTIVE") {
      throw new PaymentError(403, "Tài khoản của bạn đã bị khóa hoặc chưa kích hoạt.");
    }

    const raw = await readPaymentBody(request, 2048);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new PaymentError(400, "JSON không hợp lệ.");
    }

    const parsed = cancelCoachSchema.safeParse(body);
    if (!parsed.success) {
      throw new PaymentError(
        400,
        parsed.error.issues[0]?.message || "Thông tin hủy buổi HLV không hợp lệ."
      );
    }

    const result = await cancelCoachBookingByCustomer(
      db,
      actor.id,
      params.code,
      parsed.data.reason,
      parsed.data.coachBookingId
    );

    return NextResponse.json(result);
  } catch (error) {
    return paymentErrorResponse(error);
  }
}
