"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowLeft, Mail, Lock, AlertCircle, CheckCircle2 } from "lucide-react";
import { BRAND } from "@/lib/config/brand";
import {
  evaluatePasswordStrength,
  normalizeEmail,
  passwordResetRequestSchema,
} from "@/lib/auth-validation";

interface FieldErrors {
  email?: string;
  password?: string;
  confirmPassword?: string;
}

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [generalError, setGeneralError] = useState("");
  const [submittedMessage, setSubmittedMessage] = useState("");

  const { hasMinLen, hasLetter, hasNumber } = evaluatePasswordStrength(password);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFieldErrors({});
    setGeneralError("");

    const validation = passwordResetRequestSchema.safeParse({
      email,
      password,
      confirmPassword,
    });

    if (!validation.success) {
      const nextErrors: FieldErrors = {};
      for (const issue of validation.error.issues) {
        const key = String(issue.path[0] || "");
        if (key === "email" && !nextErrors.email) nextErrors.email = issue.message;
        if (key === "password" && !nextErrors.password) nextErrors.password = issue.message;
        if (key === "confirmPassword" && !nextErrors.confirmPassword) {
          nextErrors.confirmPassword = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      setGeneralError(
        validation.error.issues[0]?.message ||
          "Vui lòng kiểm tra lại thông tin đã nhập."
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const response = await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: normalizeEmail(email),
          password,
          confirmPassword,
        }),
      });

      const json = (await response.json()) as {
        ok?: boolean;
        data?: { message?: string };
        error?: { message?: string; fields?: FieldErrors };
      };

      if (!response.ok || !json.ok) {
        if (json.error?.fields) {
          setFieldErrors(json.error.fields);
        }
        setGeneralError(
          json.error?.message ||
            "Không thể gửi yêu cầu đặt lại mật khẩu. Vui lòng thử lại."
        );
        return;
      }

      setPassword("");
      setConfirmPassword("");
      setSubmittedMessage(
        json.data?.message ||
          "Nếu email đủ điều kiện, bạn sẽ nhận được thư xác nhận đặt lại mật khẩu."
      );
    } catch {
      setGeneralError(
        "Không thể kết nối máy chủ. Vui lòng kiểm tra kết nối mạng và thử lại."
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-[calc(100vh-4rem)] items-center justify-center px-4 py-12 sm:px-6">
      <div className="w-full max-w-md rounded-card border border-border bg-surface p-6 shadow-lg sm:p-8">
        <Link
          href="/login"
          className="mb-6 inline-flex items-center gap-1.5 text-xs font-semibold text-muted hover:text-ink"
        >
          <ArrowLeft size={16} />
          <span>Quay lại đăng nhập</span>
        </Link>

        <div className="text-center">
          <span className="text-3xl">🏸</span>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-ink">
            Đặt lại mật khẩu {BRAND.name}
          </h1>
          <p className="mt-1 text-xs text-muted leading-relaxed">
            Nhập email đã xác minh cùng mật khẩu mới bạn muốn sử dụng. Chúng tôi sẽ gửi thư xác nhận trước khi áp dụng.
          </p>
        </div>

        {submittedMessage ? (
          <div className="mt-6 space-y-4">
            <div className="rounded-control border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-900 dark:border-emerald-900/50 dark:bg-emerald-950/40 dark:text-emerald-200 space-y-2">
              <div className="flex items-start gap-2">
                <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald-600" />
                <p className="font-semibold leading-relaxed">{submittedMessage}</p>
              </div>
              <p className="text-[11px] leading-relaxed opacity-90">
                Vui lòng kiểm tra hộp thư đến hoặc mục thư rác. Liên kết xác nhận có hiệu lực trong 15 phút và mật khẩu mới chỉ có hiệu lực sau khi bạn bấm xác nhận trong thư.
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <Link
                href="/login"
                className="inline-flex w-full items-center justify-center rounded-control bg-court-600 py-3 text-xs font-bold text-white transition hover:bg-court-700"
              >
                Về trang đăng nhập
              </Link>
              <button
                type="button"
                onClick={() => {
                  setSubmittedMessage("");
                  setGeneralError("");
                  setFieldErrors({});
                }}
                className="inline-flex w-full items-center justify-center rounded-control border border-border py-2.5 text-xs font-semibold text-muted transition hover:text-ink"
              >
                Gửi lại yêu cầu khác
              </button>
            </div>
          </div>
        ) : (
          <>
            {generalError && (
              <div
                role="alert"
                className="mt-4 flex items-center gap-2 rounded-control border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-400"
              >
                <AlertCircle size={16} className="shrink-0" />
                <span>{generalError}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-4">
              <div>
                <label htmlFor="reset-email" className="block text-xs font-medium text-ink">
                  Email <span className="text-rose-500">*</span>
                </label>
                <div className="mt-1 flex items-center gap-2 rounded-control border border-border bg-surface px-3 py-2.5 text-sm focus-within:border-court-500 focus-within:ring-1 focus-within:ring-court-500">
                  <Mail size={16} className="text-muted" />
                  <input
                    id="reset-email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="email@example.com"
                    className="w-full bg-transparent text-sm text-ink outline-none placeholder:text-muted/70"
                  />
                </div>
                {fieldErrors.email && (
                  <p className="mt-1 text-[11px] font-medium text-rose-600">{fieldErrors.email}</p>
                )}
              </div>

              <div>
                <label htmlFor="reset-password" className="block text-xs font-medium text-ink">
                  Mật khẩu mới <span className="text-rose-500">*</span>
                </label>
                <div className="mt-1 flex items-center gap-2 rounded-control border border-border bg-surface px-3 py-2.5 text-sm focus-within:border-court-500 focus-within:ring-1 focus-within:ring-court-500">
                  <Lock size={16} className="text-muted" />
                  <input
                    id="reset-password"
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Tối thiểu 8 ký tự, có chữ và số"
                    className="w-full bg-transparent text-sm text-ink outline-none placeholder:text-muted/70"
                  />
                </div>
                {password.length > 0 && (
                  <div className="mt-2 flex gap-3 text-[11px]">
                    <span className={hasMinLen ? "font-medium text-emerald-600" : "text-muted"}>
                      {hasMinLen ? "✓" : "○"} Tối thiểu 8 ký tự
                    </span>
                    <span className={hasLetter ? "font-medium text-emerald-600" : "text-muted"}>
                      {hasLetter ? "✓" : "○"} Có chữ
                    </span>
                    <span className={hasNumber ? "font-medium text-emerald-600" : "text-muted"}>
                      {hasNumber ? "✓" : "○"} Có số
                    </span>
                  </div>
                )}
                {fieldErrors.password && (
                  <p className="mt-1 text-[11px] font-medium text-rose-600">{fieldErrors.password}</p>
                )}
              </div>

              <div>
                <label htmlFor="reset-confirm-password" className="block text-xs font-medium text-ink">
                  Nhập lại mật khẩu mới <span className="text-rose-500">*</span>
                </label>
                <div className="mt-1 flex items-center gap-2 rounded-control border border-border bg-surface px-3 py-2.5 text-sm focus-within:border-court-500 focus-within:ring-1 focus-within:ring-court-500">
                  <Lock size={16} className="text-muted" />
                  <input
                    id="reset-confirm-password"
                    name="confirmPassword"
                    type="password"
                    autoComplete="new-password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Nhập lại mật khẩu mới"
                    className="w-full bg-transparent text-sm text-ink outline-none placeholder:text-muted/70"
                  />
                </div>
                {fieldErrors.confirmPassword && (
                  <p className="mt-1 text-[11px] font-medium text-rose-600">
                    {fieldErrors.confirmPassword}
                  </p>
                )}
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full rounded-control bg-court-600 py-3 text-xs font-bold text-white transition hover:bg-court-700 disabled:opacity-50"
              >
                {isSubmitting ? "Đang gửi yêu cầu..." : "Gửi thư xác nhận đặt lại mật khẩu"}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
