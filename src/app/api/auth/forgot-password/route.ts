import { db } from "@/lib/db";
import { assertSameOrigin } from "@/lib/admin-policy";
import {
  normalizeEmail,
  passwordResetRequestSchema,
} from "@/lib/auth-validation";
import { apiError, apiOk } from "@/lib/http";
import {
  rateLimitErrorResponse,
  rateLimitIdentifier,
  rateLimitIp,
} from "@/lib/rate-limit";
import { PaymentError } from "@/lib/sepay";
import { requestPasswordReset } from "@/services/password-reset.service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
} as const;

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    await rateLimitIp(request, "FORGOT_PASSWORD_IP");

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "Dữ liệu yêu cầu không hợp lệ.",
          },
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const validation = passwordResetRequestSchema.safeParse(body);
    if (!validation.success) {
      const fields: Record<string, string> = {};
      for (const issue of validation.error.issues) {
        const key = String(issue.path[0] || "form");
        if (!fields[key]) fields[key] = issue.message;
      }
      const firstMessage =
        validation.error.issues[0]?.message ||
        "Thông tin đặt lại mật khẩu không hợp lệ.";
      return Response.json(
        {
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: firstMessage,
            fields,
          },
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const normalizedEmail = normalizeEmail(validation.data.email);
    await rateLimitIdentifier("FORGOT_PASSWORD_IDENTIFIER", normalizedEmail);

    const result = await requestPasswordReset(db, {
      email: normalizedEmail,
      password: validation.data.password,
    });

    return Response.json(
      { ok: true, data: { message: result.message } },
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
      "[FORGOT_PASSWORD_ROUTE] Lỗi xử lý yêu cầu:",
      error instanceof Error ? error.name : "UNKNOWN"
    );
    const res = apiError(
      "INTERNAL_ERROR",
      "Không thể xử lý yêu cầu đặt lại mật khẩu lúc này. Vui lòng thử lại sau.",
      500
    );
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("Referrer-Policy", "no-referrer");
    return res;
  }
}

export async function GET() {
  const res = apiOk({ ready: true });
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}
