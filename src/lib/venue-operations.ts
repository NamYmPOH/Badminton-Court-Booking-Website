import type { Prisma } from "@prisma/client";
import { PaymentError } from "./sepay";

export type Operator = { id: string; role: string; status: string };
export function operatorVenueScope(actor: Operator): Prisma.VenueWhereInput {
  if (actor.status !== "ACTIVE") {
    throw new PaymentError(403, "Tài khoản của bạn đang bị khóa hoặc không hoạt động.");
  }
  if (actor.role === "ADMIN") {
    return {};
  }
  if (actor.role === "OWNER") {
    return {
      OR: [
        { ownerId: actor.id },
        {
          status: "ACTIVE",
          staff: {
            some: {
              userId: actor.id,
              isActive: true,
            },
          },
        },
      ],
    };
  }
  if (actor.role === "STAFF") {
    return {
      status: "ACTIVE",
      staff: {
        some: {
          userId: actor.id,
          isActive: true,
        },
      },
    };
  }
  throw new PaymentError(403, "Bạn không có quyền quản lý sân.");
}

/** Cơ sở do user làm chủ lên đầu, sau đó đến cơ sở user là nhân viên; giữ nguyên thứ tự gốc trong mỗi nhóm. */
export function sortOwnedVenuesFirst<T extends { ownerId: string }>(venues: T[], userId: string): T[] {
  return [...venues].sort((a, b) => Number(b.ownerId === userId) - Number(a.ownerId === userId));
}

/** Cơ sở user làm chủ hoặc đang là nhân viên (kể cả ADMIN: chỉ sân của chính họ, không phải toàn hệ thống). */
export function myVenuesScope(userId: string): Prisma.VenueWhereInput {
  return {
    OR: [
      { ownerId: userId },
      { status: "ACTIVE", staff: { some: { userId, isActive: true } } },
    ],
  };
}
