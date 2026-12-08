import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requirePaymentUser } from "@/lib/payment-session";
import { myVenuesScope, sortOwnedVenuesFirst } from "@/lib/venue-operations";
import { paymentErrorResponse } from "@/lib/sepay";

export const dynamic = "force-dynamic";

// Danh sách cơ sở user làm chủ hoặc là nhân viên, cơ sở làm chủ xếp trước.
export async function GET() {
  try {
    const userId = await requirePaymentUser();
    const venues = await db.venue.findMany({
      where: myVenuesScope(userId),
      orderBy: { name: "asc" },
      select: { id: true, name: true, slug: true, address: true, status: true, ownerId: true },
    });
    return NextResponse.json({
      venues: sortOwnedVenuesFirst(venues, userId).map(({ ownerId, ...v }) => ({ ...v, isOwner: ownerId === userId })),
    });
  } catch (error) {
    return paymentErrorResponse(error);
  }
}
