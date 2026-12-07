const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const assert = require("node:assert/strict");
const { test } = require("node:test");

function compileTs(file) {
  return ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
}

function loadGroupRuntime() {
  const env = {
    NODE_ENV: "test",
    AUTH_SECRET: "group-hold-and-notifications-secret-32chars",
    RESEND_API_KEY: "re_test_key",
    SYSTEM_SENDER_EMAIL: "noreply@smashbook.test",
    NEXTAUTH_URL: "https://smashbook.test",
    CRON_SECRET: "cron-test-secret",
  };

  const sentCalls = [];
  const cache = new Map();

  const resendMod = { exports: {} };
  new Function("require", "module", "exports", "process", "console", compileTs("src/lib/resend-email.ts"))(
    require,
    resendMod,
    resendMod.exports,
    { env },
    { warn() {}, error() {} }
  );
  const patchedResend = {
    ...resendMod.exports,
    sendEmailViaResend: (input) =>
      resendMod.exports.sendEmailViaResend({
        ...input,
        env,
        fetchImpl: async (url, init) => {
          sentCalls.push({ url, body: JSON.parse(init.body) });
          return new Response(JSON.stringify({ id: `re_${sentCalls.length}` }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      }),
    getEmailAppOrigin: (opts) => resendMod.exports.getEmailAppOrigin({ ...opts, env }),
  };

  const loadTs = (file) => {
    const abs = path.resolve(file);
    if (cache.has(abs)) return cache.get(abs).exports;
    if (abs.endsWith(`${path.sep}lib${path.sep}db.ts`)) return { db: {} };
    if (abs.endsWith(`${path.sep}lib${path.sep}resend-email.ts`)) return patchedResend;
    const mod = { exports: {} };
    cache.set(abs, mod);
    const code = compileTs(abs);
    new Function("require", "module", "exports", "process", "console", code)(
      (reqName) => {
        if (reqName === "@prisma/client") {
          return {
            Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } },
            EmailOutboxStatus: { PENDING: "PENDING", PROCESSING: "PROCESSING", SENT: "SENT", FAILED: "FAILED", SKIPPED: "SKIPPED" },
          };
        }
        if (reqName.startsWith("@/")) {
          const target = path.resolve("src", reqName.slice(2)) + ".ts";
          if (fs.existsSync(target)) return loadTs(target);
        }
        if (reqName.startsWith(".")) {
          const target = path.resolve(path.dirname(abs), reqName) + ".ts";
          if (fs.existsSync(target)) return loadTs(target);
        }
        return require(reqName);
      },
      mod,
      mod.exports,
      { env },
      { warn() {}, error() {} }
    );
    return mod.exports;
  };

  return {
    sentCalls,
    constants: loadTs("src/lib/config/constants.ts"),
    groupPaymentLib: loadTs("src/lib/group-payment.ts"),
    groupSvc: loadTs("src/services/group-payment.service.ts"),
    sepaySvc: loadTs("src/services/sepay.service.ts"),
    reservationSvc: loadTs("src/services/reservation.service.ts"),
  };
}

function createGroupMockDb(overrides = {}) {
  const futureDate = new Date("2026-12-10T00:00:00.000Z");
  const state = {
    users: [
      { id: "leader-1", name: "Trưởng Nhóm", email: "leader@smashbook.test", emailVerified: new Date("2026-01-01T00:00:00Z"), status: "ACTIVE", role: "CUSTOMER" },
      { id: "member-2", name: "Thành Viên Hai", email: "member2@smashbook.test", emailVerified: new Date("2026-01-01T00:00:00Z"), status: "ACTIVE", role: "CUSTOMER" },
    ],
    venue: {
      id: "venue-1",
      name: "Sân Cầu Lông Demo",
      slug: "san-cau-long-demo",
      address: "18 Phạm Hùng",
      ward: "Mỹ Đình 2",
      district: "Nam Từ Liêm",
      province: "Hà Nội",
      ownerId: "owner-1",
      status: "ACTIVE",
      paymentMode: "ONLINE_FULL",
      cancelBeforeHours: 4,
    },
    courts: [{ id: "court-1", name: "Sân 1" }],
    booking: {
      id: "bk-g1",
      code: "DATSAN777888",
      userId: "leader-1",
      venueId: "venue-1",
      customerName: "Trưởng Nhóm",
      customerPhone: "0912345678",
      note: null,
      status: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      paymentMethod: "BANK_TRANSFER",
      subtotal: 200000,
      discount: 0,
      total: 200000,
      expiresAt: new Date(Date.now() + 300_000),
      voucherId: null,
      policyVersion: "2026-v2",
      customerTier: "MEMBER",
      refundTierCutoffHours: 4,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    items: [
      { id: "it-1", bookingId: "bk-g1", courtId: "court-1", date: futureDate, startMin: 1080, endMin: 1140, price: 200000, status: "HELD" },
    ],
    priceLines: [{ id: "pl-1", bookingId: "bk-g1", type: "COURT", amount: 200000, label: "Tiền sân" }],
    coaches: [{ id: "cb-1", bookingItemId: "it-1", status: "HELD", expiresAt: new Date(Date.now() + 300_000) }],
    offers: [{ id: "ou-1", bookingId: "bk-g1", state: "RESERVED", expiresAt: new Date(Date.now() + 300_000) }],
    payments: [],
    receipts: [],
    group: null,
    shares: [],
    intents: [],
    refunds: [],
    notifications: [],
    emailOutboxes: [],
    audits: [],
    ...overrides,
  };

  const compareVal = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() - new Date(b).getTime() : a - b);
  const matches = (row, where = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (k === "OR" && Array.isArray(v)) return v.some((sub) => matches(row, sub));
      if (k === "bookingItem" && v && typeof v === "object") {
        const it = state.items.find((x) => x.id === row.bookingItemId);
        return it ? matches(it, v) : false;
      }
      if (k === "group" && v && typeof v === "object") {
        if (!state.group) return false;
        if (v.shares?.some?.userId) return state.shares.some((s) => s.userId === v.shares.some.userId);
        return true;
      }
      if (k === "eventType_bookingId" && v) return row.eventType === v.eventType && row.bookingId === v.bookingId;
      if (v instanceof Date) return row[k] != null && new Date(row[k]).getTime() === v.getTime();
      if (v && typeof v === "object") {
        if ("in" in v) return v.in.includes(row[k]);
        if ("not" in v) return row[k] !== v.not;
        if ("gt" in v) return row[k] != null && compareVal(row[k], v.gt) > 0;
        if ("lte" in v) return row[k] != null && compareVal(row[k], v.lte) <= 0;
        return true;
      }
      return row[k] === v;
    });

  const applyUpdate = (row, data) => {
    for (const [k, v] of Object.entries(data)) {
      row[k] = v && typeof v === "object" && "increment" in v ? row[k] + v.increment : v;
    }
  };

  const client = (s) => {
    const hydrateBooking = () =>
      structuredClone({
        ...s.booking,
        user: s.users.find((u) => u.id === s.booking.userId) || null,
        venue: s.venue,
        group: s.group,
        items: s.items.map((it) => ({ ...it, court: s.courts.find((c) => c.id === it.courtId) })),
        priceLines: s.priceLines,
        payments: s.payments,
        rescheduleHistory: [],
        transferHistory: [],
        incidentRequests: [],
      });
    const hydrateGroup = () =>
      s.group
        ? structuredClone({
            ...s.group,
            booking: hydrateBooking(),
            shares: [...s.shares]
              .sort((a, b) => a.position - b.position)
              .map((sh) => ({ ...sh, user: sh.userId ? { name: s.users.find((u) => u.id === sh.userId)?.name || sh.label } : null })),
            intents: s.intents,
          })
        : null;

    const model = (rows, defaults = {}) => ({
      findMany: async ({ where } = {}) => structuredClone(rows.filter((r) => matches(r, where))),
      findUnique: async ({ where }) => structuredClone(rows.find((r) => matches(r, where)) || null),
      findFirst: async ({ where }) => structuredClone(rows.find((r) => matches(r, where)) || null),
      create: async ({ data }) => {
        const row = { id: `${rows.length + 1}-${Math.random().toString(36).slice(2, 6)}`, createdAt: new Date(), ...defaults, ...data };
        rows.push(row);
        return structuredClone(row);
      },
      createMany: async ({ data }) => {
        for (const item of data) {
          rows.push({ id: `${rows.length + 1}`, createdAt: new Date(), ...defaults, ...item });
        }
        return { count: data.length };
      },
      update: async ({ where, data }) => {
        const row = rows.find((r) => matches(r, where));
        if (!row) throw new Error("Row missing");
        applyUpdate(row, data);
        return structuredClone(row);
      },
      updateMany: async ({ where, data }) => {
        const found = rows.filter((r) => matches(r, where));
        found.forEach((r) => applyUpdate(r, data));
        return { count: found.length };
      },
    });

    return {
      user: model(s.users),
      venue: model([s.venue]),
      venueStaff: model([]),
      booking: {
        ...model([s.booking]),
        findMany: async ({ where } = {}) => (matches(s.booking, where) ? [hydrateBooking()] : []),
        findUnique: async ({ where }) => (!where || matches(s.booking, where) ? hydrateBooking() : null),
        findFirst: async ({ where }) => (!where || matches(s.booking, where) ? hydrateBooking() : null),
        findUniqueOrThrow: async () => hydrateBooking(),
      },
      bookingItem: model(s.items),
      coachBooking: model(s.coaches),
      offerUsage: model(s.offers),
      bookingGroup: {
        ...model(s.group ? [s.group] : []),
        create: async ({ data }) => {
          const { shares, ...rest } = data;
          s.group = { id: "grp-1", closedAt: null, ...rest };
          if (shares?.create) {
            shares.create.forEach((sh, i) => {
              s.shares.push({
                id: `sh-${i + 1}`,
                groupId: "grp-1",
                cashRequested: false,
                cashApprovedAt: null,
                paymentId: null,
                currentIntentId: null,
                checkedInAt: null,
                ...sh,
              });
            });
          }
          return hydrateGroup();
        },
        findUnique: async () => hydrateGroup(),
        findUniqueOrThrow: async () => hydrateGroup(),
      },
      groupShare: model(s.shares),
      groupPaymentIntent: {
        ...model(s.intents, { status: "OPEN" }),
        findUnique: async ({ where }) => {
          const it = s.intents.find((x) => matches(x, where));
          return it ? structuredClone({ ...it, group: hydrateGroup() }) : null;
        },
      },
      payment: model(s.payments),
      groupRefund: model(s.refunds),
      sepayReceipt: model(s.receipts),
      notification: model(s.notifications),
      emailOutbox: model(s.emailOutboxes, { attempts: 0, maxAttempts: 5, outcomeUncertain: false }),
      adminAudit: model(s.audits),
    };
  };

  return {
    get state() {
      return state;
    },
    get booking() {
      return client(state).booking;
    },
    get emailOutbox() {
      return client(state).emailOutbox;
    },
    async $transaction(work) {
      const copy = structuredClone(state);
      const res = await work(client(copy));
      Object.assign(state, copy);
      return res;
    },
  };
}

const sepayConfig = {
  SEPAY_AUTH_MODE: "hmac",
  SEPAY_WEBHOOK_SECRET: "secret-1234567890123456",
  BANK_BIN: "970415",
  BANK_ACCOUNT_NO: "101880294703",
  BANK_ACCOUNT_NAME: "DANG PHUONG NAM",
  SEPAY_BANK_GATEWAY: "VietinBank",
  SEPAY_SUB_ACCOUNT: "",
};

test("createGroup extends hold TTL to 30m capped by start time; member payments mark paid and complete booking + notifications", async () => {
  const rt = loadGroupRuntime();
  assert.equal(rt.constants.GROUP_HOLD_TTL_SECONDS, 1800);

  // 1. Cap at firstSlotAt when court starts in 12 minutes
  const soonStartMs = Date.now() + 12 * 60_000;
  const vnSoon = new Date(soonStartMs + 7 * 3600_000);
  const soonDate = new Date(`${vnSoon.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const soonMin = vnSoon.getUTCHours() * 60 + vnSoon.getUTCMinutes();
  const dbSoon = createGroupMockDb({
    items: [{ id: "it-soon", bookingId: "bk-g1", courtId: "court-1", date: soonDate, startMin: soonMin, endMin: soonMin + 60, price: 200000, status: "HELD" }],
  });
  await rt.groupSvc.createGroup(dbSoon, "leader-1", { bookingCode: "DATSAN777888", count: 2 }, sepayConfig);
  const expectedCap = rt.groupPaymentLib.slotTime(dbSoon.state.items[0]);
  assert.equal(dbSoon.state.booking.expiresAt.getTime(), expectedCap);

  // 2. Normal group booking extends hold to ~30 minutes
  const db = createGroupMockDb();
  const created = await rt.groupSvc.createGroup(db, "leader-1", { bookingCode: "DATSAN777888", count: 2 }, sepayConfig);
  const ttlRemainingMs = db.state.booking.expiresAt.getTime() - Date.now();
  assert.ok(ttlRemainingMs > 29 * 60_000 && ttlRemainingMs <= 30 * 60_000 + 2000);
  assert.equal(db.state.coaches[0].expiresAt.getTime(), db.state.booking.expiresAt.getTime());
  assert.equal(db.state.offers[0].expiresAt.getTime(), db.state.booking.expiresAt.getTime());

  // 3. Member 2 joins and pays share #2
  await rt.groupSvc.groupAction(db, "member-2", created.inviteToken, { action: "JOIN", position: 2 }, sepayConfig);
  const leaderViewBefore = await rt.groupSvc.getGroupView(db, "leader-1", created.inviteToken);
  const memberViewBefore = await rt.groupSvc.getGroupView(db, "member-2", created.inviteToken);
  const leaderCode = leaderViewBefore.intents[0].code;
  const member2Code = memberViewBefore.intents[0].code;
  assert.notEqual(leaderCode, member2Code);

  const partialOutcome = await rt.sepaySvc.receiveSepayPayment(
    db,
    { id: 9001, gateway: "VietinBank", accountNumber: sepayConfig.BANK_ACCOUNT_NO, content: `SEVQR ${member2Code}`, transferType: "in", transferAmount: 100000 },
    sepayConfig
  );
  assert.equal(partialOutcome.result, "GROUP_PAID");
  assert.equal(db.state.booking.paymentStatus, "PARTIALLY_PAID");
  assert.equal(db.state.booking.status, "PENDING_PAYMENT");
  assert.equal(db.state.notifications.length, 0);

  // Verify getGroupView marks Member 2 "paid: true" and Leader "paid: false"
  const memberViewAfterPartial = await rt.groupSvc.getGroupView(db, "member-2", created.inviteToken);
  assert.equal(memberViewAfterPartial.received, 100000);
  assert.equal(memberViewAfterPartial.remaining, 100000);
  assert.equal(memberViewAfterPartial.shares[0].paid, false);
  assert.equal(memberViewAfterPartial.shares[1].paid, true);

  // 4. Leader pays share #1 -> full completion: CONFIRMED + PAID + notifications + email + listUserBookings
  const finalOutcome = await rt.sepaySvc.receiveSepayPayment(
    db,
    { id: 9002, gateway: "VietinBank", accountNumber: sepayConfig.BANK_ACCOUNT_NO, content: `SEVQR ${leaderCode}`, transferType: "in", transferAmount: 100000 },
    sepayConfig
  );
  assert.equal(finalOutcome.result, "GROUP_PAID");
  assert.equal(db.state.booking.status, "CONFIRMED");
  assert.equal(db.state.booking.paymentStatus, "PAID");
  assert.equal(db.state.booking.expiresAt, null);
  assert.equal(db.state.items[0].status, "CONFIRMED");
  assert.equal(db.state.intents.every((i) => i.status === "PAID" || i.status === "CLOSED"), true);

  const memberViewAfterPaid = await rt.groupSvc.getGroupView(db, "member-2", created.inviteToken);
  assert.equal(memberViewAfterPaid.paymentStatus, "PAID");
  assert.equal(memberViewAfterPaid.status, "CONFIRMED");
  assert.equal(memberViewAfterPaid.shares.every((s) => s.paid), true);
  assert.ok(memberViewAfterPaid.ticket && memberViewAfterPaid.ticketQr);

  // In-app notifications for BOTH leader and member 2, without duplicates on repeated sync
  assert.equal(db.state.notifications.length, 2);
  assert.deepEqual(
    db.state.notifications.map((n) => n.userId).sort(),
    ["leader-1", "member-2"]
  );
  assert.ok(db.state.notifications.every((n) => n.type === "BOOKING_CONFIRMED" && n.data.url === "/bookings"));

  await db.$transaction((tx) => rt.groupSvc.sync(tx, "grp-1"));
  assert.equal(db.state.notifications.length, 2);
  assert.equal(rt.sentCalls.length, 1);

  // Joined member also sees the completed booking in /bookings (without leader's contact info)
  const memberBookings = await rt.reservationSvc.listUserBookings(db, "member-2");
  assert.equal(memberBookings.length, 1);
  assert.equal(memberBookings[0].code, "DATSAN777888");
  assert.equal(memberBookings[0].status, "CONFIRMED");
  assert.equal(memberBookings[0].paymentStatus, "PAID");
  assert.equal(memberBookings[0].contactName, "");
});
