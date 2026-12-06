import { type PrismaClient } from "@prisma/client";
import { serializable } from "./sepay.service";
import { closeGroup } from "./group-payment.service";

export interface CleanupExpiredResult {
  expiredBookingsCount: number;
  expiredGroupBookingsCount: number;
  releasedItemsCount: number;
  releasedCoachBookingsCount: number;
  releasedOfferUsagesCount: number;
}

/**
 * Tác vụ dọn dẹp các đơn PENDING_PAYMENT đã quá hạn giữ chỗ (expiresAt <= now).
 * Phân nhánh rõ:
 * - Đơn nhóm: gọi closeGroup(..., true) trong transaction riêng để giải phóng lịch và tạo hoàn 100% cho người đã chuyển.
 * - Đơn thường: chuyển EXPIRED và giải phóng tài nguyên an toàn.
 */
export async function cleanupExpiredBookings(
  db: PrismaClient,
  now = new Date()
): Promise<CleanupExpiredResult> {
  const candidates = await db.booking.findMany({
    where: {
      OR: [
        {
          status: "PENDING_PAYMENT",
          expiresAt: { lte: now },
        },
        {
          status: "EXPIRED",
          group: { is: { closedAt: null } },
        },
      ],
    },
    select: {
      id: true,
      code: true,
      voucherId: true,
      group: { select: { id: true, closedAt: true } },
    },
    take: 100, // Batch an toàn tránh lock quá lâu
  });

  if (candidates.length === 0) {
    return {
      expiredBookingsCount: 0,
      expiredGroupBookingsCount: 0,
      releasedItemsCount: 0,
      releasedCoachBookingsCount: 0,
      releasedOfferUsagesCount: 0,
    };
  }

  const groupBookings = candidates.filter((b) => Boolean(b.group));
  const nonGroupIds = candidates.filter((b) => !b.group).map((b) => b.id);

  let expiredGroupBookingsCount = 0;

  for (const gb of groupBookings) {
    if (!gb.group) continue;
    const closed = await serializable(db, async (tx) => {
      const fresh = await tx.bookingGroup.findUnique({
        where: { id: gb.group!.id },
        include: { booking: { select: { status: true, expiresAt: true } } },
      });
      if (!fresh || fresh.closedAt) {
        return false;
      }
      const isPendingExpired =
        fresh.booking.status === "PENDING_PAYMENT" &&
        (!fresh.booking.expiresAt || fresh.booking.expiresAt <= now);
      const isRecoverableExpired = fresh.booking.status === "EXPIRED";
      if (!isPendingExpired && !isRecoverableExpired) {
        return false;
      }
      await closeGroup(
        tx,
        fresh.id,
        true,
        "Hết hạn giữ sân khi nhóm chưa hoàn tất thanh toán",
        { cancelOrigin: "SYSTEM_EXPIRE" }
      );
      return true;
    });
    if (closed) {
      expiredGroupBookingsCount++;
    }
  }

  if (nonGroupIds.length === 0) {
    return {
      expiredBookingsCount: expiredGroupBookingsCount,
      expiredGroupBookingsCount,
      releasedItemsCount: 0,
      releasedCoachBookingsCount: 0,
      releasedOfferUsagesCount: 0,
    };
  }

  const nonGroupResult = await serializable(db, async (tx) => {
    const stillExpired = await tx.booking.findMany({
      where: {
        id: { in: nonGroupIds },
        status: "PENDING_PAYMENT",
        expiresAt: { lte: now },
      },
      select: { id: true },
    });
    const activeIds = stillExpired.map((b) => b.id);
    if (activeIds.length === 0) {
      return {
        expiredBookingsCount: 0,
        releasedItemsCount: 0,
        releasedCoachBookingsCount: 0,
        releasedOfferUsagesCount: 0,
      };
    }

    const itemsResult = await tx.bookingItem.updateMany({
      where: {
        bookingId: { in: activeIds },
        status: "HELD",
      },
      data: {
        status: "EXPIRED",
      },
    });

    const coachResult = await tx.coachBooking.updateMany({
      where: {
        bookingItem: {
          bookingId: { in: activeIds },
        },
        status: "HELD",
      },
      data: {
        status: "CANCELLED",
        cancelledBy: "SYSTEM",
        expiresAt: null,
      },
    });

    const offerResult = await tx.offerUsage.updateMany({
      where: {
        bookingId: { in: activeIds },
        state: "RESERVED",
      },
      data: {
        state: "RELEASED",
        expiresAt: null,
      },
    });

    const bookingsResult = await tx.booking.updateMany({
      where: {
        id: { in: activeIds },
        status: "PENDING_PAYMENT",
      },
      data: {
        status: "EXPIRED",
      },
    });

    return {
      expiredBookingsCount: bookingsResult.count,
      releasedItemsCount: itemsResult.count,
      releasedCoachBookingsCount: coachResult.count,
      releasedOfferUsagesCount: offerResult.count,
    };
  });

  return {
    expiredBookingsCount: expiredGroupBookingsCount + nonGroupResult.expiredBookingsCount,
    expiredGroupBookingsCount,
    releasedItemsCount: nonGroupResult.releasedItemsCount,
    releasedCoachBookingsCount: nonGroupResult.releasedCoachBookingsCount,
    releasedOfferUsagesCount: nonGroupResult.releasedOfferUsagesCount,
  };
}
