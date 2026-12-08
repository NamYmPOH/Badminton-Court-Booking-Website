"use client";

import Link from "next/link";
import { Building2, Settings } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { useMyVenues } from "@/hooks/useMyVenues";

export default function MyVenuesPage() {
  const { user, isLoading } = useAuth();
  const venues = useMyVenues();

  if (isLoading || (user && venues === null)) {
    return <p className="mx-auto max-w-3xl px-4 py-10 text-sm text-muted">Đang tải danh sách cơ sở...</p>;
  }

  if (!user) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-10 text-sm text-muted">
        Vui lòng{" "}
        <Link href="/login" className="font-semibold text-court-600 hover:underline">
          đăng nhập
        </Link>{" "}
        để xem các cơ sở của bạn.
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-8">
      <h1 className="text-2xl font-bold text-ink">Quản lý sân của tôi</h1>
      <p className="mt-1 text-sm text-muted">Các cơ sở bạn làm chủ hoặc đang là nhân viên.</p>

      {venues && venues.length === 0 ? (
        <p className="mt-6 rounded-card border border-border bg-surface p-6 text-sm text-muted">
          Bạn chưa là chủ hoặc nhân viên của cơ sở nào.{" "}
          <Link href="/venues/register" className="font-semibold text-court-600 hover:underline">
            Đăng ký cơ sở sân
          </Link>
        </p>
      ) : (
        <ul className="mt-6 space-y-3">
          {venues?.map((venue) => (
            <li key={venue.id} className="rounded-card border border-border bg-surface p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 font-semibold text-ink">
                    <Building2 size={16} className="shrink-0 text-court-600" />
                    <span className="truncate">{venue.name}</span>
                  </p>
                  {venue.address && <p className="mt-0.5 text-xs text-muted">{venue.address}</p>}
                  <p className="mt-1 text-xs">
                    <span className="rounded bg-court-100 px-1.5 py-0.5 font-semibold text-court-700 dark:bg-court-950 dark:text-court-300">
                      {venue.isOwner ? "Chủ sân" : "Nhân viên"}
                    </span>
                    {venue.status !== "ACTIVE" && <span className="ml-2 text-amber-600">Trạng thái: {venue.status}</span>}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Link
                    href={`/venue-operations?venueId=${encodeURIComponent(venue.id)}`}
                    className="rounded-control bg-court-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-court-700"
                  >
                    Vận hành & Bàn giao
                  </Link>
                  {venue.isOwner && (
                    <Link
                      href={`/venue-operations?venueId=${encodeURIComponent(venue.id)}&panel=courts`}
                      className="inline-flex items-center gap-1 rounded-control border border-border px-3 py-1.5 text-xs font-semibold text-ink hover:bg-court-50 dark:hover:bg-court-950/40"
                    >
                      <Settings size={13} /> Sân & Bảng giá
                    </Link>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
