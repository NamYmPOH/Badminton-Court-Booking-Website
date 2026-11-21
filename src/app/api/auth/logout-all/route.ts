import { cookies } from "next/headers";
import { AUTH_COOKIE, verifySessionToken } from "@/lib/auth-token";
import { assertSameOrigin } from "@/lib/admin-policy";
import { db } from "@/lib/db";
import { apiOk } from "@/lib/http";
import { PaymentError, paymentErrorResponse } from "@/lib/sepay";
import { serializable } from "@/lib/transaction";

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    if (!process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32) {
      throw new PaymentError(503, "Đăng nhập chưa được cấu hình đầy đủ.");
    }
    const cookieStore = cookies();
    const token = cookieStore.get(AUTH_COOKIE.name)?.value;
    const claims = token ? verifySessionToken(token) : null;
    if (!claims) throw new PaymentError(401, "Vui lòng đăng nhập lại.");

    await serializable(db, async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: claims.userId },
        select: { id: true, status: true, tokenVersion: true },
      });
      if (!user || user.status !== "ACTIVE" || user.tokenVersion !== claims.tokenVersion) {
        throw new PaymentError(401, "Phiên đăng nhập đã hết hiệu lực. Vui lòng đăng nhập lại.");
      }
      await tx.user.update({
        where: { id: user.id },
        data: { tokenVersion: { increment: 1 } },
      });
    });

    cookieStore.set(AUTH_COOKIE.name, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
    return apiOk({ loggedOut: true });
  } catch (error) {
    return paymentErrorResponse(error);
  }
}
