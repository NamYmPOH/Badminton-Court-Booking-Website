import {
  approveCancellationInTransaction,
  LATE_SEPAY_TXN_PREFIX,
  refundLedger,
} from "./refund.service";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  assertAdmin,
  checkBookingAction,
  type AdminAction,
} from "../lib/admin-policy";
import { getSepayConfig, parseSepayEvent, PaymentError } from "../lib/sepay";
import { serializable } from "./sepay.service";
import { operatorVenueScope } from "../lib/venue-operations";
import { recordVoucherConsumption } from "./settlement.service";
import { invalidatePublicVenueCache, invalidatePublicCoachCache } from "../lib/public-cache";
import {
  evaluateCancellationPolicy,
  resolveEffectivePolicyContext,
} from "../lib/cancellation-policy";
import { extractGroupCode } from "../lib/group-payment";
import { closeGroup } from "./group-payment.service";
import {
  dispatchBookingOutboxBestEffort,
  enqueueBookingConfirmationOutbox,
} from "./booking-email.service";

export async function performAdminAction(
  db: PrismaClient,
  actorId: string,
  input: AdminAction,
) {
  const result = await serializable(db, async (tx) => {
    let outboxId: string | null = null;
    // Đọc lại quyền TRONG transaction: cookie không lưu hoặc quyết định quyền.
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: { id: true, name: true, role: true, status: true },
    });
    const bookingAction = ["CONFIRM", "CHECK_IN", "COMPLETE", "CANCEL", "CASH_PAID"].includes(input.action);
    if (!bookingAction || !actor) assertAdmin(actor);
    else operatorVenueScope(actor);
    let details: Prisma.InputJsonObject = {};
    const now = new Date();
    if (input.action === "USER_ACCESS") {
      const user = await tx.user.findUnique({ where: { id: input.id } });
      if (!user) throw new PaymentError(404, "Không tìm thấy tài khoản.");
      if (
        user.id === actorId &&
        (input.role !== "ADMIN" || input.status !== "ACTIVE")
      )
        throw new PaymentError(
          409,
          "Không thể tự khóa hoặc tự thu hồi quyền quản trị.",
        );
      if (
        user.role === "ADMIN" &&
        user.status === "ACTIVE" &&
        (input.role !== "ADMIN" || input.status !== "ACTIVE")
      ) {
        const count = await tx.user.count({
          where: { role: "ADMIN", status: "ACTIVE" },
        });
        if (count <= 1)
          throw new PaymentError(
            409,
            "Phải giữ ít nhất một quản trị viên hoạt động.",
          );
      }
      await tx.user.update({
        where: { id: user.id },
        data: {
          role: input.role,
          status: input.status,
          // Thu hồi cookie cũ cả khi tài khoản sau đó được mở khóa lại.
          ...(user.role !== input.role || (user.status !== input.status && input.status === "BLOCKED")
            ? { tokenVersion: { increment: 1 } }
            : {}),
        },
      });
      details = {
        before: { role: user.role, status: user.status },
        after: { role: input.role, status: input.status },
      };
    } else if (input.action === "VENUE_STATUS") {
      const venue = await tx.venue.findUnique({
        where: { id: input.id },
        include: { courts: true, pricing: true, owner: true },
      });
      if (!venue) throw new PaymentError(404, "Không tìm thấy cơ sở.");
      const ownerRoleBefore = venue.owner?.role;
      if (input.status === "ACTIVE") {
        if (
          !venue.owner ||
          venue.owner.status !== "ACTIVE" ||
          !venue.courts.some((c) => c.status === "ACTIVE") ||
          !venue.pricing.length
        )
          throw new PaymentError(
            409,
            "Cơ sở cần chủ tài khoản hoạt động, sân hoạt động và bảng giá trước khi duyệt.",
          );
        // Tự động chuyển vai trò sang OWNER nếu chưa phải ADMIN hay OWNER
        if (venue.owner.role !== "ADMIN" && venue.owner.role !== "OWNER")
          await tx.user.update({
            where: { id: venue.ownerId },
            data: { role: "OWNER" },
          });
      } else if (input.status === "SUSPENDED") {
        // Đóng toàn bộ ca trực đang mở tại cơ sở khi bị đình chỉ
        if (tx.staffShift) {
          await tx.staffShift.updateMany({
            where: { venueId: venue.id, endedAt: null },
            data: {
              endedAt: now,
              note: "Đóng ca do cơ sở bị đình chỉ hoạt động",
            },
          });
        }
      }
      await tx.venue.update({
        where: { id: venue.id },
        data: { status: input.status },
      });
      details = {
        before: venue.status,
        after: input.status,
        venue: venue.name,
        ownerId: venue.ownerId,
        ownerRoleBefore,
        ownerRoleAfter:
          input.status === "ACTIVE" &&
          ownerRoleBefore !== "ADMIN" &&
          ownerRoleBefore !== "OWNER"
            ? "OWNER"
            : ownerRoleBefore,
      };
    } else if (input.action === "COACH_STATUS") {
      const coach = await tx.coachProfile.findUnique({
        where: { id: input.id },
        include: { user: true },
      });
      if (!coach) throw new PaymentError(404, "Không tìm thấy hồ sơ huấn luyện viên.");
      if (input.status === "ACTIVE" && coach.user.status !== "ACTIVE") {
        throw new PaymentError(409, "Tài khoản của huấn luyện viên đang bị khóa.");
      }
      const previousStatus = coach.status;
      await tx.coachProfile.update({
        where: { id: coach.id },
        data: {
          status: input.status,
          reviewReason: input.reason,
          reviewedAt: now,
          reviewedById: actorId,
        },
      });
      if (previousStatus !== input.status) {
        const approved = input.status === "ACTIVE";
        await tx.notification.create({
          data: {
            userId: coach.user.id,
            type: "SYSTEM",
            title: approved ? "Hồ sơ Huấn luyện viên đã được duyệt" : "Hồ sơ Huấn luyện viên được cập nhật trạng thái",
            body: approved
              ? "Bạn đã có vai trò Huấn luyện viên. Vào Cổng Huấn luyện viên để mở ca dạy và xem lịch."
              : `Trạng thái hồ sơ: ${input.status === "SUSPENDED" ? "Tạm ngưng" : "Bị từ chối"}. Lý do: ${input.reason}`,
            data: { coachId: coach.id, status: input.status, href: "/coach" },
          },
        });
      }
      details = {
        coachName: coach.user.name,
        before: coach.status,
        after: input.status,
        reason: input.reason,
      };
    } else if (input.action === "COACH_VENUE_STATUS") {
      const coachVenue = await tx.coachVenue.findUnique({
        where: { id: input.id },
        include: { coach: { include: { user: true } }, venue: true },
      });
      if (!coachVenue) throw new PaymentError(404, "Không tìm thấy liên kết cơ sở của huấn luyện viên.");
      await tx.coachVenue.update({
        where: { id: coachVenue.id },
        data: {
          status: input.status,
          reviewReason: input.reason,
          reviewedAt: now,
          reviewedById: actorId,
        },
      });
      details = {
        coachName: coachVenue.coach.user.name,
        venueName: coachVenue.venue.name,
        before: coachVenue.status,
        after: input.status,
        reason: input.reason,
      };
    } else if (input.action === "PARTNER_STATUS") {
      const partner = await tx.partner.findUnique({
        where: { id: input.id },
      });
      if (!partner) throw new PaymentError(404, "Không tìm thấy đối tác.");
      await tx.partner.update({
        where: { id: partner.id },
        data: {
          status: input.status,
        },
      });
      details = {
        partnerName: partner.name,
        before: partner.status,
        after: input.status,
        reason: input.reason,
      };
    } else if (input.action === "OFFER_STATUS") {
      const offer = await tx.partnerOffer.findUnique({
        where: { id: input.id },
        include: { partner: true, voucher: true },
      });
      if (!offer) throw new PaymentError(404, "Không tìm thấy chương trình ưu đãi.");
      if (input.status === "ACTIVE" && offer.partner.status !== "ACTIVE") {
        throw new PaymentError(409, "Thương hiệu đối tác chưa được kích hoạt.");
      }
      await tx.partnerOffer.update({
        where: { id: offer.id },
        data: {
          status: input.status,
        },
      });
      await tx.voucher.update({
        where: { id: offer.voucherId },
        data: {
          isActive: input.status === "ACTIVE",
        },
      });
      details = {
        offerTitle: offer.title,
        partnerName: offer.partner.name,
        voucherCode: offer.voucher.code,
        before: offer.status,
        after: input.status,
        reason: input.reason,
      };
    } else if (input.action === "MATCH_RECEIPT") {
      const receipt = await tx.sepayReceipt.findUnique({
        where: { transactionId: input.id },
      });
      if (!receipt || !receipt.result.startsWith("REVIEW_"))
        throw new PaymentError(
          409,
          "Giao dịch không còn ở trạng thái cần đối soát.",
        );
      const event = parseSepayEvent(
        Buffer.from(JSON.stringify(receipt.payload)),
      );
      const config = getSepayConfig();
      if (
        event.transferType !== "in" ||
        event.accountNumber !== config.BANK_ACCOUNT_NO ||
        event.gateway.toLowerCase() !==
          config.SEPAY_BANK_GATEWAY.toLowerCase() ||
        (config.SEPAY_SUB_ACCOUNT &&
          config.SEPAY_SUB_ACCOUNT !== event.subAccount)
      )
        throw new PaymentError(
          409,
          "Giao dịch không vào tài khoản ngân hàng đã cấu hình.",
        );
      const booking = await tx.booking.findUnique({
        where: { code: input.bookingCode },
        include: { items: true, group: true },
      });
      if (
        !booking ||
        booking.group ||
        booking.status !== "PENDING_PAYMENT" ||
        !["PENDING", "UNPAID"].includes(booking.paymentStatus) ||
        !booking.expiresAt ||
        booking.expiresAt <= now
      )
        throw new PaymentError(
          409,
          "Chỉ ghép với đơn đang chờ thanh toán và chưa hết hạn.",
        );
      if (
        event.transferAmount !== booking.total ||
        !booking.items.length ||
        booking.items.some((i) => i.status !== "HELD")
      )
        throw new PaymentError(
          409,
          "Số tiền không khớp hoặc sân không còn được giữ.",
        );
      await tx.payment.create({
        data: {
          bookingId: booking.id,
          provider: "BANK_TRANSFER",
          amount: booking.total,
          status: "PAID",
          txnRef: `SEPAY-${receipt.transactionId}`,
          providerTxnNo: receipt.transactionId,
          paidAt: now,
          rawPayload: event as Prisma.InputJsonObject,
        },
      });
      await tx.booking.update({
        where: { id: booking.id },
        data: { status: "CONFIRMED", paymentStatus: "PAID", expiresAt: null },
      });
      await tx.bookingItem.updateMany({
        where: { bookingId: booking.id, status: "HELD" },
        data: { status: "CONFIRMED" },
      });
      outboxId = await enqueueBookingConfirmationOutbox(tx, booking.id);
      await tx.sepayReceipt.update({
        where: { transactionId: receipt.transactionId },
        data: { result: "PAID_MANUAL_MATCH", bookingCode: booking.code },
      });
      details = {
        before: receipt.result,
        after: "PAID_MANUAL_MATCH",
        bookingCode: booking.code,
        amount: booking.total,
      };
    } else if (input.action === "RECORD_LATE_PAYMENT_REFUND") {
      const receipt = await tx.sepayReceipt.findUnique({
        where: { transactionId: input.id },
      });
      if (
        !receipt ||
        !["REVIEW_EXPIRED", "REVIEW_GROUP_CLOSED", "REVIEW_BOOKING_NOT_PENDING"].includes(
          receipt.result,
        )
      ) {
        throw new PaymentError(
          409,
          "Giao dịch không thuộc trạng thái tiền chuyển muộn cần ghi nhận hoàn trả.",
        );
      }

      const lateTxnRef = `${LATE_SEPAY_TXN_PREFIX}${receipt.transactionId}`;
      const existingLatePayment = await tx.payment.findFirst({
        where: { txnRef: lateTxnRef },
        select: { id: true },
      });
      if (existingLatePayment) {
        throw new PaymentError(409, "Giao dịch chuyển muộn này đã được ghi nhận hoàn trả trước đó.");
      }

      const event = parseSepayEvent(Buffer.from(JSON.stringify(receipt.payload)));
      const config = getSepayConfig();
      if (
        event.transferType !== "in" ||
        event.accountNumber !== config.BANK_ACCOUNT_NO ||
        event.gateway.toLowerCase() !== config.SEPAY_BANK_GATEWAY.toLowerCase() ||
        (config.SEPAY_SUB_ACCOUNT && config.SEPAY_SUB_ACCOUNT !== event.subAccount) ||
        !Number.isSafeInteger(event.transferAmount) ||
        event.transferAmount <= 0
      ) {
        throw new PaymentError(409, "Giao dịch không khớp tài khoản ngân hàng hoặc số tiền hợp lệ.");
      }

      const targetBookingCode = input.bookingCode || receipt.bookingCode;
      if (!targetBookingCode) {
        throw new PaymentError(
          400,
          "Cần chọn mã đơn đặt sân tương ứng trước khi ghi nhận khoản hoàn trả tiền chuyển muộn.",
        );
      }

      let booking = await tx.booking.findUnique({
        where: { code: targetBookingCode },
        include: {
          items: true,
          group: { include: { intents: true } },
        },
      });
      if (!booking) {
        throw new PaymentError(404, "Không tìm thấy đơn đặt sân tương ứng với giao dịch này.");
      }

      // Nếu SePay đánh dấu REVIEW_EXPIRED trước khi tác vụ dọn dẹp kịp chuyển DB sang EXPIRED
      if (booking.status === "PENDING_PAYMENT") {
        if (booking.expiresAt && booking.expiresAt > now) {
          throw new PaymentError(
            409,
            "Đơn vẫn đang trong thời gian giữ chỗ. Hãy đối soát ghép thanh toán thay vì ghi hoàn trả tiền muộn.",
          );
        }
        if (booking.group && !booking.group.closedAt) {
          await closeGroup(
            tx,
            booking.group.id,
            true,
            "Đóng nhóm hết hạn giữ chỗ trước khi ghi nhận hoàn tiền chuyển muộn",
            { cancelOrigin: "SYSTEM_EXPIRE" },
          );
        } else {
          await tx.bookingItem.updateMany({
            where: { bookingId: booking.id, status: "HELD" },
            data: { status: "EXPIRED" },
          });
          if (tx.coachBooking) {
            await tx.coachBooking.updateMany({
              where: { bookingItem: { bookingId: booking.id }, status: "HELD" },
              data: { status: "CANCELLED", cancelledBy: "SYSTEM", expiresAt: null },
            });
          }
          if (tx.offerUsage) {
            await tx.offerUsage.updateMany({
              where: { bookingId: booking.id, state: "RESERVED" },
              data: { state: "RELEASED", expiresAt: null },
            });
          }
          await tx.booking.update({
            where: { id: booking.id },
            data: { status: "EXPIRED", expiresAt: null },
          });
        }
        booking = await tx.booking.findUniqueOrThrow({
          where: { id: booking.id },
          include: {
            items: true,
            group: { include: { intents: true } },
          },
        });
      }

      await refundLedger(tx, booking.id);

      const groupCode = extractGroupCode(event.content);
      const matchedIntent =
        groupCode && booking.group
          ? booking.group.intents.find((i) => i.code === groupCode)
          : undefined;
      const qrCreatorUserId = matchedIntent?.payerId ?? booking.userId ?? null;

      // Payment ở trạng thái REFUND_PENDING (không dùng PAID) để không cộng nhầm vào doanh thu hệ thống.
      const latePayment = await tx.payment.create({
        data: {
          bookingId: booking.id,
          provider: "BANK_TRANSFER",
          amount: event.transferAmount,
          status: "REFUND_PENDING",
          txnRef: lateTxnRef,
          providerTxnNo: receipt.transactionId,
          paidAt: now,
          rawPayload: {
            ...event,
            lateReceiptResult: receipt.result,
            qrCreatorUserId,
            recordedByAdminId: actorId,
            verificationNote: input.reason,
          } as Prisma.InputJsonObject,
        },
      });

      await tx.groupRefund.create({
        data: {
          paymentId: latePayment.id,
          amount: event.transferAmount,
          completedAmount: 0,
          status: "PENDING",
          reason: `Hoàn trả tiền chuyển muộn (${receipt.result}): ${input.reason}`,
        },
      });

      const updatedLedger = await refundLedger(tx, booking.id);
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          ...(["CANCELLED", "EXPIRED"].includes(booking.status)
            ? { paymentStatus: "REFUND_PENDING" as const }
            : {}),
          refundAmountApproved: updatedLedger.approved,
          refundCompletedAt: null,
          refundCompletedById: null,
        },
      });

      await tx.sepayReceipt.update({
        where: { transactionId: receipt.transactionId },
        data: { result: "REFUND_RECORDED_LATE", bookingCode: booking.code },
      });

      if (booking.userId) {
        await tx.notification.create({
          data: {
            userId: booking.userId,
            type: "SYSTEM",
            title: `Ghi nhận khoản tiền chuyển muộn chờ hoàn · ${booking.code}`,
            body: `Hệ thống đã ghi nhận khoản chuyển muộn ${event.transferAmount.toLocaleString("vi-VN")}đ (Mã GD SePay: ${receipt.transactionId}) vào danh sách chờ hoàn trả cho người chuyển khoản thực tế.`,
          },
        });
      }

      details = {
        before: receipt.result,
        after: "REFUND_RECORDED_LATE",
        bookingCode: booking.code,
        amount: event.transferAmount,
        txnRef: lateTxnRef,
        qrCreatorUserId,
      };
    } else {
      const booking = await tx.booking.findUnique({
        where: { id: input.id },
        include: { venue: true, items: true, group: true },
      });
      if (!booking) throw new PaymentError(404, "Không tìm thấy đơn đặt sân.");
      let isOwnerOrAdmin = actor!.role === "ADMIN";
      if (actor!.role !== "ADMIN") {
        const allowed = await tx.venue.findFirst({ where: { id: booking.venueId, ...operatorVenueScope(actor!) }, select: { id: true, ownerId: true } });
        if (!allowed) throw new PaymentError(403, "Bạn không được phân quyền tại sân này.");
        if (allowed.ownerId === actor!.id) {
          isOwnerOrAdmin = true;
        } else {
          // Là STAFF: bắt buộc phải có ca trực đang mở tại cơ sở
          if (tx.staffShift) {
            const activeShift = await tx.staffShift.findFirst({
              where: { userId: actor!.id, venueId: booking.venueId, endedAt: null },
            });
            if (!activeShift) {
              throw new PaymentError(403, "Nhân viên phải bắt đầu ca trực để thực hiện thao tác này tại sân.");
            }
          }
        }
      }
      if (booking.group && input.action !== "COMPLETE") throw new PaymentError(409, "Đơn nhóm: dùng màn hình quản lý nhóm để xử lý từng phần và vé cá nhân.");
      checkBookingAction(booking, input.action, now);
      const update: Prisma.BookingUpdateInput = {};
      if (input.action === "CONFIRM") {
        if (
          !booking.items.length ||
          booking.items.some((i) => i.status !== "HELD")
        )
          throw new PaymentError(409, "Sân không còn được giữ.");
        update.status = "CONFIRMED";
        update.expiresAt = null;
        await tx.bookingItem.updateMany({
          where: { bookingId: booking.id, status: "HELD" },
          data: { status: "CONFIRMED" },
        });
        if (tx.coachBooking) {
          await tx.coachBooking.updateMany({
            where: { bookingItem: { bookingId: booking.id }, status: "HELD" },
            data: { status: "CONFIRMED", expiresAt: null },
          });
        }
        if (tx.offerUsage) {
          await tx.offerUsage.updateMany({
            where: { bookingId: booking.id, state: "RESERVED" },
            data: { expiresAt: null },
          });
        }
      }
      if (input.action === "CHECK_IN") {
        update.status = "CHECKED_IN";
        update.checkedInById = actor!.id;
      }
      if (input.action === "COMPLETE") {
        update.status = "COMPLETED";
        update.sessionStatus = "COMPLETED";
        update.completedById = actor!.id;
        if (tx.coachBooking) {
          await tx.coachBooking.updateMany({
            where: {
              bookingItem: { bookingId: booking.id },
              status: "CONFIRMED",
            },
            data: { status: "COMPLETED" },
          });
        }
      }
      if (input.action === "CANCEL") {
        const ledger = await refundLedger(tx, booking.id);
        if ((ledger.received > 0 || ["PAID", "PARTIALLY_PAID", "REFUND_PENDING", "REFUNDED"].includes(booking.paymentStatus)) && !isOwnerOrAdmin) {
          throw new PaymentError(403, "Nhân viên chỉ được gửi yêu cầu hủy đơn có tiền thu để chủ sân phê duyệt.");
        }
        const cancelOrigin = input.cancelOrigin ?? "VENUE_FAULT";
        const policyContext = resolveEffectivePolicyContext(
          booking as typeof booking & {
            policyVersion?: string | null;
            customerTier?: string | null;
            refundTierCutoffHours?: number | null;
          },
          booking.group as { policyVersion?: string | null } | null
        );
        let refundAmount = ledger.courtAvailable;
        let expectedRate = 100;
        let calc: Record<string, unknown> = {
          refundRate: 100,
          cancelOrigin,
          availableBefore: ledger.courtAvailable,
          forfeitedCoachFee: ledger.forfeitedCoachFee,
          expectedRefund: ledger.courtAvailable,
          nonRefundable: 0,
          summary:
            cancelOrigin === "FORCE_MAJEURE"
              ? "Hủy đơn do bất khả kháng: Hoàn 100% tiền thực thu hợp lệ."
              : "Hủy đơn từ phía cơ sở / quản trị: Hoàn 100% phần tiền sân hợp lệ.",
        };
        if (cancelOrigin === "CUSTOMER_REQUEST") {
          const policy = evaluateCancellationPolicy(booking.items, ledger.courtAvailable, {
            policyVersion: policyContext.policyVersion,
            minTierHours: policyContext.minTierHours,
            customerTier: policyContext.customerTier,
            now,
          });
          refundAmount = policy.expectedRefundAmount;
          expectedRate = policy.refundRate;
          calc = {
            ...policy.calculation,
            forfeitedCoachFee: ledger.forfeitedCoachFee,
            cancelOrigin,
          };
        }
        const after = await approveCancellationInTransaction(tx, booking, refundAmount, input.reason, now, {
          cancelOrigin,
        });
        update.status = "CANCELLED";
        update.cancelOrigin = cancelOrigin;
        update.cancelPolicyVersion = policyContext.policyVersion;
        update.cancelExpectedRate = expectedRate;
        update.cancelExpectedAmount = refundAmount;
        update.cancelNonRefundable = Math.max(0, ledger.courtAvailable - refundAmount);
        update.cancelCalculation = calc as Prisma.InputJsonObject;
        update.paymentStatus = after.pending > 0 ? "REFUND_PENDING" : after.completed > 0 ? "REFUNDED" : booking.paymentStatus;
      }
      if (input.action === "CASH_PAID") {
        await tx.payment.create({
          data: {
            bookingId: booking.id,
            provider: "CASH",
            amount: booking.total,
            status: "PAID",
            txnRef: `CASH-${booking.id}`,
            paidAt: now,
          },
        });
        update.paymentStatus = "PAID";
        update.paymentMethod = "CASH";
        update.hasCashPayment = true;
        update.manualHandoverRequired = true;
        await recordVoucherConsumption(
          tx,
          booking.id,
          booking.voucherId,
          actorId,
          actor?.name || "Quản trị viên"
        );
      }
      await tx.booking.update({ where: { id: booking.id }, data: update });
      const nextStatus = String(update.status || booking.status);
      const nextPaymentStatus = String(update.paymentStatus || booking.paymentStatus);
      if (nextStatus === "CONFIRMED" && nextPaymentStatus === "PAID") {
        outboxId = await enqueueBookingConfirmationOutbox(tx, booking.id);
      }
      details = {
        bookingCode: booking.code,
        before: {
          status: booking.status,
          paymentStatus: booking.paymentStatus,
        },
        after: {
          status: String(update.status || booking.status),
          paymentStatus: String(update.paymentStatus || booking.paymentStatus),
        },
      };
    }
    // Nếu ghi nhật ký thất bại, toàn bộ thao tác được rollback.
    await tx.adminAudit.create({
      data: {
        actorId,
        actorName: actor!.name,
        action: input.action,
        entityId: input.id,
        reason: input.reason,
        details,
      },
    });
    return { payload: { success: true }, outboxId };
  });
  if (input.action === "VENUE_STATUS") await invalidatePublicVenueCache();
  if (["USER_ACCESS", "COACH_STATUS", "COACH_VENUE_STATUS"].includes(input.action)) await invalidatePublicCoachCache();
  if (result.outboxId) {
    await dispatchBookingOutboxBestEffort(db, result.outboxId);
  }
  return result.payload;
}
