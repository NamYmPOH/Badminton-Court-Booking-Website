import { z } from "zod";
import { cookies } from "next/headers";
import { registerUser } from "@/services/auth.service";
import { signSessionToken, AUTH_COOKIE } from "@/lib/auth-token";
import { apiOk, apiError, handleApiError } from "@/lib/http";
import { rateLimitIp, rateLimitIdentifier, rateLimitErrorResponse } from "@/lib/rate-limit";

import { registerSchema } from "@/lib/auth-validation";

export async function POST(req: Request) {
  try {
    await rateLimitIp(req, "REGISTER_IP");
    const body = await req.json();
    const validation = registerSchema.safeParse(body);

    if (!validation.success) {
      const firstError = validation.error.issues[0]?.message || "Dữ liệu đăng ký không hợp lệ";
      return apiError("VALIDATION_ERROR", firstError, 400);
    }

    const { name, phone, password, email } = validation.data;
    await rateLimitIdentifier("REGISTER_IDENTIFIER", phone);
    if (email) await rateLimitIdentifier("REGISTER_IDENTIFIER", email);
    const result = await registerUser({
      name,
      phone,
      password,
      email: email || undefined,
    });

    if (!result.success) {
      return apiError(result.code, result.error, result.code === "SERVICE_UNAVAILABLE" ? 503 : 400);
    }

    // Tự động cấp session token để đăng nhập ngay sau khi đăng ký
    const token = signSessionToken(result.data.id, result.tokenVersion);
    const cookieStore = cookies();
    cookieStore.set(AUTH_COOKIE.name, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: AUTH_COOKIE.maxAge,
    });

    return apiOk({ user: result.data });
  } catch (error) {
    return rateLimitErrorResponse(error, "auth") ?? handleApiError(error);
  }
}
