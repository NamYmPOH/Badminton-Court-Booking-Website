import { cookies } from "next/headers";
import { AUTH_COOKIE, verifySessionToken } from "./auth-token";
import { getUserById } from "@/services/auth.service";
import type { AuthUser } from "@/types/auth";

export interface Session {
  user: AuthUser;
}

/**
 * Lấy phiên đăng nhập hiện tại từ cookie xác thực của SmashBook
 */
export async function getSession(): Promise<Session | null> {
  const cookieStore = cookies();
  const token = cookieStore.get(AUTH_COOKIE.name)?.value;
  if (!token) return null;

  const claims = verifySessionToken(token);
  if (!claims) return null;

  try {
    const user = await getUserById(claims.userId, claims.tokenVersion);
    if (!user) return null;
    return { user };
  } catch {
    return null;
  }
}
