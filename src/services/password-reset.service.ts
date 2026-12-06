import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import type { PrismaClient } from "@prisma/client";
import { normalizeEmail } from "../lib/auth-validation";
import {
  escapeHtml,
  getEmailAppOrigin,
  getResendConfig,
  sendEmailViaResend,
} from "../lib/resend-email";
import { serializable } from "../lib/transaction";

export const PASSWORD_RESET_TTL_MINUTES = 15;
export const NEUTRAL_PASSWORD_RESET_MESSAGE =
  "Nếu email đủ điều kiện, bạn sẽ nhận được thư xác nhận đặt lại mật khẩu.";

export interface RequestPasswordResetInput {
  email: string;
  password: string;
}

export interface RequestPasswordResetOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export interface RequestPasswordResetResult {
  success: true;
  message: string;
  issued: boolean;
  emailSent: boolean;
  requestId?: string;
}

export interface InspectPasswordResetResult {
  valid: boolean;
  reason?: "MISSING" | "INVALID" | "USED" | "EXPIRED" | "STALE";
  message: string;
}

export interface ConfirmPasswordResetResult {
  success: boolean;
  code: string;
  status: 200 | 400 | 409 | 410;
  message: string;
}

function hashResetToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

function buildPasswordResetEmailContent(resetUrl: string): {
  subject: string;
  html: string;
  text: string;
} {
  const safeUrl = escapeHtml(resetUrl);
  const subject = "[SmashBook] Xác nhận đặt lại mật khẩu tài khoản";
  const html = `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Xác nhận đặt lại mật khẩu - SmashBook</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #f8fafc; padding: 24px; color: #1e293b;">
  <div style="max-width: 560px; margin: 0 auto; background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,0.05);">
    <div style="text-align: center; margin-bottom: 24px;">
      <span style="font-size: 32px;">🏸</span>
      <h2 style="color: #0f172a; margin: 8px 0 0 0; font-size: 20px;">SmashBook</h2>
    </div>

    <p style="font-size: 14px; line-height: 1.6;">Xin chào bạn,</p>
    <p style="font-size: 14px; line-height: 1.6;">
      Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản SmashBook gắn với địa chỉ email này. Mật khẩu mới chỉ được áp dụng sau khi bạn bấm nút xác nhận bên dưới.
    </p>

    <div style="text-align: center; margin: 28px 0;">
      <a href="${safeUrl}" style="background-color: #1d3db8; color: #ffffff; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 14px; display: inline-block;">
        Xác nhận đặt lại mật khẩu
      </a>
    </div>

    <p style="font-size: 13px; color: #475569; line-height: 1.6;">
      • Liên kết xác nhận này có hiệu lực trong <strong>${PASSWORD_RESET_TTL_MINUTES} phút</strong> và chỉ dùng được một lần.<br>
      • Nếu bạn không yêu cầu đặt lại mật khẩu, hãy bỏ qua thư này. Mật khẩu hiện tại của bạn vẫn giữ nguyên và an toàn.
    </p>

    <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
    <p style="font-size: 11px; color: #94a3b8; text-align: center; margin: 0;">
      SmashBook Badminton Court Booking · Thư tự động, vui lòng không phản hồi thư này.
    </p>
  </div>
</body>
</html>`;

  const text = [
    "SmashBook - Xác nhận đặt lại mật khẩu",
    "",
    "Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản SmashBook của bạn.",
    `Mở liên kết sau để xác nhận đặt lại mật khẩu (hiệu lực ${PASSWORD_RESET_TTL_MINUTES} phút, chỉ dùng 1 lần):`,
    resetUrl,
    "",
    "Nếu bạn không yêu cầu thao tác này, vui lòng bỏ qua thư này. Mật khẩu hiện tại của bạn sẽ không thay đổi.",
  ].join("\n");

  return { subject, html, text };
}

/**
 * Tạo yêu cầu đặt lại mật khẩu (chỉ áp dụng cho tài khoản đang hoạt động có email đã xác minh).
 * Luôn trả về thông điệp trung tính để tránh lộ thông tin tài khoản.
 */
export async function requestPasswordReset(
  db: PrismaClient,
  input: RequestPasswordResetInput,
  options: RequestPasswordResetOptions = {}
): Promise<RequestPasswordResetResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const normalizedEmail = normalizeEmail(input.email);

  const candidate = await db.user.findUnique({
    where: { email: normalizedEmail },
    select: {
      id: true,
      email: true,
      emailVerified: true,
      status: true,
      tokenVersion: true,
    },
  });

  if (
    !candidate ||
    candidate.status !== "ACTIVE" ||
    !candidate.emailVerified ||
    !candidate.email ||
    normalizeEmail(candidate.email) !== normalizedEmail
  ) {
    return {
      success: true,
      message: NEUTRAL_PASSWORD_RESET_MESSAGE,
      issued: false,
      emailSent: false,
    };
  }

  let origin: string;
  try {
    origin = getEmailAppOrigin({ requireHttps: true, env });
  } catch {
    console.warn("[PASSWORD_RESET] Thiếu origin HTTPS hợp lệ để dựng liên kết đặt lại mật khẩu.");
    return {
      success: true,
      message: NEUTRAL_PASSWORD_RESET_MESSAGE,
      issued: false,
      emailSent: false,
    };
  }

  if (!getResendConfig(env)) {
    console.warn("[PASSWORD_RESET] Thiếu cấu hình Resend.");
    return {
      success: true,
      message: NEUTRAL_PASSWORD_RESET_MESSAGE,
      issued: false,
      emailSent: false,
    };
  }

  // Băm mật khẩu mới trước khi mở transaction Serializable để tránh giữ khóa DB lâu.
  const passwordHash = await bcrypt.hash(input.password, 10);
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = hashResetToken(rawToken);
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000);

  const created = await serializable(db, async (tx) => {
    const freshUser = await tx.user.findUnique({
      where: { id: candidate.id },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        status: true,
        tokenVersion: true,
      },
    });

    if (
      !freshUser ||
      freshUser.status !== "ACTIVE" ||
      !freshUser.emailVerified ||
      !freshUser.email ||
      normalizeEmail(freshUser.email) !== normalizedEmail
    ) {
      return null;
    }

    // Vô hiệu hóa toàn bộ yêu cầu cũ chưa tiêu thụ của cùng tài khoản một cách nguyên tử.
    await tx.passwordResetRequest.updateMany({
      where: {
        userId: freshUser.id,
        usedAt: null,
        invalidatedAt: null,
      },
      data: {
        invalidatedAt: now,
      },
    });

    return tx.passwordResetRequest.create({
      data: {
        userId: freshUser.id,
        email: normalizedEmail,
        tokenHash,
        passwordHash,
        tokenVersion: freshUser.tokenVersion,
        expiresAt,
      },
      select: {
        id: true,
      },
    });
  });

  if (!created) {
    return {
      success: true,
      message: NEUTRAL_PASSWORD_RESET_MESSAGE,
      issued: false,
      emailSent: false,
    };
  }

  const resetUrl = `${origin}/reset-password?token=${rawToken}`;
  const content = buildPasswordResetEmailContent(resetUrl);

  const sendResult = await sendEmailViaResend({
    to: normalizedEmail,
    subject: content.subject,
    html: content.html,
    text: content.text,
    idempotencyKey: `password-reset-${created.id}`,
    tags: [{ name: "category", value: "password_reset" }],
    fetchImpl: options.fetchImpl,
    env,
  });

  if (!sendResult.ok && sendResult.outcome === "DEFINITIVE_FAILURE") {
    await db.passwordResetRequest
      .updateMany({
        where: { id: created.id, usedAt: null, invalidatedAt: null },
        data: { invalidatedAt: new Date() },
      })
      .catch(() => {
        console.warn("[PASSWORD_RESET] Không thể thu hồi yêu cầu sau khi Resend từ chối.");
      });
  }

  return {
    success: true,
    message: NEUTRAL_PASSWORD_RESET_MESSAGE,
    issued: true,
    emailSent: sendResult.ok,
    requestId: created.id,
  };
}

/**
 * Kiểm tra trạng thái token ở chế độ chỉ đọc (không tiêu thụ hay ghi đè dữ liệu)
 * để trang GET /reset-password hiển thị giao diện xác nhận an toàn với link scanner.
 */
export async function inspectPasswordResetToken(
  db: PrismaClient,
  rawToken: string,
  now = new Date()
): Promise<InspectPasswordResetResult> {
  const trimmed = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!trimmed) {
    return {
      valid: false,
      reason: "MISSING",
      message: "Thiếu mã xác nhận đặt lại mật khẩu.",
    };
  }

  const tokenHash = hashResetToken(trimmed);
  const resetReq = await db.passwordResetRequest.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      userId: true,
      email: true,
      tokenVersion: true,
      expiresAt: true,
      usedAt: true,
      invalidatedAt: true,
    },
  });

  if (!resetReq) {
    return {
      valid: false,
      reason: "INVALID",
      message: "Liên kết đặt lại mật khẩu không hợp lệ hoặc không tồn tại.",
    };
  }

  if (resetReq.usedAt || resetReq.invalidatedAt) {
    return {
      valid: false,
      reason: "USED",
      message: "Liên kết đặt lại mật khẩu đã được sử dụng hoặc đã bị thay thế.",
    };
  }

  if (resetReq.expiresAt <= now) {
    return {
      valid: false,
      reason: "EXPIRED",
      message: "Liên kết đặt lại mật khẩu đã hết hạn (hiệu lực 15 phút).",
    };
  }

  const user = await db.user.findUnique({
    where: { id: resetReq.userId },
    select: {
      id: true,
      email: true,
      emailVerified: true,
      status: true,
      tokenVersion: true,
    },
  });

  if (
    !user ||
    user.status !== "ACTIVE" ||
    !user.emailVerified ||
    !user.email ||
    normalizeEmail(user.email) !== resetReq.email ||
    user.tokenVersion !== resetReq.tokenVersion
  ) {
    return {
      valid: false,
      reason: "STALE",
      message: "Liên kết này không còn hợp lệ do thông tin tài khoản hoặc phiên đã thay đổi.",
    };
  }

  return {
    valid: true,
    message: "Sẵn sàng xác nhận đặt lại mật khẩu.",
  };
}

/**
 * Xác nhận và áp dụng mật khẩu mới một cách nguyên tử khi người dùng bấm nút trên web.
 * Hai yêu cầu POST đồng thời chỉ có tối đa một yêu cầu thành công.
 */
export async function confirmPasswordReset(
  db: PrismaClient,
  rawToken: string,
  now = new Date()
): Promise<ConfirmPasswordResetResult> {
  const trimmed = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!trimmed) {
    return {
      success: false,
      code: "TOKEN_MISSING",
      status: 400,
      message: "Thiếu mã xác nhận đặt lại mật khẩu.",
    };
  }

  const tokenHash = hashResetToken(trimmed);

  class ResetRollbackError extends Error {
    constructor(public readonly result: ConfirmPasswordResetResult) {
      super(result.message);
    }
  }

  try {
    return await serializable(db, async (tx) => {
    const resetReq = await tx.passwordResetRequest.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        userId: true,
        email: true,
        passwordHash: true,
        tokenVersion: true,
        expiresAt: true,
        usedAt: true,
        invalidatedAt: true,
      },
    });

    if (!resetReq) {
      return {
        success: false,
        code: "TOKEN_INVALID",
        status: 400,
        message: "Liên kết đặt lại mật khẩu không hợp lệ.",
      };
    }

    if (resetReq.usedAt || resetReq.invalidatedAt) {
      return {
        success: false,
        code: "TOKEN_USED",
        status: 409,
        message: "Liên kết đặt lại mật khẩu đã được sử dụng hoặc không còn hiệu lực.",
      };
    }

    if (resetReq.expiresAt <= now) {
      return {
        success: false,
        code: "TOKEN_EXPIRED",
        status: 410,
        message: "Liên kết đặt lại mật khẩu đã hết hạn. Vui lòng yêu cầu liên kết mới.",
      };
    }

    const user = await tx.user.findUnique({
      where: { id: resetReq.userId },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        status: true,
        tokenVersion: true,
      },
    });

    if (
      !user ||
      user.status !== "ACTIVE" ||
      !user.emailVerified ||
      !user.email ||
      normalizeEmail(user.email) !== resetReq.email ||
      user.tokenVersion !== resetReq.tokenVersion
    ) {
      return {
        success: false,
        code: "TOKEN_STALE",
        status: 409,
        message: "Liên kết đặt lại mật khẩu không còn hợp lệ với tài khoản hiện tại.",
      };
    }

    const consumed = await tx.passwordResetRequest.updateMany({
      where: {
        id: resetReq.id,
        usedAt: null,
        invalidatedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        usedAt: now,
      },
    });

    if (consumed.count !== 1) {
      return {
        success: false,
        code: "TOKEN_USED",
        status: 409,
        message: "Liên kết đặt lại mật khẩu đã được sử dụng hoặc đã hết hạn.",
      };
    }

    await tx.passwordResetRequest.updateMany({
      where: {
        userId: user.id,
        id: { not: resetReq.id },
        usedAt: null,
        invalidatedAt: null,
      },
      data: {
        invalidatedAt: now,
      },
    });

      const updatedUser = await tx.user.updateMany({
        where: {
          id: user.id,
          status: "ACTIVE",
          email: user.email,
          emailVerified: { not: null },
          tokenVersion: resetReq.tokenVersion,
        },
        data: {
          passwordHash: resetReq.passwordHash,
          tokenVersion: { increment: 1 },
        },
      });

      if (updatedUser.count !== 1) {
        throw new ResetRollbackError({
          success: false,
          code: "TOKEN_STALE",
          status: 409,
          message: "Không thể hoàn tất đặt lại mật khẩu do phiên tài khoản đã thay đổi.",
        });
      }

      return {
        success: true,
        code: "PASSWORD_RESET_SUCCESS",
        status: 200,
        message: "Đặt lại mật khẩu thành công. Vui lòng đăng nhập bằng mật khẩu mới.",
      };
    });
  } catch (error) {
    if (error instanceof ResetRollbackError) {
      return error.result;
    }
    throw error;
  }
}
