import { randomInt } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { type BookingRequest, priceBooking } from "../lib/booking-request";
import { buildVietQrPayload, createVietQrUrl, PaymentError, type SepayConfig } from "../lib/sepay";
import { serializable } from "./sepay.service";
import { canPayBooking } from "../lib/booking-payment";
import { hasFinishedPlaying } from "../lib/review-policy";
import { HOLD_TTL_SECONDS } from "../lib/config/constants";
import {
  CANCELLATION_POLICY_VERSION,
  resolveCustomerTierSnapshot,
  resolveEffectivePolicyContext,
} from "../lib/cancellation-policy";
import { isLateReceiptTxnRef } from "./refund.service";

export const bookingDetails = {
  review: { select: { id: true, rating: true, comment: true } },
  venue: true,
  group: { select: { inviteToken: true, policyVersion: true, closedAt: true } },
  payments: {
    where: { status: { in: ["PAID", "REFUND_PENDING", "REFUNDED"] as Array<"PAID" | "REFUND_PENDING" | "REFUNDED"> } },
    include: { groupRefund: true },
    orderBy: { id: "asc" as const },
  },
  items: {
    include: {
      court: true,
      coachBooking: {
        include: {
          coach: {
            include: {
              user: {
                select: {
                  name: true,
                  image: true,
                  phone: true,
                },
              },
            },
          },
        },
      },
    },
  },
  priceLines: true,
  rescheduleHistory: {
    orderBy: { createdAt: "desc" },
    select: { id: true, actorName: true, priceDifference: true, reason: true, createdAt: true },
  },
  transferHistory: {
    orderBy: { transferredAt: "desc" },
    select: { id: true, senderName: true, receiverName: true, receiverPhone: true, note: true, transferredAt: true },
  },
  incidentRequests: {
    orderBy: { createdAt: "desc" },
    select: { id: true, incidentType: true, requestType: true, description: true, status: true, refundRate: true, refundAmount: true, adminNote: true, confirmedAt: true, createdAt: true },
  },
} satisfies Prisma.BookingInclude;

type StoredBooking = Prisma.BookingGetPayload<{ include: typeof bookingDetails }>;

export function publicBooking(booking: StoredBooking, config?: SepayConfig) {
  const expired = booking.status === "PENDING_PAYMENT" && (!booking.expiresAt || booking.expiresAt <= new Date());
  const effectiveStatus = expired ? "EXPIRED" : booking.status;
  const payable = !booking.group && canPayBooking(booking);

  const coachItem = booking.items?.find((i) => i.coachBooking);
  const coach = coachItem?.coachBooking
    ? {
        id: coachItem.coachBooking.id,
        coachId: coachItem.coachBooking.coachId,
        coachName: coachItem.coachBooking.coach.user.name,
        coachPhone: coachItem.coachBooking.coach.user.phone,
        fee: coachItem.coachBooking.fee,
        hourlyRateSnapshot: coachItem.coachBooking.hourlyRateSnapshot,
        status: coachItem.coachBooking.status,
        startsAt: coachItem.coachBooking.startsAt?.toISOString?.() || null,
        endsAt: coachItem.coachBooking.endsAt?.toISOString?.() || null,
        cancelledAt: coachItem.coachBooking.cancelledAt?.toISOString?.() || null,
        cancelReason: coachItem.coachBooking.cancelReason || null,
        cancelledBy: coachItem.coachBooking.cancelledBy || null,
        cancelPolicyRate: coachItem.coachBooking.cancelPolicyRate ?? null,
        refundAmount: coachItem.coachBooking.refundAmount ?? 0,
        forfeitedFee: coachItem.coachBooking.forfeitedFee ?? 0,
      }
    : null;

  const priceLines = booking.priceLines
    ? booking.priceLines.map((p) => ({
        id: p.id,
        type: p.type,
        amount: p.amount,
        label: p.label,
      }))
    : [];

  const rawPayments = Array.isArray(booking.payments) ? booking.payments : [];
  const receipts = rawPayments.filter((p) => !p.txnRef.startsWith("REFUND-"));
  const bookingReceipts = receipts.filter((p) => !isLateReceiptTxnRef(p.txnRef));
  const lateReceipts = receipts.filter((p) => isLateReceiptTxnRef(p.txnRef));
  let paidTotal = bookingReceipts.reduce((sum, p) => sum + p.amount, 0);
  if (paidTotal === 0 && booking.paymentStatus === "PAID") {
    paidTotal = booking.total;
  }
  const refunds = receipts.flatMap((p) => (p.groupRefund ? [p.groupRefund] : []));
  const refundApproved = refunds.reduce((sum, r) => sum + r.amount, 0);
  const refundCompleted = refunds.reduce((sum, r) => sum + r.completedAmount, 0);
  const refundPending = Math.max(0, refundApproved - refundCompleted);
  const latePaymentTotal = lateReceipts.reduce((sum, p) => sum + p.amount, 0);
  const forfeitedCoachFee = coach?.status === "CANCELLED" ? coach.forfeitedFee : 0;
  const coachRemovedFee =
    coach?.status === "CANCELLED"
      ? Math.max(0, coach.fee - forfeitedCoachFee)
      : 0;
  const remainingDue = ["CANCELLED", "EXPIRED"].includes(effectiveStatus)
    ? 0
    : Math.max(0, booking.total - paidTotal);

  let refundStage:
    | "NONE"
    | "PENDING_APPROVAL"
    | "APPROVED_WAITING_DISBURSEMENT"
    | "PARTIALLY_DISBURSED"
    | "REFUNDED"
    | "CANCELLED_NO_REFUND" = "NONE";
  if (booking.cancelRequestedAt && !booking.cancelApprovedAt) {
    refundStage = "PENDING_APPROVAL";
  } else if (refundPending > 0) {
    refundStage = refundCompleted > 0 ? "PARTIALLY_DISBURSED" : "APPROVED_WAITING_DISBURSEMENT";
  } else if (refundApproved > 0 && refundPending === 0) {
    refundStage = "REFUNDED";
  } else if (
    booking.cancelApprovedAt &&
    (booking.refundAmountApproved === 0 || refundApproved === 0)
  ) {
    refundStage = "CANCELLED_NO_REFUND";
  }

  const policyContext = resolveEffectivePolicyContext(booking);

  return {
    id: booking.id,
    code: booking.code,
    review: booking.review || null,
    canReview: !booking.review && hasFinishedPlaying(booking),
    venueId: booking.venueId,
    venueName: booking.venue?.name || "",
    venueAddress: booking.venue?.address || "",
    venueSlug: booking.venue?.slug || "",
    cancelBeforeHours: booking.venue?.cancelBeforeHours ?? 4,
    status: effectiveStatus,
    cancelRequestedAt: booking.cancelRequestedAt?.toISOString() || null,
    cancelApprovedAt: booking.cancelApprovedAt?.toISOString() || null,
    cancelReviewDueAt: booking.cancelRequestedAt ? new Date(booking.cancelRequestedAt.getTime() + 86400000).toISOString() : null,
    cancelReason: booking.cancelReason || null,
    cancelOrigin: booking.cancelOrigin || null,
    cancelExpectedRate: booking.cancelExpectedRate ?? null,
    cancelExpectedAmount: booking.cancelExpectedAmount ?? null,
    cancelNonRefundable: booking.cancelNonRefundable ?? null,
    cancelPolicyVersion: booking.cancelPolicyVersion || null,
    policyVersion: policyContext.policyVersion,
    customerTier: policyContext.customerTier,
    refundTierCutoffHours: policyContext.minTierHours,
    reconciliationRequired: booking.reconciliationRequired ?? false,
    reconciliationNote: booking.reconciliationNote || null,
    cancelCalculation: (booking.cancelCalculation as Record<string, unknown>) || null,
    cancelFirstSlotStartsAt: booking.cancelFirstSlotStartsAt?.toISOString() || null,
    refundAmountApproved: booking.refundAmountApproved ?? null,
    refundCompletedAt: booking.refundCompletedAt?.toISOString() || null,
    transfereeName: booking.transfereeName || null,
    transfereePhone: booking.transfereePhone || null,
    transfereeNote: booking.transfereeNote || null,
    transferredAt: booking.transferredAt?.toISOString() || null,
    paymentStatus: booking.paymentStatus,
    paymentMethod: booking.paymentMethod === "CASH" ? "AT_VENUE" : "BANK_TRANSFER",
    canChoosePayment: payable,
    groupToken: booking.group?.inviteToken || null,
    subtotal: booking.subtotal,
    discount: booking.discount,
    total: booking.total,
    financialSummary: {
      total: booking.total,
      paidTotal,
      remainingDue,
      coachRemovedFee,
      forfeitedCoachFee,
      refundApproved,
      refundCompleted,
      refundPending,
      latePaymentTotal,
      refundStage,
    },
    contactName: booking.customerName,
    contactPhone: booking.customerPhone,
    note: booking.note,
    expiresAt: booking.expiresAt?.toISOString() || "",
    createdAt: booking.createdAt ? (booking.createdAt instanceof Date ? booking.createdAt.toISOString() : String(booking.createdAt)) : "",
    items: (booking.items || []).map((item) => ({
      ...item,
      date: item.date instanceof Date ? item.date.toISOString().slice(0, 10) : String(item.date).slice(0, 10),
      courtName: item.court?.name || "",
      court: undefined,
      coachBooking: undefined,
    })),
    priceLines,
    coach,
    qrUrl: payable && config
      ? createVietQrUrl(
          booking.total,
          config.SEPAY_BANK_GATEWAY.toLowerCase().includes("vietinbank") ? `SEVQR ${booking.code}` : booking.code,
          config
        )
      : null,
    qrCleanUrl: payable && config
      ? createVietQrUrl(
          booking.total,
          config.SEPAY_BANK_GATEWAY.toLowerCase().includes("vietinbank") ? `SEVQR ${booking.code}` : booking.code,
          config,
          "qr_only"
        )
      : null,
    qrPayload: payable && config
      ? buildVietQrPayload(
          config.BANK_BIN,
          config.BANK_ACCOUNT_NO,
          booking.total,
          config.SEPAY_BANK_GATEWAY.toLowerCase().includes("vietinbank") ? `SEVQR ${booking.code}` : booking.code
        )
      : null,
    paymentReference: config && config.SEPAY_BANK_GATEWAY.toLowerCase().includes("vietinbank")
      ? `SEVQR ${booking.code}`
      : booking.code,
    bank: payable && config ? { name: config.SEPAY_BANK_GATEWAY, accountNo: config.BANK_ACCOUNT_NO, accountName: config.BANK_ACCOUNT_NAME } : null,
    rescheduleHistory: (booking.rescheduleHistory || []).map((r) => ({
      ...r,
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    })),
    transferHistory: (booking.transferHistory || []).map((t) => ({
      ...t,
      transferredAt: t.transferredAt instanceof Date ? t.transferredAt.toISOString() : String(t.transferredAt),
    })),
    incidentRequests: (booking.incidentRequests || []).map((i) => ({
      ...i,
      confirmedAt: i.confirmedAt instanceof Date ? i.confirmedAt.toISOString() : i.confirmedAt ? String(i.confirmedAt) : null,
      createdAt: i.createdAt instanceof Date ? i.createdAt.toISOString() : String(i.createdAt),
    })),
  };
}

/** Đơn của chính người dùng và đơn nhóm họ tham gia; đơn nhóm của người khác bị ẩn thông tin liên hệ. */
export async function listUserBookings(db: PrismaClient, userId: string) {
  const bookings = await db.booking.findMany({ where: { OR: [{ userId }, { group: { shares: { some: { userId } } } }] }, include: bookingDetails, orderBy: { createdAt: "desc" }, take: 100 });
  return bookings.map(b => { const data = publicBooking(b); return b.userId === userId ? data : { ...data, contactName: "", contactPhone: "", note: null, canReview: false }; });
}

export async function createReservation(db: PrismaClient, userId: string, input: BookingRequest) {
  return serializable(db, async (tx) => {
    const previous = await tx.booking.findUnique({ where: { requestId: input.requestId }, include: bookingDetails });
    if (previous) {
      if (previous.userId !== userId) throw new PaymentError(409, "Yêu cầu đặt sân không hợp lệ.");
      return previous;
    }

    // Retry đơn cũ không tạo giữ chỗ mới; chỉ áp dụng cờ cho lần tạo mới.
    // Kiểm tra trong transaction để dùng cùng snapshot với việc giữ sân và loại khách (emailVerified).
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { emailVerified: true, status: true },
    });
    if (!user || user.status !== "ACTIVE") {
      throw new PaymentError(403, "Tài khoản không hoạt động.");
    }
    if (process.env.REQUIRE_VERIFIED_EMAIL_FOR_HOLD === "true" && !user.emailVerified) {
      throw new PaymentError(403, "Vui lòng xác thực email trong tài khoản trước khi giữ chỗ đặt sân.");
    }
    const tierSnapshot = resolveCustomerTierSnapshot(user);

    const venue = await tx.venue.findUnique({ where: { id: input.venueId }, include: { courts: true, pricing: true } });
    if (!venue || venue.status !== "ACTIVE") throw new PaymentError(409, "Cơ sở này chưa mở đặt sân trực tuyến.");

    const now = new Date();
    const { slots, total, date } = priceBooking(input, venue, now);
    const courtId = slots[0].courtId;
    const startMin = slots[0].startMin;
    const endMin = slots[slots.length - 1].endMin;

    const blocked = await tx.courtBlock.findFirst({ where: { courtId, date, startMin: { lt: endMin }, endMin: { gt: startMin } } });
    const conflict = await tx.bookingItem.findFirst({
      where: {
        courtId,
        date,
        startMin: { lt: endMin },
        endMin: { gt: startMin },
        status: { in: ["HELD", "CONFIRMED"] },
        booking: {
          OR: [
            { status: { in: ["CONFIRMED", "CHECKED_IN", "COMPLETED", "NO_SHOW"] } },
            { status: "PENDING_PAYMENT", expiresAt: { gt: now } },
          ],
        },
      },
    });

    if (blocked || conflict) throw new PaymentError(409, "Khung giờ vừa được đặt hoặc đã khóa. Vui lòng chọn giờ khác.");

    const pendingCount = await tx.booking.count({ where: { userId, status: "PENDING_PAYMENT", expiresAt: { gt: now } } });
    if (pendingCount >= 3) throw new PaymentError(429, "Bạn đang có 3 đơn chờ thanh toán. Vui lòng hoàn tất đơn đang có.");

    const startTime = new Date(`${input.date}T${String(Math.floor(startMin / 60)).padStart(2, "0")}:${String(startMin % 60).padStart(2, "0")}:00+07:00`);
    const endTime = new Date(`${input.date}T${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}:00+07:00`);
    const durationMin = endMin - startMin;

    let coachFee = 0;
    const coachCommissionRate = 0.10;
    let coachCommissionAmount = 0;
    let coachProfile: { id: string; hourlyRate: number; status: string; user: { name: string } } | null = null;

    if (input.coachId) {
      coachProfile = await tx.coachProfile.findFirst({
        where: { id: input.coachId, status: "ACTIVE", user: { status: "ACTIVE" } },
        select: { id: true, hourlyRate: true, status: true, user: { select: { name: true } } },
      });
      if (!coachProfile) throw new PaymentError(404, "Huấn luyện viên không khả dụng hoặc chưa được kích hoạt.");

      const venueLink = await tx.coachVenue.findUnique({
        where: { coachId_venueId: { coachId: coachProfile.id, venueId: venue.id } },
      });
      if (!venueLink || venueLink.status !== "ACTIVE") {
        throw new PaymentError(409, "Huấn luyện viên chưa đăng ký hoạt động tại cơ sở này.");
      }

      coachFee = Math.round((coachProfile.hourlyRate * durationMin) / 60);
      coachCommissionAmount = Math.round(coachFee * coachCommissionRate);

      // Kiểm tra HLV có ca rảnh bao phủ khung giờ này
      const coachSlot = await tx.coachAvailability.findFirst({
        where: {
          coachId: coachProfile.id,
          venueId: venue.id,
          startsAt: { lte: startTime },
          endsAt: { gte: endTime },
        },
      });
      if (!coachSlot) {
        throw new PaymentError(409, "Huấn luyện viên không có lịch rảnh trong toàn bộ khung giờ bạn chọn.");
      }

      // Kiểm tra trùng lịch HLV trên TOÀN BỘ cơ sở
      const coachConflict = await tx.coachBooking.findFirst({
        where: {
          coachId: coachProfile.id,
          startsAt: { lt: endTime },
          endsAt: { gt: startTime },
          OR: [
            { status: "CONFIRMED" },
            { status: "HELD", expiresAt: { gt: now } },
          ],
        },
      });
      if (coachConflict) {
        throw new PaymentError(409, "Huấn luyện viên đã có lịch dạy vào khung giờ này. Vui lòng chọn giờ khác.");
      }
    }

    const courtTotal = total;
    let voucherDiscountAmount = 0;
    let appliedVoucherId: string | null = null;
    let appliedPartnerOffer: { id: string; partnerId: string; title: string } | null = null;

    if (input.voucherCode) {
      const normalizedCode = input.voucherCode.trim().toUpperCase();
      const voucher = await tx.voucher.findUnique({
        where: { code: normalizedCode },
        include: {
          partnerOffer: {
            include: { partner: true },
          },
        },
      });

      if (!voucher || !voucher.isActive) {
        throw new PaymentError(404, "Mã ưu đãi không hợp lệ hoặc đã bị khóa.");
      }

      if (voucher.usageLimit !== null && voucher.usedCount >= voucher.usageLimit) {
        throw new PaymentError(409, "Mã ưu đãi đã hết lượt sử dụng.");
      }

      if (voucher.validFrom > now || voucher.validTo <= now) {
        throw new PaymentError(400, "Mã ưu đãi đã hết hạn hoặc chưa đến ngày bắt đầu.");
      }

      if (voucher.venueId && voucher.venueId !== venue.id) {
        throw new PaymentError(400, "Mã ưu đãi không áp dụng tại cơ sở này.");
      }

      if (courtTotal < voucher.minAmount) {
        throw new PaymentError(
          400,
          `Đơn thuê sân tối thiểu ${voucher.minAmount.toLocaleString("vi-VN")}đ để sử dụng mã này.`
        );
      }

      if (voucher.partnerOffer) {
        const po = voucher.partnerOffer;
        if (po.status !== "ACTIVE" || po.partner.status !== "ACTIVE") {
          throw new PaymentError(400, "Chương trình ưu đãi đối tác hiện không hoạt động.");
        }

        if (po.termsSnapshot && typeof po.termsSnapshot === "object") {
          const terms = po.termsSnapshot as { applicableVenueIds?: string[] };
          if (
            Array.isArray(terms.applicableVenueIds) &&
            terms.applicableVenueIds.length > 0 &&
            !terms.applicableVenueIds.includes(venue.id)
          ) {
            throw new PaymentError(400, "Mã ưu đãi không áp dụng tại cơ sở này.");
          }
        }

        const activeUsages = await tx.offerUsage.findMany({
          where: {
            offerId: po.id,
            OR: [
              { state: "CONSUMED" },
              {
                state: "RESERVED",
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
            ],
          },
          select: { state: true, discountAmount: true },
        });

        const consumedBudgetFromLedger = activeUsages
          .filter((u) => u.state === "CONSUMED")
          .reduce((sum, u) => sum + u.discountAmount, 0);
        const reservedBudget = activeUsages
          .filter((u) => u.state !== "CONSUMED")
          .reduce((sum, u) => sum + u.discountAmount, 0);

        const consumedCountFromLedger = activeUsages.filter((u) => u.state === "CONSUMED").length;
        const reservedCount = activeUsages.filter((u) => u.state !== "CONSUMED").length;

        const effectiveUsedBudget = Math.max(po.usedBudget ?? 0, consumedBudgetFromLedger);
        const totalCommittedBudget = effectiveUsedBudget + reservedBudget;

        const effectiveUsageCount = Math.max(po.currentUsage ?? 0, consumedCountFromLedger);
        const totalCommittedUsage = effectiveUsageCount + reservedCount;

        let discount = 0;
        if (voucher.type === "PERCENT") {
          discount = Math.floor((courtTotal * voucher.value) / 100);
          if (voucher.maxDiscount && voucher.maxDiscount > 0) {
            discount = Math.min(discount, voucher.maxDiscount);
          }
        } else {
          discount = Math.min(voucher.value, courtTotal);
        }
        discount = Math.min(discount, courtTotal);

        if (totalCommittedBudget + discount > po.budget) {
          throw new PaymentError(409, "Chương trình ưu đãi đã đạt hạn mức ngân sách tài trợ.");
        }

        if (po.maxUsage && totalCommittedUsage + 1 > po.maxUsage) {
          throw new PaymentError(409, "Chương trình ưu đãi đã hết lượt sử dụng.");
        }

        voucherDiscountAmount = discount;
        appliedVoucherId = voucher.id;
        appliedPartnerOffer = {
          id: po.id,
          partnerId: po.partnerId,
          title: po.title,
        };
      } else {
        let discount = 0;
        if (voucher.type === "PERCENT") {
          discount = Math.floor((courtTotal * voucher.value) / 100);
          if (voucher.maxDiscount && voucher.maxDiscount > 0) {
            discount = Math.min(discount, voucher.maxDiscount);
          }
        } else {
          discount = Math.min(voucher.value, courtTotal);
        }
        voucherDiscountAmount = Math.min(discount, courtTotal);
        appliedVoucherId = voucher.id;
      }
    }

    const finalSubtotal = courtTotal + coachFee;
    const finalDiscount = voucherDiscountAmount;
    const finalTotal = Math.max(0, courtTotal - finalDiscount + coachFee);

    // Giữ chỗ tối đa theo cấu hình HOLD_TTL_SECONDS (5 phút), không vượt quá giờ bắt đầu chơi
    const expiresAt = new Date(Math.min(now.getTime() + HOLD_TTL_SECONDS * 1000, startTime.getTime()));

    return tx.booking.create({
      data: {
        requestId: input.requestId,
        code: `DATSAN${randomInt(1000000000, 10000000000)}`,
        userId,
        venueId: venue.id,
        customerName: input.customerName,
        customerPhone: input.customerPhone,
        note: input.note,
        subtotal: finalSubtotal,
        discount: finalDiscount,
        total: finalTotal,
        policyVersion: CANCELLATION_POLICY_VERSION,
        customerTier: tierSnapshot.customerTier,
        refundTierCutoffHours: tierSnapshot.refundTierCutoffHours,
        voucherId: appliedVoucherId,
        status: "PENDING_PAYMENT",
        paymentStatus: "PENDING",
        paymentMethod: "BANK_TRANSFER",
        expiresAt,
        items: {
          create: slots.map((slot, index) => ({
            courtId,
            date,
            startMin: slot.startMin,
            endMin: slot.endMin,
            price: slot.price,
            status: "HELD",
            ...(index === 0 && coachProfile
              ? {
                  coachBooking: {
                    create: {
                      coachId: coachProfile.id,
                      startsAt: startTime,
                      endsAt: endTime,
                      fee: coachFee,
                      hourlyRateSnapshot: coachProfile.hourlyRate,
                      commissionRateSnapshot: coachCommissionRate,
                      commissionAmount: coachCommissionAmount,
                      status: "HELD",
                      expiresAt,
                    },
                  },
                }
              : {}),
          })),
        },
        ...(appliedPartnerOffer
          ? {
              offerUsages: {
                create: {
                  offerId: appliedPartnerOffer.id,
                  userId,
                  discountAmount: finalDiscount,
                  state: "RESERVED",
                  expiresAt,
                },
              },
            }
          : {}),
        priceLines: {
          create: [
            {
              type: "COURT",
              amount: courtTotal,
              label: `Tiền thuê sân (${durationMin} phút)`,
              beneficiaryId: venue.ownerId,
            },
            ...(coachProfile
              ? [
                  {
                    type: "COACH" as const,
                    amount: coachFee,
                    label: `Phí HLV ${coachProfile.user.name} (${durationMin} phút)`,
                    beneficiaryId: coachProfile.id,
                  },
                ]
              : []),
            ...(finalDiscount > 0
              ? [
                  {
                    type: "DISCOUNT" as const,
                    amount: finalDiscount,
                    label: appliedPartnerOffer
                      ? `Ưu đãi đối tác: ${appliedPartnerOffer.title}`
                      : `Giảm giá khuyến mãi`,
                    beneficiaryId: appliedPartnerOffer ? appliedPartnerOffer.partnerId : null,
                  },
                ]
              : []),
          ],
        },
      },
      include: bookingDetails,
    });
  });
}

export async function choosePaymentMethod(db: PrismaClient, userId: string, code: string, method: "CASH" | "BANK_TRANSFER") {
  return serializable(db, async (tx) => {
    const booking = await tx.booking.findFirst({ where: { code, userId }, include: bookingDetails });
    if (!booking) throw new PaymentError(404, "Không tìm thấy đơn đặt sân.");
    if (booking.group) throw new PaymentError(409, "Hãy chọn phương thức trong trang nhóm.");
    if (!canPayBooking(booking)) throw new PaymentError(409, "Đơn đã thanh toán, hết hạn hoặc không còn được giữ. Vui lòng kiểm tra lại.");
    return tx.booking.update({ where: { id: booking.id }, data: { paymentMethod: method }, include: bookingDetails });
  });
}
