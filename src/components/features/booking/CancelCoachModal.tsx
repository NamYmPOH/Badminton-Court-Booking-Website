"use client";

import { useState, useEffect, useRef } from "react";
import { AlertCircle, X, CheckCircle2, Clock, UserMinus, ShieldCheck } from "lucide-react";
import { formatVND } from "@/lib/utils";

interface CoachCancellationPreviewData {
  bookingCode: string;
  coachBookingId: string;
  coachName: string;
  coachStatus: string;
  startsAt: string;
  endsAt: string;
  hoursRemaining: number;
  isPastOrStarted: boolean;
  canCancel: boolean;
  cannotCancelReason: string | null;
  policyVersion: string;
  refundRate: number;
  coachFee: number;
  expectedRefundAmount: number;
  forfeitedFee: number;
  courtRemainingAmount: number;
  courtStatusLabel: string;
  summary: string;
}

interface CancelCoachModalProps {
  isOpen: boolean;
  bookingCode: string;
  coachBookingId?: string;
  onClose: () => void;
  onCancelled?: () => void;
}

export function CancelCoachModal({
  isOpen,
  bookingCode,
  coachBookingId,
  onClose,
  onCancelled,
}: CancelCoachModalProps) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [preview, setPreview] = useState<CoachCancellationPreviewData | null>(null);
  const [error, setError] = useState("");
  const [successMessage, setSuccessMessage] = useState("");

  const activeRequestIdRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!isOpen || !bookingCode) return;
    setError("");
    setSuccessMessage("");
    setReason("");
    setBusy(false);
    setPreview(null);
    setLoadingPreview(true);
    const reqId = ++activeRequestIdRef.current;

    const query = coachBookingId ? `?coachBookingId=${encodeURIComponent(coachBookingId)}` : "";
    fetch(
      `/api/bookings/${encodeURIComponent(bookingCode)}/coach/cancellation-preview${query}`,
      { cache: "no-store" }
    )
      .then(async (res) => {
        const data = await res.json();
        if (reqId !== activeRequestIdRef.current) return;
        if (!res.ok) throw new Error(data.message || "Không thể tải thông tin hủy buổi HLV.");
        setPreview(data);
      })
      .catch((err) => {
        if (reqId !== activeRequestIdRef.current) return;
        setError(err instanceof Error ? err.message : "Không thể tải thông tin hủy buổi HLV.");
      })
      .finally(() => {
        if (reqId === activeRequestIdRef.current) setLoadingPreview(false);
      });
  }, [isOpen, bookingCode, coachBookingId]);

  useEffect(() => {
    if (isOpen && !successMessage && !loadingPreview && preview?.canCancel) {
      const timer = setTimeout(() => textareaRef.current?.focus(), 50);
      return () => clearTimeout(timer);
    }
  }, [isOpen, successMessage, loadingPreview, preview?.canCancel]);

  if (!isOpen) return null;

  async function handleConfirm(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !preview?.canCancel || reason.trim().length < 5) return;
    const reqId = ++activeRequestIdRef.current;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(
        `/api/bookings/${encodeURIComponent(bookingCode)}/coach/cancel`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reason: reason.trim(),
            coachBookingId: preview.coachBookingId,
          }),
        }
      );
      const data = await res.json();
      if (reqId !== activeRequestIdRef.current) return;
      if (!res.ok) throw new Error(data.message || "Không thể hủy buổi huấn luyện viên.");
      setSuccessMessage(
        data.message ||
          (data.refundAmount > 0
            ? `Đã hủy HLV · Chờ hoàn ${formatVND(data.refundAmount)}`
            : "Đã hủy HLV · Sân vẫn được giữ")
      );
      onCancelled?.();
    } catch (err) {
      if (reqId !== activeRequestIdRef.current) return;
      setError(err instanceof Error ? err.message : "Có lỗi xảy ra khi hủy buổi HLV.");
    } finally {
      if (reqId === activeRequestIdRef.current) setBusy(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="cancel-coach-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-sm"
        onClick={!busy ? onClose : undefined}
        aria-hidden="true"
      />

      <div className="relative w-full max-w-lg overflow-hidden rounded-card border border-border bg-surface p-6 shadow-2xl">
        <button
          type="button"
          disabled={busy}
          onClick={onClose}
          className="absolute right-4 top-4 rounded-full p-1 text-muted hover:bg-court-50 hover:text-ink"
          aria-label="Đóng"
        >
          <X size={18} />
        </button>

        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-amber-500/10 text-amber-600">
            <UserMinus size={20} />
          </div>
          <div>
            <h3 id="cancel-coach-title" className="text-base font-bold text-ink">
              Hủy riêng Huấn luyện viên (giữ sân)
            </h3>
            <p className="mt-0.5 font-mono text-xs font-semibold text-court-600">
              Mã đơn: #{bookingCode}
            </p>
          </div>
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
            {error}
          </div>
        )}

        {successMessage ? (
          <div className="mt-4 space-y-4">
            <div className="flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-xs text-emerald-900">
              <CheckCircle2 size={20} className="shrink-0 text-emerald-600" />
              <div>
                <p className="font-bold text-sm">{successMessage}</p>
                <p className="mt-1 leading-relaxed">
                  Lịch đặt sân của bạn vẫn còn nguyên hiệu lực. Khoản hoàn phí HLV (nếu có) đang chờ cơ sở hoặc quản trị viên chi hoàn.
                </p>
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="rounded-control bg-court-600 px-5 py-2 text-xs font-semibold text-white hover:bg-court-700"
              >
                Đóng
              </button>
            </div>
          </div>
        ) : loadingPreview ? (
          <div className="my-8 flex flex-col items-center justify-center text-xs text-muted">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-court-600 border-t-transparent" />
            <span className="mt-2.5">Đang tính chính sách hủy riêng HLV...</span>
          </div>
        ) : preview ? (
          <form onSubmit={handleConfirm} className="mt-4 space-y-3.5">
            <div className="rounded-control border border-border bg-bg p-3.5 text-xs space-y-2">
              <div className="flex items-center justify-between border-b border-border/60 pb-2">
                <span className="text-muted">Huấn luyện viên:</span>
                <span className="font-semibold text-ink">{preview.coachName}</span>
              </div>
              <div className="flex items-center justify-between border-b border-border/60 pb-2">
                <span className="text-muted flex items-center gap-1">
                  <Clock size={13} className="text-court-600" />
                  Thời gian còn lại trước giờ dạy:
                </span>
                <span className="font-semibold text-ink">
                  {preview.isPastOrStarted ? "Đã bắt đầu / qua giờ" : `Còn ${preview.hoursRemaining} giờ`}
                </span>
              </div>
              <div className="flex items-center justify-between border-b border-border/60 pb-2">
                <span className="text-muted">Chính sách HLV (mốc 24/6 giờ):</span>
                <span className="font-bold text-ink">Hoàn {preview.refundRate}% phí HLV</span>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-1 text-[11px]">
                <div className="rounded border border-border/70 bg-surface p-2">
                  <div className="text-muted">Phí HLV</div>
                  <div className="mt-0.5 font-bold text-ink">{formatVND(preview.coachFee)}</div>
                </div>
                <div className="rounded border border-border/70 bg-surface p-2">
                  <div className="text-muted">Hoàn phí HLV</div>
                  <div className="mt-0.5 font-bold text-emerald-600">
                    {formatVND(preview.expectedRefundAmount)}
                  </div>
                </div>
                <div className="rounded border border-border/70 bg-surface p-2">
                  <div className="text-muted">Phí hủy HLV</div>
                  <div className="mt-0.5 font-bold text-rose-600">
                    {formatVND(preview.forfeitedFee)}
                  </div>
                </div>
              </div>
              <div className="flex items-start gap-2 rounded-lg border border-court-200 bg-court-50/70 p-2.5 text-[11px] text-court-900">
                <ShieldCheck size={14} className="mt-0.5 shrink-0 text-court-600" />
                <div>
                  <p className="font-semibold">
                    Sân vẫn được giữ. Bạn sẽ được hoàn {formatVND(preview.expectedRefundAmount)} phí HLV
                    {preview.forfeitedFee > 0
                      ? `, ${formatVND(preview.forfeitedFee)} còn lại là phí hủy HLV (không hoàn lại kể cả khi hủy sân sau này).`
                      : "."}
                  </p>
                  {preview.courtRemainingAmount > 0 && (
                    <p className="mt-0.5 text-court-700">
                      Phần tiền sân còn giữ trên đơn: {formatVND(preview.courtRemainingAmount)}.
                    </p>
                  )}
                </div>
              </div>
            </div>

            {!preview.canCancel ? (
              <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                <AlertCircle size={15} className="mt-0.5 shrink-0 text-rose-600" />
                <span>{preview.cannotCancelReason || "Không thể hủy riêng HLV cho đơn này."}</span>
              </div>
            ) : (
              <div>
                <label htmlFor="cancel-coach-reason" className="mb-1 block text-xs font-semibold text-ink">
                  Lý do hủy buổi HLV * (ít nhất 5 ký tự)
                </label>
                <textarea
                  id="cancel-coach-reason"
                  ref={textareaRef}
                  required
                  minLength={5}
                  maxLength={500}
                  rows={3}
                  placeholder="Nhập lý do bạn muốn hủy riêng buổi tập với HLV..."
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={busy}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-xs text-ink focus:border-court-500 disabled:opacity-50"
                />
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="rounded-control border border-border px-4 py-2 text-xs font-semibold text-muted hover:bg-court-50"
              >
                Đóng
              </button>
              {preview.canCancel && (
                <button
                  type="submit"
                  disabled={busy || reason.trim().length < 5}
                  className="rounded-control bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
                >
                  {busy ? "Đang hủy HLV…" : "Xác nhận hủy riêng HLV"}
                </button>
              )}
            </div>
          </form>
        ) : null}
      </div>
    </div>
  );
}
