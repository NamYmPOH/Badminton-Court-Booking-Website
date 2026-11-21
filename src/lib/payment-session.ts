import { cookies } from "next/headers";
import { db } from "./db";
import { AUTH_COOKIE, verifySessionToken } from "./auth-token";
import { PaymentError } from "./sepay";

export async function requirePaymentUser() {
  // Không chấp nhận secret mặc định của bản demo cho thao tác đặt sân thật.
  if (!process.env.AUTH_SECRET || process.env.AUTH_SECRET.length < 32) throw new PaymentError(503, "Đăng nhập chưa được cấu hình đầy đủ.");
  let token: string | undefined;
  try {
    token = cookies().get(AUTH_COOKIE.name)?.value;
  } catch {
    token = undefined;
  }
  const claims = token ? verifySessionToken(token) : null;
  if (!claims) throw new PaymentError(401, "Vui lòng đăng nhập trước khi đặt sân.");
  const user = await db.user.findUnique({
    where: { id: claims.userId },
    select: { id: true, status: true, tokenVersion: true },
  });
  if (!user || user.status !== "ACTIVE" || user.tokenVersion !== claims.tokenVersion) {
    throw new PaymentError(401, "Phiên đăng nhập đã hết hiệu lực. Vui lòng đăng nhập lại.");
  }
  return user.id;
}
