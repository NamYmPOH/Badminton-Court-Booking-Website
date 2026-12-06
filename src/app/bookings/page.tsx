"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { getUserBookings } from "@/services/booking.service";
import type { Booking } from "@/types/booking";
import { formatVND } from "@/lib/utils";
import { bookingTimeRanges, formatHour } from "@/lib/booking";
import {
  Calendar,
  Clock,
  MapPin,
  QrCode,
  Users,
  LogIn,
  RotateCcw,
  Layers,
  ArrowRightLeft,
  UserCheck,
  CloudRain,
  UserMinus,
} from "lucide-react";
import { CancelBookingNoticeModal } from "@/components/features/booking/CancelBookingNoticeModal";
import { CancelCoachModal } from "@/components/features/booking/CancelCoachModal";
import { RescheduleModal } from "@/components/features/booking/RescheduleModal";
import { TransferModal } from "@/components/features/booking/TransferModal";
import { IncidentModal } from "@/components/features/booking/IncidentModal";
import { StarRating } from "@/components/ui/StarRating";
import { useAuth } from "@/context/AuthContext";

function BookingsContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const currentTab =
    (searchParams.get("tab") as "upcoming" | "past" | "cancelled") || "upcoming";

  const { user, isLoading: authLoading } = useAuth();
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [cancelModalData, setCancelModalData] = useState<{
    code: string;
    venueName: string;
  } | null>(null);
  const [cancelCoachModalData, setCancelCoachModalData] = useState<{
    code: string;
    coachBookingId?: string;
  } | null>(null);
  const [rescheduleModalData, setRescheduleModalData] = useState<{
    code: string;
    venueName: string;
    date: string;
  } | null>(null);
  const [transferModalData, setTransferModalData] = useState<{
    code: string;
    venueName: string;
  } | null>(null);
  const [incidentModalData, setIncidentModalData] = useState<{
    code: string;
    venueName: string;
  } | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let isMounted = true;
    setLoading(true);
    setError("");

    getUserBookings(currentTab)
      .then((data) => {
        if (isMounted) {
          setBookings(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (isMounted) {
          setError(err.message || "Không tải được lịch đặt sân.");
          setBookings([]);
          setLoading(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [currentTab, refreshKey]);

  const renderBookingStatusBadge = (status: Booking["status"]) => {
    switch (status) {
      case "PENDING_PAYMENT":
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
            Đang giữ sân
          </span>
        );
      case "CONFIRMED":
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
            ✓ Đã xác nhận lịch
          </span>
        );
      case "CHECKED_IN":
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-sky-100 px-2.5 py-0.5 text-[11px] font-bold text-sky-800 dark:bg-sky-950/60 dark:text-sky-300">
            🏸 Đã nhận sân
          </span>
        );
      case "COMPLETED":
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-800 dark:bg-slate-800 dark:text-slate-300">
            ✓ Đã chơi
          </span>
        );
      case "NO_SHOW":
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-orange-100 px-2.5 py-0.5 text-[11px] font-bold text-orange-800 dark:bg-orange-950/60 dark:text-orange-300">
            ✕ Không đến chơi
          </span>
        );
      case "CANCELLED":
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-bold text-rose-800 dark:bg-rose-950/60 dark:text-rose-300">
            ✕ Đã huỷ
          </span>
        );
      case "EXPIRED":
        return (
          <span className="inline-flex items-center gap-1 rounded-full bg-slate-200 px-2.5 py-0.5 text-[11px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-400">
            ⏱ Hết hạn giữ sân
          </span>
        );
      default:
        return (
          <span className="rounded-full bg-muted/10 px-2.5 py-0.5 text-[11px] font-medium text-muted">
            {status}
          </span>
        );
    }
  };

  // Phân biệt rõ 4 trạng thái hủy/hoàn tiền và các trạng thái tài chính
  const renderPaymentStatus = (booking: Booking) => {
    if (booking.cancelRequestedAt && !booking.cancelApprovedAt) {
      return (
        <span className="font-semibold text-amber-600">
          Chờ duyệt hủy · đủ điều kiện tự duyệt sau 24h (mốc {new Date(booking.cancelReviewDueAt!).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })})
        </span>
      );
    }
    if (booking.cancelApprovedAt) {
      if (booking.refundAmountApproved === 0 && !booking.financialSummary?.hasLatePayments) {
        return <span className="font-semibold text-muted">Đã hủy, không được hoàn tiền</span>;
      }
      if (booking.paymentStatus === "REFUND_PENDING" || (booking.financialSummary?.pending ?? 0) > 0) {
        return <span className="font-semibold text-amber-600">Đã duyệt · Chờ hoàn tiền ({formatVND(booking.financialSummary?.pending ?? booking.refundAmountApproved ?? 0)})</span>;
      }
      if (booking.paymentStatus === "REFUNDED") {
        return <span className="font-semibold text-muted">Đã hoàn tiền ({formatVND(booking.financialSummary?.completed ?? booking.refundAmountApproved ?? 0)})</span>;
      }
    }
    if (booking.coach?.status === "CANCELLED" && booking.status === "CONFIRMED") {
      const pending = booking.financialSummary?.pending ?? booking.coach.refundAmount ?? 0;
      const completed = booking.financialSummary?.completed ?? 0;
      if (pending > 0) {
        return <span className="font-semibold text-amber-600">Đã hủy HLV · Chờ hoàn {formatVND(pending)}</span>;
      }
      if (completed > 0) {
        return <span className="font-semibold text-emerald-700">Đã hủy HLV · Đã hoàn {formatVND(completed)}</span>;
      }
      return <span className="font-semibold text-muted">Đã hủy HLV · Sân vẫn giữ</span>;
    }
    if (booking.paymentStatus === "PAID") {
      return <span className="font-semibold text-emerald-600">Đã thanh toán</span>;
    }
    if (booking.paymentStatus === "PARTIALLY_PAID") {
      return <span className="font-semibold text-sky-600">Đã thu một phần</span>;
    }
    if (booking.paymentStatus === "REFUNDED") {
      return <span className="font-semibold text-muted">Đã hoàn tiền</span>;
    }
    if (booking.paymentStatus === "REFUND_PENDING") {
      return <span className="font-semibold text-amber-600">Đang chờ hoàn tiền</span>;
    }
    if (booking.paymentStatus === "FAILED") {
      return <span className="font-semibold text-rose-600">Thanh toán thất bại</span>;
    }
    if (booking.paymentMethod === "AT_VENUE") {
      return <span className="font-semibold text-amber-600">Thu tiền tại sân</span>;
    }
    return <span className="font-semibold text-rose-600">Chưa thanh toán</span>;
  };

  const isUnauthenticated =
    !authLoading &&
    (!user ||
      error.toLowerCase().includes("đăng nhập") ||
      error.toLowerCase().includes("unauthorized"));

  return (
    <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
      {/* Modal huỷ lịch cá nhân */}
      <CancelBookingNoticeModal
        key={cancelModalData?.code || "none-cancel"}
        isOpen={cancelModalData !== null}
        bookingCode={cancelModalData?.code || ""}
        venueName={cancelModalData?.venueName || ""}
        onClose={() => setCancelModalData(null)}
        onCancelled={() => {
          setRefreshKey((k) => k + 1);
          setCancelModalData(null);
          router.push("/bookings?tab=cancelled");
        }}
      />

      {/* Modal tự hủy riêng HLV (giữ nguyên sân) */}
      <CancelCoachModal
        key={cancelCoachModalData?.code || "none-coach-cancel"}
        isOpen={cancelCoachModalData !== null}
        bookingCode={cancelCoachModalData?.code || ""}
        coachBookingId={cancelCoachModalData?.coachBookingId}
        onClose={() => setCancelCoachModalData(null)}
        onCancelled={() => {
          setRefreshKey((k) => k + 1);
        }}
      />

      {/* Modal đổi lịch */}
      {rescheduleModalData && (
        <RescheduleModal
          key={rescheduleModalData.code}
          isOpen={true}
          bookingCode={rescheduleModalData.code}
          venueName={rescheduleModalData.venueName}
          currentDate={rescheduleModalData.date}
          onClose={() => setRescheduleModalData(null)}
          onSuccess={() => {
            setRefreshKey((k) => k + 1);
            setRescheduleModalData(null);
          }}
        />
      )}

      {/* Modal chuyển nhượng */}
      {transferModalData && (
        <TransferModal
          key={transferModalData.code}
          isOpen={true}
          bookingCode={transferModalData.code}
          venueName={transferModalData.venueName}
          onClose={() => setTransferModalData(null)}
          onSuccess={() => {
            setRefreshKey((k) => k + 1);
            setTransferModalData(null);
          }}
        />
      )}

      {/* Modal báo sự cố bất khả kháng */}
      {incidentModalData && (
        <IncidentModal
          key={incidentModalData.code}
          isOpen={true}
          bookingCode={incidentModalData.code}
          venueName={incidentModalData.venueName}
          onClose={() => setIncidentModalData(null)}
          onSuccess={() => {
            setRefreshKey((k) => k + 1);
            setIncidentModalData(null);
          }}
        />
      )}

      {/* Tiêu đề & Nút đặt sân mới */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-ink sm:text-3xl">
            Lịch của tôi
          </h1>
          <p className="mt-1 text-xs text-muted sm:text-sm">
            Quản lý các lượt đặt sân cầu lông và theo dõi trạng thái thi đấu
          </p>
        </div>

        <Link
          href="/venues"
          className="inline-flex self-start sm:self-auto items-center rounded-control bg-racket-500 px-4 py-2 text-xs font-bold text-court-950 shadow-sm transition hover:bg-racket-600 active:scale-95"
        >
          + Đặt sân mới
        </Link>
      </div>

      {/* Tabs chuyển đổi */}
      <div className="mt-6 flex border-b border-border">
        <Link
          href="/bookings?tab=upcoming"
          className={`flex-1 border-b-2 py-3 text-center text-xs sm:text-sm font-semibold transition-[color,border-color] duration-150 ease-out ${currentTab === "upcoming"
              ? "border-court-600 text-court-600"
              : "border-transparent text-muted hover:text-ink"
            }`}
        >
          Sắp tới
        </Link>

        <Link
          href="/bookings?tab=past"
          className={`flex-1 border-b-2 py-3 text-center text-xs sm:text-sm font-semibold transition-[color,border-color] duration-150 ease-out ${currentTab === "past"
              ? "border-court-600 text-court-600"
              : "border-transparent text-muted hover:text-ink"
            }`}
        >
          Đã chơi
        </Link>

        <Link
          href="/bookings?tab=cancelled"
          className={`flex-1 border-b-2 py-3 text-center text-xs sm:text-sm font-semibold transition-[color,border-color] duration-150 ease-out ${currentTab === "cancelled"
              ? "border-court-600 text-court-600"
              : "border-transparent text-muted hover:text-ink"
            }`}
        >
          Đã huỷ / Hết hạn
        </Link>
      </div>

      {/* Danh sách thẻ đặt lịch */}
      <div className="mt-6 space-y-4">
        {isUnauthenticated ? (
          <div className="flex min-h-[260px] flex-col items-center justify-center rounded-card border border-dashed border-border bg-surface p-8 text-center shadow-sm">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-court-50 text-court-600 dark:bg-court-950/60 dark:text-court-300">
              <LogIn size={24} />
            </div>
            <h3 className="mt-3 text-base font-bold text-ink">
              Vui lòng đăng nhập
            </h3>
            <p className="mt-1 max-w-sm text-xs text-muted leading-relaxed">
              Bạn cần đăng nhập tài khoản để tra cứu lịch đã đặt và tiếp tục thanh toán.
            </p>
            <Link
              href="/login?callbackUrl=/bookings"
              className="mt-4 rounded-control bg-court-600 px-5 py-2.5 text-xs font-bold text-white shadow-sm transition-[background-color,transform] duration-150 ease-out hover:bg-court-700 active:scale-95 motion-reduce:active:scale-100"
            >
              Đăng nhập ngay
            </Link>
          </div>
        ) : loading ? (
          <div className="flex min-h-[200px] flex-col items-center justify-center text-xs text-muted">
            <div className="h-7 w-7 animate-spin rounded-full border-2 border-court-600 border-t-transparent" />
            <span className="mt-3">Đang tải danh sách đặt lịch...</span>
          </div>
        ) : bookings.length > 0 ? (
          bookings.map((booking) => (
            <div
              key={booking.id}
              className="rounded-card border border-border bg-surface p-5 shadow-sm transition-[border-color,box-shadow,transform] duration-200 ease-out hover:-translate-y-0.5 hover:border-court-300 hover:shadow-md dark:hover:border-court-700 motion-reduce:hover:translate-y-0"
            >
              {/* Header thẻ: Mã đơn, Trạng thái lịch & Trạng thái tiền */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-bold text-court-600 dark:text-court-400">
                    #{booking.code}
                  </span>
                  {renderBookingStatusBadge(booking.status)}
                  {booking.groupToken && (
                    <span className="inline-flex items-center gap-1 rounded bg-court-50 px-2 py-0.5 text-[10px] font-semibold text-court-700 dark:bg-court-950/60 dark:text-court-300">
                      <Users size={11} />
                      Nhóm
                    </span>
                  )}
                  {booking.transfereeName && (
                    <span className="inline-flex items-center gap-1 rounded bg-purple-50 dark:bg-purple-950/60 px-2 py-0.5 text-[10px] font-semibold text-purple-700 dark:text-purple-300">
                      <UserCheck size={11} />
                      Nhận sân: {booking.transfereeName} ({booking.transfereePhone})
                    </span>
                  )}
                </div>

                <div className="text-xs">{renderPaymentStatus(booking)}</div>
              </div>

              {/* Thông tin cơ sở & thời gian thi đấu */}
              <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h3 className="text-base font-bold text-ink">
                    {booking.venueName}
                  </h3>
                  <div className="mt-1 flex items-start gap-1.5 text-xs text-muted">
                    <MapPin size={13} className="mt-0.5 shrink-0 text-court-500" />
                    <span className="line-clamp-1">{booking.venueAddress}</span>
                  </div>

                  {bookingTimeRanges(booking.items).map((range) => (
                    <div key={`${range.date}-${range.courtId}-${range.startMin}`} className="mt-2.5 flex flex-wrap items-center gap-3 text-xs font-medium text-ink">
                      <div className="flex items-center gap-1">
                        <Calendar size={13} className="text-court-500" />
                        <span>{range.date}</span>
                      </div>
                      <span>•</span>
                      <div className="flex items-center gap-1">
                        <Clock size={13} className="text-court-500" />
                        <span>
                          {formatHour(range.startMin)} – {formatHour(range.endMin)}
                        </span>
                      </div>
                      <span>•</span>
                      <div className="flex items-center gap-1">
                        <Layers size={13} className="text-court-500" />
                        <span>{range.courtName}</span>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="sm:text-right">
                  <div className="text-[11px] text-muted">Tổng tiền</div>
                  <div className="text-lg font-black text-court-600 dark:text-court-400">
                    {formatVND(booking.total)}
                  </div>
                </div>
              </div>

              {(booking.coach || (booking.financialSummary && (booking.financialSummary.approved > 0 || booking.financialSummary.forfeitedCoachFee > 0 || booking.financialSummary.hasLatePayments))) && (
                <div className="mt-3 rounded-lg border border-border/70 bg-bg px-3 py-2 text-[11px] text-muted space-y-1">
                  {booking.coach && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        HLV: <strong className="text-ink">{booking.coach.coachName}</strong> · Phí ban đầu {formatVND(booking.coach.fee)}
                      </span>
                      {booking.coach.status === "CANCELLED" ? (
                        <span className="font-semibold text-amber-700">
                          {booking.coach.cancelledBy === "COACH"
                            ? `HLV đã hủy (bỏ 100% phí HLV · chờ hoàn ${formatVND(booking.coach.refundAmount ?? 0)})`
                            : `Đã hủy HLV (${booking.coach.cancelPolicyRate ?? 0}% · chờ hoàn ${formatVND(booking.coach.refundAmount ?? 0)}${(booking.coach.forfeitedFee ?? 0) > 0 ? ` · phí hủy ${formatVND(booking.coach.forfeitedFee ?? 0)}` : ""})`}
                        </span>
                      ) : (
                        <span className="font-semibold text-court-700">Đang giữ lịch HLV</span>
                      )}
                    </div>
                  )}
                  {booking.financialSummary && (booking.financialSummary.approved > 0 || booking.financialSummary.forfeitedCoachFee > 0) && (
                    <div className="flex flex-wrap gap-3 text-[11px]">
                      <span>Đã thu: <strong className="text-ink">{formatVND(booking.financialSummary.received)}</strong></span>
                      <span>Chờ hoàn: <strong className="text-amber-700">{formatVND(booking.financialSummary.pending)}</strong></span>
                      <span>Đã hoàn: <strong className="text-emerald-700">{formatVND(booking.financialSummary.completed)}</strong></span>
                      {booking.financialSummary.forfeitedCoachFee > 0 && (
                        <span>Phí hủy HLV giữ lại: <strong className="text-rose-700">{formatVND(booking.financialSummary.forfeitedCoachFee)}</strong></span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Hàng hành động phù hợp ngữ cảnh */}
              <div className="mt-5 flex flex-wrap items-center justify-end gap-2 border-t border-border/70 pt-3 text-xs">
                {/* Các nút Đổi lịch, Chuyển nhượng, Báo sự cố, Hủy lịch khi đơn còn hiệu lực */}
                {(booking.status === "PENDING_PAYMENT" || booking.status === "CONFIRMED") &&
                  !booking.cancelRequestedAt && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          setRescheduleModalData({
                            code: booking.code,
                            venueName: booking.venueName,
                            date: booking.items[0]?.date || "",
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-control border border-border px-3 py-1.5 font-medium text-ink transition hover:bg-court-50"
                      >
                        <ArrowRightLeft size={12} className="text-court-600" />
                        Đổi lịch
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setTransferModalData({
                            code: booking.code,
                            venueName: booking.venueName,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-control border border-border px-3 py-1.5 font-medium text-ink transition hover:bg-court-50"
                      >
                        <UserCheck size={12} className="text-court-600" />
                        Chuyển nhượng
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setIncidentModalData({
                            code: booking.code,
                            venueName: booking.venueName,
                          })
                        }
                        className="inline-flex items-center gap-1 rounded-control border border-border px-3 py-1.5 font-medium text-amber-700 transition hover:bg-amber-50"
                      >
                        <CloudRain size={12} className="text-amber-600" />
                        Báo sự cố
                      </button>

                      {booking.status === "CONFIRMED" &&
                        booking.paymentStatus === "PAID" &&
                        booking.coach &&
                        booking.coach.status === "CONFIRMED" && (
                          <button
                            type="button"
                            onClick={() =>
                              setCancelCoachModalData({
                                code: booking.code,
                                coachBookingId: booking.coach?.id,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-control border border-amber-300 px-3 py-1.5 font-medium text-amber-800 transition hover:bg-amber-50"
                          >
                            <UserMinus size={12} className="text-amber-600" />
                            Hủy riêng HLV
                          </button>
                        )}

                      <button
                        type="button"
                        onClick={() =>
                          setCancelModalData({
                            code: booking.code,
                            venueName: booking.venueName,
                          })
                        }
                        className="rounded-control border border-border px-3 py-1.5 font-medium text-rose-600 transition hover:bg-rose-50"
                      >
                        Huỷ lịch
                      </button>
                    </>
                  )}

                {booking.canReview && <Link href={`/venues/${booking.venueSlug}/reviews?booking=${encodeURIComponent(booking.code)}`} className="rounded-control bg-amber-400 px-3.5 py-1.5 font-semibold text-court-950 hover:bg-amber-300">Đánh giá sân</Link>}
                {booking.review && <span className="inline-flex flex-wrap items-center gap-2 text-xs text-muted">Đã đánh giá <StarRating rating={booking.review.rating} /></span>}
                {/* Nút đặt lại khi đơn đã hoàn thành hoặc hết hạn/đã hủy */}
                {(booking.status === "COMPLETED" ||
                  booking.status === "CANCELLED" ||
                  booking.status === "EXPIRED" ||
                  booking.status === "NO_SHOW") && (
                    <Link
                      href={`/venues/${booking.venueSlug}`}
                      className="inline-flex items-center gap-1 rounded-control border border-border px-3.5 py-1.5 font-semibold text-ink transition hover:bg-court-50 active:scale-95"
                    >
                      <RotateCcw size={12} />
                      <span>Đặt lại sân này</span>
                    </Link>
                  )}

                {/* Nút xem đơn hoặc tiếp tục thanh toán (chỉ khi đơn chưa hủy) */}
                {booking.status !== "CANCELLED" && booking.status !== "EXPIRED" && (
                  <Link
                    href={
                      booking.groupToken
                        ? `/groups/${booking.groupToken}`
                        : `/payment/result?booking=${encodeURIComponent(booking.code)}`
                    }
                    className={`inline-flex items-center gap-1.5 rounded-control px-4 py-1.5 font-semibold text-white shadow-sm transition active:scale-95 ${booking.status === "PENDING_PAYMENT"
                        ? "bg-racket-500 text-court-950 hover:bg-racket-600"
                        : "bg-court-600 hover:bg-court-700"
                      }`}
                  >
                    {booking.status === "PENDING_PAYMENT" ? (
                      <>
                        <QrCode size={13} />
                        <span>Thanh toán ngay</span>
                      </>
                    ) : booking.groupToken ? (
                      <>
                        <Users size={13} />
                        <span>Phòng chia tiền</span>
                      </>
                    ) : (
                      <>
                        <QrCode size={13} />
                        <span>Xem vé & đơn</span>
                      </>
                    )}
                  </Link>
                )}
              </div>
            </div>
          ))
        ) : (
          <div className="flex min-h-[260px] flex-col items-center justify-center rounded-card border border-dashed border-border bg-surface p-8 text-center shadow-sm">
            <span className="text-4xl">🏸</span>
            <h3 className="mt-3 text-base font-bold text-ink">
              {currentTab === "upcoming"
                ? "Chưa có lịch sắp tới nào"
                : currentTab === "past"
                  ? "Chưa có lịch thi đấu nào đã hoàn thành"
                  : "Không có đơn nào bị huỷ hoặc hết hạn"}
            </h3>
            <p className="mt-1 max-w-sm text-xs text-muted leading-relaxed">
              {currentTab === "upcoming"
                ? "Tìm sân và đặt lịch hẹn để bắt đầu trận đấu đầu tiên của bạn!"
                : "Các đơn đặt sân sau khi hoàn tất sẽ được lưu trữ tại đây."}
            </p>
            <Link
              href="/venues"
              className="mt-4 rounded-control bg-court-600 px-5 py-2.5 text-xs font-bold text-white shadow-sm transition hover:bg-court-700 active:scale-95"
            >
              Tìm và đặt sân ngay
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}

export default function BookingsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[300px] flex-col items-center justify-center text-xs text-muted">
          <div className="h-7 w-7 animate-spin rounded-full border-2 border-court-600 border-t-transparent" />
          <span className="mt-3">Đang tải lịch của bạn...</span>
        </div>
      }
    >
      <BookingsContent />
    </Suspense>
  );
}
