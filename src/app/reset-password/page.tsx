"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  LogIn,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/context/AuthContext";

interface TokenInspection {
  valid: boolean;
  reason?: string;
  message?: string;
}

function ResetPasswordContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { refreshUser } = useAuth();
  const token = searchParams.get("token")?.trim() || "";

  const [checking, setChecking] = useState(true);
  const [tokenValid, setTokenValid] = useState<boolean>(false);
  const [confirming, setConfirming] = useState(false);
  const [successMessage, setSuccessMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    let active = true;
    if (!token) {
      setTokenValid(false);
      setErrorMessage("Thiếu mã xác nhận đặt lại mật khẩu trong đường dẫn.");
      setChecking(false);
      return;
    }

    setChecking(true);
    setErrorMessage("");

    // GET chỉ kiểm tra trạng thái hiển thị; tuyệt đối không thay đổi mật khẩu khi mở liên kết.
    fetch(`/api/auth/reset-password?token=${encodeURIComponent(token)}`, {
      cache: "no-store",
    })
      .then(async (res) => {
        const json = (await res.json()) as {
          ok?: boolean;
          data?: TokenInspection;
          error?: { message?: string };
        };
        if (!active) return;
        if (!res.ok || !json.ok || !json.data) {
          setTokenValid(false);
          setErrorMessage(
            json.error?.message || "Không thể kiểm tra liên kết đặt lại mật khẩu."
          );
          return;
        }
        setTokenValid(json.data.valid);
        if (!json.data.valid) {
          setErrorMessage(
            json.data.message || "Liên kết đặt lại mật khẩu đã hết hạn hoặc đã được sử dụng."
          );
        }
      })
      .catch(() => {
        if (!active) return;
        setTokenValid(false);
        setErrorMessage("Không thể kết nối máy chủ để kiểm tra liên kết.");
      })
      .finally(() => {
        if (active) setChecking(false);
      });

    return () => {
      active = false;
    };
  }, [token]);

  const handleConfirm = async () => {
    if (!token || confirming) return;
    setConfirming(true);
    setErrorMessage("");

    try {
      const response = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });

      const json = (await response.json()) as {
        ok?: boolean;
        data?: { reset?: boolean; message?: string };
        error?: { message?: string };
      };

      if (!response.ok || !json.ok || !json.data?.reset) {
        const message =
          json.error?.message ||
          "Liên kết đặt lại mật khẩu đã hết hạn hoặc đã được sử dụng.";
        setTokenValid(false);
        setErrorMessage(message);
        toast.error(message);
        return;
      }

      const okMsg =
        json.data.message ||
        "Đặt lại mật khẩu thành công. Vui lòng đăng nhập bằng mật khẩu mới.";
      setSuccessMessage(okMsg);
      toast.success("Đặt lại mật khẩu thành công!");
      await refreshUser();
      setTimeout(() => {
        router.push("/login");
      }, 1500);
    } catch {
      const msg = "Không thể kết nối máy chủ. Vui lòng thử lại.";
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setConfirming(false);
    }
  };

  if (checking) {
    return (
      <div className="mx-auto flex min-h-[50vh] max-w-md items-center justify-center px-4">
        <div className="rounded-card border border-border bg-surface p-8 text-center shadow-sm">
          <div className="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-court-600 border-t-transparent" />
          <p className="mt-3 text-xs text-muted">Đang kiểm tra liên kết xác nhận...</p>
        </div>
      </div>
    );
  }

  if (successMessage) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <div className="space-y-4 rounded-card border border-emerald-200 bg-surface p-8 shadow-sm dark:border-emerald-900/60">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-50 text-emerald-600 dark:bg-emerald-950">
            <CheckCircle2 size={30} />
          </div>
          <h1 className="text-base font-bold text-ink">Đặt lại mật khẩu thành công!</h1>
          <p className="text-xs text-muted leading-relaxed">{successMessage}</p>
          <div className="pt-2">
            <Link
              href="/login"
              className="inline-flex w-full items-center justify-center gap-2 rounded-control bg-court-600 py-2.5 text-xs font-bold text-white transition hover:bg-court-700"
            >
              <LogIn size={15} />
              <span>Đăng nhập ngay</span>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (!tokenValid) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <div className="space-y-4 rounded-card border border-rose-200 bg-surface p-8 shadow-sm dark:border-rose-900/60">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-rose-50 text-rose-600 dark:bg-rose-950">
            <AlertCircle size={28} />
          </div>
          <h1 className="text-base font-bold text-ink">Liên kết không còn hiệu lực</h1>
          <p className="text-xs text-muted leading-relaxed">
            {errorMessage ||
              "Liên kết đặt lại mật khẩu đã hết hạn hoặc đã được sử dụng."}
          </p>
          <div className="space-y-2 pt-2">
            <Link
              href="/forgot-password"
              className="inline-flex w-full items-center justify-center gap-2 rounded-control bg-court-600 py-2.5 text-xs font-bold text-white transition hover:bg-court-700"
            >
              <RotateCcw size={15} />
              <span>Yêu cầu liên kết mới</span>
            </Link>
            <Link
              href="/login"
              className="block pt-1 text-xs font-medium text-muted hover:text-ink"
            >
              Quay lại đăng nhập
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-16 text-center">
      <div className="space-y-4 rounded-card border border-border bg-surface p-8 shadow-sm">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-court-50 text-court-600 dark:bg-court-950">
          <ShieldCheck size={28} />
        </div>

        <h1 className="text-base font-bold text-ink">Xác nhận đặt lại mật khẩu</h1>

        <p className="text-xs text-muted leading-relaxed">
          Bấm nút bên dưới để áp dụng mật khẩu mới bạn đã chọn và đăng xuất toàn bộ các phiên đăng nhập cũ.
        </p>

        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-control border border-rose-300 bg-rose-50 p-3 text-left text-xs text-rose-800"
          >
            <AlertCircle size={15} className="mt-0.5 shrink-0 text-rose-600" />
            <span>{errorMessage}</span>
          </div>
        )}

        <div className="space-y-2 pt-3">
          <button
            type="button"
            disabled={confirming || !token}
            onClick={handleConfirm}
            className="inline-flex w-full items-center justify-center gap-2 rounded-control bg-court-600 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-court-700 disabled:opacity-50 active:scale-95"
          >
            <KeyRound size={15} />
            <span>{confirming ? "Đang xác nhận..." : "Xác nhận đặt lại mật khẩu"}</span>
          </button>

          <Link
            href="/forgot-password"
            className="block pt-2 text-xs font-medium text-muted transition hover:text-ink"
          >
            Gửi yêu cầu đặt lại mật khẩu mới
          </Link>
        </div>
      </div>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <div className="min-h-screen bg-bg">
      <Suspense
        fallback={
          <div className="mx-auto flex min-h-[50vh] max-w-md items-center justify-center">
            <p className="text-xs text-muted">Đang tải...</p>
          </div>
        }
      >
        <ResetPasswordContent />
      </Suspense>
    </div>
  );
}
