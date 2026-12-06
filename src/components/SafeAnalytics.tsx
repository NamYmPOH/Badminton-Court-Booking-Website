"use client";

import { Analytics, type BeforeSendEvent } from "@vercel/analytics/next";

/**
 * Bọc Vercel Analytics để lọc bỏ query `token` nhạy cảm
 * và không ghi nhận lượt truy cập trang đặt lại mật khẩu.
 */
export function SafeAnalytics() {
  return (
    <Analytics
      beforeSend={(event: BeforeSendEvent) => {
        if (!event.url) return event;
        try {
          const parsed = new URL(event.url, "https://smashbook.local");
          if (parsed.pathname.startsWith("/reset-password")) {
            return null;
          }
          if (parsed.searchParams.has("token")) {
            parsed.searchParams.delete("token");
            return {
              ...event,
              url: parsed.toString(),
            };
          }
          return event;
        } catch {
          return null;
        }
      }}
    />
  );
}
