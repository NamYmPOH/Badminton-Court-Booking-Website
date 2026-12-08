import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { requireAdmin } from "@/lib/admin-session";
import { adminActionSchema, assertSameOrigin } from "@/lib/admin-policy";
import {
  paymentErrorResponse,
  PaymentError,
  readPaymentBody,
} from "@/lib/sepay";
import { performAdminAction } from "@/services/admin.service";
import { isAdminStatusFilter } from "@/lib/admin-filters";
import type {
  BookingStatus,
  CoachStatus,
  PartnerStatus,
  PaymentStatus,
  Role,
  VenueStatus,
} from "@prisma/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const querySchema = z.object({
  tab: z.enum([
    "overview",
    "venues",
    "coaches",
    "partners",
    "bookings",
    "payments",
    "receipts",
    "users",
    "audit",
  ]),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  q: z.string().max(80).default(""),
  pending: z.enum(["true", "false"]).default("false"),
  status: z.string().max(30).default(""),
});
export async function GET(request: Request) {
  try {
    const actor = await requireAdmin();
    const parsed = querySchema.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!parsed.success) throw new PaymentError(400, "Bộ lọc không hợp lệ.");
    const { tab, page, pending, status } = parsed.data;
    const q = parsed.data.q.trim();
    if (status && !isAdminStatusFilter(tab, status))
      throw new PaymentError(400, "Bộ lọc trạng thái không hợp lệ.");
    const search = { contains: q, mode: "insensitive" as const };
    // Bỏ hẳn điều kiện OR khi không gõ gì để Postgres không phải ILIKE '%%' trên mọi cột.
    const matches = <T,>(conditions: T[]) => (q ? { OR: conditions } : {});
    const window = { skip: (page - 1) * 25, take: 26 };
    let rows: unknown[] = [];
    if (tab === "overview") {
      const [
        venues,
        pendingVenues,
        bookings,
        reviewPayments,
        refundPending,
        reconciliationCount,
        users,
        revenue,
        refundedFromPaidReceipts,
      ] = await Promise.all([
        db.venue.count({ where: { status: "ACTIVE" } }),
        db.venue.count({ where: { status: "PENDING" } }),
        db.booking.count({
          where: {
            OR: [
              { status: { in: ["CONFIRMED", "CHECKED_IN"] } },
              { status: "PENDING_PAYMENT", expiresAt: { gt: new Date() } },
            ],
          },
        }),
        db.sepayReceipt.count({ where: { result: { startsWith: "REVIEW_" } } }),
        db.booking.count({ where: { OR: [{ paymentStatus: "REFUND_PENDING" }, { payments: { some: { groupRefund: { is: { status: { in: ["PENDING", "REVIEW_REQUIRED"] } } } } } }] } }),
        db.booking.count({ where: { reconciliationRequired: true } }),
        db.user.count(),
        db.payment.aggregate({
          where: {
            status: "PAID",
            AND: [
              { NOT: { txnRef: { startsWith: "REFUND-" } } },
              { NOT: { txnRef: { startsWith: "LATE-SEPAY-" } } },
            ],
          },
          _sum: { amount: true },
        }),
        db.groupRefund.aggregate({
          where: {
            payment: {
              status: "PAID",
              AND: [
                { NOT: { txnRef: { startsWith: "REFUND-" } } },
                { NOT: { txnRef: { startsWith: "LATE-SEPAY-" } } },
              ],
            },
          },
          _sum: { completedAmount: true },
        }),
      ]);
      return NextResponse.json(
        {
          actor,
          stats: {
            venues,
            pendingVenues,
            bookings,
            reviewPayments,
            refundPending,
            reconciliationCount,
            users,
            revenue: (revenue._sum.amount || 0) - (refundedFromPaidReceipts._sum.completedAmount || 0),
          },
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (tab === "venues")
      rows = await db.venue.findMany({
        ...window,
        where: {
          ...(pending === "true" ? { status: "PENDING" } : {}),
          ...(status ? { status: status as VenueStatus } : {}),
          ...matches([
            { name: search },
            { slug: search },
            { address: search },
            { district: search },
            { phone: search },
            { owner: { OR: [{ name: search }, { phone: search }, { email: search }] } },
          ]),
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          address: true,
          district: true,
          phone: true,
          paymentMode: true,
          owner: { select: { id: true, name: true, phone: true, email: true, status: true } },
          staff: {
            where: { isActive: true },
            orderBy: { createdAt: "asc" },
            select: {
              role: true,
              user: { select: { id: true, name: true, phone: true, email: true, status: true } },
            },
          },
          _count: { select: { courts: true, pricing: true } },
        },
      });
    if (tab === "bookings")
      rows = await db.booking.findMany({
        ...window,
        where: {
          ...(pending === "true"
            ? {
              AND: [
                {
                  OR: [
                    { status: "PENDING_PAYMENT" as const, expiresAt: { gt: new Date() } },
                    { cancelRequestedAt: { not: null }, cancelApprovedAt: null },
                    { paymentStatus: "REFUND_PENDING" as const },
                    { reconciliationRequired: true },
                  ],
                },
              ],
            }
            : {}),
          ...(status ? { status: status as BookingStatus } : {}),
          ...matches([
            { code: search },
            { customerName: search },
            { customerPhone: search },
            { transfereeName: search },
            { transfereePhone: search },
            { venue: { name: search } },
          ]),
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          code: true,
          customerName: true,
          customerPhone: true,
          status: true,
          paymentStatus: true,
          cancelRequestedAt: true,
          cancelApprovedAt: true,
          cancelOrigin: true,
          cancelReason: true,
          cancelExpectedRate: true,
          cancelExpectedAmount: true,
          cancelNonRefundable: true,
          cancelCalculation: true,
          policyVersion: true,
          customerTier: true,
          refundTierCutoffHours: true,
          reconciliationRequired: true,
          reconciliationNote: true,
          refundAmountApproved: true,
          refundCompletedAt: true,
          transfereeName: true,
          transfereePhone: true,
          transferredAt: true,
          paymentMethod: true,
          total: true,
          expiresAt: true,
          createdAt: true,
          venue: { select: { name: true, paymentMode: true } },
          items: {
            select: {
              date: true,
              startMin: true,
              endMin: true,
              court: { select: { name: true } },
            },
          },
        },
      });
    if (tab === "payments")
      rows = await db.payment.findMany({
        ...window,
        where: {
          ...(pending === "true" ? { AND: [{ OR: [{ status: "REFUND_PENDING" as const }, { booking: { cancelRequestedAt: { not: null }, cancelApprovedAt: null } }, { groupRefund: { is: { status: { in: ["PENDING", "REVIEW_REQUIRED"] } } } }] }] } : {}),
          ...(status ? { status: status as PaymentStatus } : {}),
          ...matches([
            { txnRef: search },
            { booking: { code: search } },
            { booking: { customerName: search } },
            { booking: { customerPhone: search } },
          ]),
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          txnRef: true,
          groupRefund: { select: { amount: true, completedAmount: true, status: true } },
          provider: true,
          status: true,
          amount: true,
          paidAt: true,
          booking: {
            select: {
              id: true,
              code: true,
              customerName: true,
              cancelRequestedAt: true,
              cancelApprovedAt: true,
              cancelExpectedRate: true,
              cancelExpectedAmount: true,
              cancelCalculation: true,
              refundAmountApproved: true,
            },
          },
        },
      });
    if (tab === "receipts") {
      const receipts = await db.sepayReceipt.findMany({
        ...window,
        where: {
          ...(pending === "true" ? { result: { startsWith: "REVIEW_" } } : {}),
          ...matches([
            { transactionId: search },
            { bookingCode: search },
            // shortcut: JSON string_contains phân biệt hoa thường; cần cột content riêng nếu muốn ILIKE.
            { payload: { path: ["content"], string_contains: q } },
          ]),
        },
        orderBy: [{ receivedAt: "desc" }, { transactionId: "asc" }],
      });
      const codes = Array.from(
        new Set(receipts.map((r) => r.bookingCode).filter((c): c is string => Boolean(c))),
      );
      const relatedBookings = codes.length
        ? await db.booking.findMany({
            where: { code: { in: codes } },
            select: {
              code: true,
              status: true,
              paymentStatus: true,
              customerName: true,
              venue: { select: { name: true } },
            },
          })
        : [];
      const bookingByCode = new Map(relatedBookings.map((b) => [b.code, b]));

      rows = receipts.map((r) => {
        const payload = r.payload as Record<string, unknown>;
        const bookingMeta = r.bookingCode ? bookingByCode.get(r.bookingCode) : undefined;
        return {
          id: r.transactionId,
          bookingCode: r.bookingCode,
          bookingStatus: bookingMeta?.status ?? null,
          bookingPaymentStatus: bookingMeta?.paymentStatus ?? null,
          bookingCustomerName: bookingMeta?.customerName ?? null,
          venueName: bookingMeta?.venue?.name ?? null,
          result: r.result,
          receivedAt: r.receivedAt,
          amount: payload.transferAmount,
          content: payload.content,
          gateway: payload.gateway,
          accountLast4: String(payload.accountNumber || "").slice(-4),
          canRecordLateRefund: ["REVIEW_EXPIRED", "REVIEW_GROUP_CLOSED", "REVIEW_BOOKING_NOT_PENDING"].includes(r.result),
          canMatchReceipt: r.result.startsWith("REVIEW_") && !["REVIEW_EXPIRED", "REVIEW_GROUP_CLOSED"].includes(r.result),
        };
      });
    }
    if (tab === "users")
      rows = await db.user.findMany({
        ...window,
        where: {
          ...(status ? { role: status as Role } : {}),
          ...matches([{ name: search }, { email: search }, { phone: search }]),
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          status: true,
          createdAt: true,
        },
      });
    if (tab === "coaches") {
      const coaches = await db.coachProfile.findMany({
        ...window,
        where: {
          ...(pending === "true" ? { status: "PENDING" } : {}),
          ...(status ? { status: status as CoachStatus } : {}),
          ...(q ? { user: { OR: [{ name: search }, { phone: search }, { email: search }] } } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        include: {
          user: { select: { name: true, phone: true, email: true } },
          _count: { select: { certificates: true, venues: true, bookings: true } },
        },
      });
      rows = coaches.map((c) => ({
        id: c.id,
        name: c.user.name,
        phone: c.user.phone || undefined,
        email: c.user.email || undefined,
        status: c.status,
        amount: c.hourlyRate,
        details: {
          experienceYears: c.experienceYears,
          specialties: c.specialties,
          bio: c.bio,
          certificatesCount: c._count.certificates,
          venuesCount: c._count.venues,
          bookingsCount: c._count.bookings,
          reviewReason: c.reviewReason,
        },
        createdAt: c.createdAt.toISOString(),
      }));
    }
    if (tab === "partners") {
      const partners = await db.partner.findMany({
        ...window,
        where: {
          ...(pending === "true" ? { status: "PENDING" } : {}),
          ...(status ? { status: status as PartnerStatus } : {}),
          ...matches([
            { name: search },
            { slug: search },
            { contactPhone: search },
            { contactEmail: search },
          ]),
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        include: {
          _count: { select: { offers: true, members: true } },
        },
      });
      rows = partners.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        status: p.status,
        phone: p.contactPhone || undefined,
        email: p.contactEmail || undefined,
        details: {
          description: p.description,
          logoUrl: p.logoUrl,
          offersCount: p._count.offers,
          membersCount: p._count.members,
        },
        createdAt: p.createdAt.toISOString(),
      }));
    }
    if (tab === "audit")
      rows = await db.adminAudit.findMany({
        ...window,
        where: {
          ...matches([{ actorName: search }, { entityId: search }, { action: search }]),
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      });
    return NextResponse.json(
      { actor, rows: rows.slice(0, 25), hasMore: rows.length > 25, page },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return paymentErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const actor = await requireAdmin();
    const raw = await readPaymentBody(request, 8192);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new PaymentError(400, "JSON không hợp lệ.");
    }
    const parsed = adminActionSchema.safeParse(body);
    if (!parsed.success)
      throw new PaymentError(
        400,
        parsed.error.issues[0]?.message || "Thao tác không hợp lệ.",
      );
    return NextResponse.json(
      await performAdminAction(db, actor.id, parsed.data),
    );
  } catch (error) {
    return paymentErrorResponse(error);
  }
}
