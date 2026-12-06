import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requirePaymentUser } from "@/lib/payment-session";
import { PaymentError, paymentErrorResponse } from "@/lib/sepay";
import {
  analyzeCancellationTime,
  checkSelfCancellationEligibility,
  evaluateCancellationPolicy,
  resolveEffectivePolicyContext,
} from "@/lib/cancellation-policy";
import { refundLedger } from "@/services/refund.service";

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
      select: { id: true, role: true, status: true },
    });

    if (!actor || actor.status !== "ACTIVE") {
      throw new PaymentError(403, "Tài khoản của bạn đã bị khóa hoặc không hoạt động.");
    }

    const booking = await db.booking.findFirst({
      where: { code: params.code },
      include: {
        venue: { select: { id: true, name: true, ownerId: true, cancelBeforeHours: true } },
        group: { select: { id: true, policyVersion: true, closedAt: true } },
        items: {
          select: {
            id: true,
            courtId: true,
            date: true,
            startMin: true,
            endMin: true,
            price: true,
            status: true,
          },
        },
      },
    });

    if (!booking) {
      throw new PaymentError(404, "Không tìm thấy đơn đặt sân.");
    }

    // Phân quyền: chủ đơn, nhân viên hoặc admin
    const isBooker = booking.userId === actor.id;
    const isOwnerOrAdmin = actor.role === "ADMIN" || booking.venue.ownerId === actor.id;
    if (!isBooker && !isOwnerOrAdmin) {
      const staff = await db.venueStaff.findFirst({
        where: { userId: actor.id, venueId: booking.venue.id, isActive: true },
      });
      if (!staff) {
        throw new PaymentError(403, "Bạn không có quyền xem thông tin đơn này.");
      }
    }

    const now = new Date();
    const timeInfo = analyzeCancellationTime(booking.items, now);
    const ledger = await refundLedger(db, booking.id);
    const isPaid =
      ledger.received > 0 ||
      ["PAID", "PARTIALLY_PAID", "REFUND_PENDING", "REFUNDED"].includes(booking.paymentStatus);

    const policyContext = resolveEffectivePolicyContext(booking, booking.group);
    const eligibility = checkSelfCancellationEligibility({
      status: booking.status,
      cancelRequestedAt: booking.cancelRequestedAt,
      items: booking.items,
      cancelBeforeHours: booking.venue.cancelBeforeHours,
      hasPaidMoney: isPaid,
      isOwnerOrAdmin: !isBooker && isOwnerOrAdmin,
      now,
    });

    const canCancel = eligibility.allowed;

    let refundRate: number;
    let expectedRefundAmount: number;
    let nonRefundableAmount: number;
    let calculationSummary: string;

    if (booking.status === "PENDING_PAYMENT" && booking.group) {
      refundRate = 100;
      expectedRefundAmount = ledger.courtAvailable;
      nonRefundableAmount = 0;
      calculationSummary =
        "Đơn nhóm chưa xác nhận: Trưởng nhóm chủ động hủy được hoàn 100% tiền sân thực thu hợp lệ sau khi duyệt.";
    } else {
      const policy = evaluateCancellationPolicy(booking.items, ledger.courtAvailable, {
        policyVersion: policyContext.policyVersion,
        minTierHours: policyContext.minTierHours,
        customerTier: policyContext.customerTier,
        now,
      });
      refundRate = policy.refundRate;
      expectedRefundAmount = policy.expectedRefundAmount;
      nonRefundableAmount = policy.nonRefundableAmount;
      calculationSummary = policy.calculation.summary;
    }

    const cannotCancelReason = !canCancel ? eligibility.reason || null : null;
    const isZeroRefund = canCancel && refundRate === 0 && ledger.courtAvailable > 0;

    return NextResponse.json({
      success: true,
      bookingCode: booking.code,
      venueName: booking.venue.name,
      status: booking.status,
      paymentStatus: booking.paymentStatus,
      isGroup: Boolean(booking.group),
      cancelBeforeHours: booking.venue.cancelBeforeHours ?? 6,
      canCancel,
      cannotCancelReason,
      firstSlotStartsAt: timeInfo?.firstSlotStartsAt.toISOString() || null,
      firstSlotDateStr: timeInfo?.firstSlotDateStr || "",
      firstSlotTimeStr: timeInfo?.firstSlotTimeStr || "",
      hoursRemaining: timeInfo ? Math.round(timeInfo.diffHours * 10) / 10 : 0,
      isPastOrStarted: timeInfo?.isPastOrStarted || false,
      totalReceived: ledger.received,
      previouslyApproved: ledger.approved,
      forfeitedCoachFee: ledger.forfeitedCoachFee,
      availableToRefund: ledger.courtAvailable,
      totalAvailable: ledger.available,
      refundRate,
      expectedRefundAmount,
      nonRefundableAmount,
      policyVersion: policyContext.policyVersion,
      customerTier: policyContext.customerTier,
      refundTierCutoffHours: policyContext.minTierHours,
      calculationSummary,
      isZeroRefund,
      warning: isZeroRefund
        ? `CẢNH BÁO: Đơn hủy dưới ${policyContext.minTierHours} giờ trước giờ chơi sẽ có mức hoàn dự kiến là 0% theo chính sách áp dụng.`
        : null,
    });
  } catch (error) {
    return paymentErrorResponse(error);
  }
}

