import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { assertSameOrigin } from "@/lib/admin-policy";
import { AUTH_COOKIE } from "@/lib/auth-token";
import { passwordResetConfirmSchema } from "@/lib/auth-validation";
import { apiError } from "@/lib/http";
import { rateLimitErrorResponse, rateLimitIp } from "@/lib/rate-limit";
import { PaymentError } from "@/lib/sepay";
import {
  confirmPasswordReset,
  inspectPasswordResetToken,
} from "@/services/password-reset.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
} as const;

export async function GET(request: Request) {
  try {
    const token = new URL(request.url).searchParams.get("token") || "";
    const status = await inspectPasswordResetToken(db, token);
    return Response.json(
      { ok: true, data: status },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.warn(
      "[RESET_PASSWORD_GET] Lỗi kiểm tra liên kết:",
      error instanceof Error ? error.name : "UNKNOWN"
    );
    return Response.json(
      {
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: "Không thể kiểm tra liên kết đặt lại mật khẩu lúc này.",
        },
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await rateLimitIp(request, "RESET_PASSWORD_CONFIRM_IP");

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "Dữ liệu xác nhận không hợp lệ.",
          },
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const validation = passwordResetConfirmSchema.safeParse(body);
    if (!validation.success) {
      const msg =
        validation.error.issues[0]?.message ||
        "Thiếu mã xác nhận đặt lại mật khẩu.";
      return Response.json(
        {
          ok: false,
          error: {
            code: "TOKEN_MISSING",
            message: msg,
          },
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await confirmPasswordReset(db, validation.data.token);
    if (!result.success) {
      return Response.json(
        {
          ok: false,
          error: {
            code: result.code,
            message: result.message,
          },
        },
        { status: result.status, headers: NO_STORE_HEADERS }
      );
    }

    // Dọn cookie hiện tại trên trình duyệt xác nhận (các phiên khác đã bị thu hồi qua tokenVersion).
    try {
      cookies().set(AUTH_COOKIE.name, "", {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: 0,
      });
    } catch {
      // Bỏ qua nếu môi trường gọi trực tiếp không có Next request cookie store.
    }

    return Response.json(
      {
        ok: true,
        data: {
          reset: true,
          message: result.message,
        },
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    const rateLimited = rateLimitErrorResponse(error, "auth");
    if (rateLimited) {
      rateLimited.headers.set("Referrer-Policy", "no-referrer");
      return rateLimited;
    }
    if (error instanceof PaymentError) {
      const res = apiError("FORBIDDEN", error.message, error.status);
      res.headers.set("Cache-Control", "no-store");
      res.headers.set("Referrer-Policy", "no-referrer");
      return res;
    }
    console.warn(
      "[RESET_PASSWORD_POST] Lỗi xác nhận đặt lại mật khẩu:",
      error instanceof Error ? error.name : "UNKNOWN"
    );
    const res = apiError(
      "INTERNAL_ERROR",
      "Không thể đặt lại mật khẩu lúc này. Vui lòng thử lại sau.",
      500
    );
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("Referrer-Policy", "no-referrer");
    return res;
  }
}
