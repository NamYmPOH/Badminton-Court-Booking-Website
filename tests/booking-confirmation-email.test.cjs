const fs = require("node:fs");
const ts = require("typescript");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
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

function loadWithEmailStub(options = {}) {
  const env = {
    NODE_ENV: "test",
    RESEND_API_KEY: "re_test_key",
    SYSTEM_SENDER_EMAIL: "noreply@smashbook.test",
    NEXTAUTH_URL: "https://smashbook.test",
    CRON_SECRET: "cron-test-secret-for-outbox",
    ...options.env,
  };

  const sentCalls = [];
  let fetchResponder =
    options.fetchResponder ??
    (async (url, init) => {
      sentCalls.push({
        url,
        headers: init.headers,
        body: JSON.parse(init.body),
      });
      return new Response(JSON.stringify({ id: `re_booking_${sentCalls.length}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

  const resendMod = { exports: {} };
  new Function("require", "module", "exports", "process", "console", compileTs("src/lib/resend-email.ts"))(
    require,
    resendMod,
    resendMod.exports,
    { env },
    { warn() {}, error() {} }
  );

  const bookingEmailMod = { exports: {} };
  const bookingMod = { exports: {} };
  new Function("require", "module", "exports", compileTs("src/lib/booking.ts"))(
    require,
    bookingMod,
    bookingMod.exports
  );
  const authValMod = { exports: {} };
  new Function("require", "module", "exports", compileTs("src/lib/auth-validation.ts"))(
    require,
    authValMod,
    authValMod.exports
  );

  const patchedResend = {
    ...resendMod.exports,
    sendEmailViaResend: (input) =>
      resendMod.exports.sendEmailViaResend({
        ...input,
        env,
        fetchImpl: fetchResponder,
      }),
    getEmailAppOrigin: (opts) =>
      resendMod.exports.getEmailAppOrigin({ ...opts, env }),
  };

  new Function("require", "module", "exports", "process", "console", compileTs("src/services/booking-email.service.ts"))(
    (name) => {
      if (name === "../lib/auth-validation") return authValMod.exports;
      if (name === "../lib/booking") return bookingMod.exports;
      if (name === "../lib/resend-email") return patchedResend;
      return require(name);
    },
    bookingEmailMod,
    bookingEmailMod.exports,
    { env },
    { warn() {}, error() {} }
  );

  const loadService = (file, extraImports = {}) => {
    const mod = { exports: {} };
    const code = compileTs(file);
    new Function("require", "module", "exports", "process", "console", code)(
      (name) => {
        if (name in extraImports) return extraImports[name];
        if (name === "./booking-email.service") return bookingEmailMod.exports;
        if (name.startsWith(".")) {
          // Resolve relative to file
          const path = require("node:path");
          const resolved = path.resolve(path.dirname(file), name) + ".ts";
          if (resolved.endsWith(`${path.sep}lib${path.sep}db.ts`) || resolved.endsWith("/lib/db.ts")) {
            return { db: {} };
          }
          if (resolved.endsWith("booking-email.service.ts")) return bookingEmailMod.exports;
          if (fs.existsSync(resolved)) {
            return loadService(resolved, extraImports);
          }
        }
        return require(name);
      },
      mod,
      mod.exports,
      { env },
      { warn() {}, error() {} }
    );
    return mod.exports;
  };

  return {
    env,
    sentCalls,
    setFetchResponder(fn) {
      fetchResponder = fn;
    },
    bookingEmail: bookingEmailMod.exports,
    loadService,
  };
}

function createOutboxDb(overrides = {}) {
  const futureDate = new Date("2026-12-10T00:00:00.000Z");
  const state = {
    users: [
      {
        id: "owner-user",
        name: "Nguyễn <Admin> & Bạn",
        email: "  Player.Owner@Example.TEST ",
        emailVerified: new Date("2026-01-01T00:00:00Z"),
        role: "CUSTOMER",
        status: "ACTIVE",
      },
      {
        id: "staff-1",
        name: "Nhân Viên",
        email: "staff@example.test",
        emailVerified: new Date("2026-01-01T00:00:00Z"),
        role: "STAFF",
        status: "ACTIVE",
      },
      {
        id: "admin-1",
        name: "Quản Trị",
        email: "admin@example.test",
        emailVerified: new Date("2026-01-01T00:00:00Z"),
        role: "ADMIN",
        status: "ACTIVE",
      },
      {
        id: "coach-user",
        name: "HLV",
        email: "coach@example.test",
        emailVerified: new Date("2026-01-01T00:00:00Z"),
        role: "CUSTOMER",
        status: "ACTIVE",
      },
    ],
    venue: {
      id: "venue-1",
      name: "Sân <Smash> Cầu Giấy",
      address: "18 Phạm Hùng",
      ward: "Mỹ Đình 2",
      district: "Cầu Giấy",
      province: "Hà Nội",
      ownerId: "venue-owner",
      status: "ACTIVE",
      paymentMode: "ONLINE_FULL",
      cancelBeforeHours: 6,
      forceMajeurePolicy: null,
    },
    courts: [{ id: "court-1", name: "Sân <b>1</b>" }],
    booking: {
      id: "bk-100",
      code: "DATSAN1000000001",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Nguyễn <Admin>",
      customerPhone: "0912345678",
      status: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      paymentMethod: "BANK_TRANSFER",
      subtotal: 150000,
      discount: 0,
      total: 150000,
      expiresAt: new Date(Date.now() + 600000),
      voucherId: null,
      cancelApprovedAt: null,
      policyVersion: "2026-v2",
      customerTier: "MEMBER",
      refundTierCutoffHours: 4,
      hasCashPayment: false,
      manualHandoverRequired: false,
    },
    items: [
      {
        id: "item-1",
        bookingId: "bk-100",
        courtId: "court-1",
        date: futureDate,
        startMin: 1080, // 18:00
        endMin: 1110,   // 18:30
        price: 75000,
        status: "HELD",
      },
      {
        id: "item-2",
        bookingId: "bk-100",
        courtId: "court-1",
        date: futureDate,
        startMin: 1110, // 18:30
        endMin: 1140,   // 19:00
        price: 75000,
        status: "HELD",
      },
    ],
    priceLines: [{ id: "pl-1", bookingId: "bk-100", type: "COURT", amount: 150000, beneficiaryId: "venue-owner" }],
    coaches: [],
    payments: [],
    receipts: [],
    group: null,
    shares: [],
    intents: [],
    refunds: [],
    disbursements: [],
    offers: [],
    voucherUsages: [],
    audits: [],
    notifications: [],
    emailOutboxes: [],
    staffShifts: [{ id: "sh-1", userId: "staff-1", venueId: "venue-1", endedAt: null }],
    venueStaff: [{ userId: "staff-1", venueId: "venue-1", isActive: true }],
    ...overrides,
  };

  const compareVal = (a, b) =>
    a instanceof Date || b instanceof Date
      ? new Date(a).getTime() - new Date(b).getTime()
      : a - b;

  const matches = (row, where = {}) =>
    Object.entries(where).every(([key, value]) => {
      if (key === "OR" && Array.isArray(value)) return value.some((sub) => matches(row, sub));
      if (key === "bookingItem" && value && typeof value === "object") {
        const item = state.items.find((i) => i.id === row.bookingItemId);
        return item ? matches(item, value) : false;
      }
      if (key === "eventType_bookingId" && value) {
        return row.eventType === value.eventType && row.bookingId === value.bookingId;
      }
      if (key === "group") {
        if (value === null) return !state.group;
        return true;
      }
      if (value instanceof Date) {
        return row[key] != null && new Date(row[key]).getTime() === value.getTime();
      }
      if (value && typeof value === "object") {
        if ("in" in value) return value.in.includes(row[key]);
        if ("not" in value) return row[key] !== value.not;
        if ("lte" in value) return row[key] != null && compareVal(row[key], value.lte) <= 0;
        if ("lt" in value) return row[key] != null && compareVal(row[key], value.lt) < 0;
        if ("gte" in value) return row[key] != null && compareVal(row[key], value.gte) >= 0;
        if ("gt" in value) return row[key] != null && compareVal(row[key], value.gt) > 0;
        return true;
      }
      return row[key] === value;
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
        items: s.items.map((item) => ({
          ...item,
          court: s.courts.find((c) => c.id === item.courtId) || { id: item.courtId, name: "Sân" },
        })),
        priceLines: s.priceLines,
        payments: s.payments,
      });

    const hydrateGroup = () =>
      s.group
        ? structuredClone({
            ...s.group,
            booking: hydrateBooking(),
            shares: s.shares,
            intents: s.intents,
          })
        : null;

    const model = (rows, defaults = {}) => ({
      findMany: async ({ where } = {}) =>
        structuredClone(rows.filter((r) => matches(r, where))),
      findUnique: async ({ where }) =>
        structuredClone(rows.find((r) => matches(r, where)) || null),
      findFirst: async ({ where }) =>
        structuredClone(rows.find((r) => matches(r, where)) || null),
      create: async ({ data }) => {
        const row = { id: `id-${rows.length + 1}`, createdAt: new Date(), ...defaults, ...data };
        rows.push(row);
        return structuredClone(row);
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
      deleteMany: async ({ where }) => {
        let count = 0;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i], where)) {
            rows.splice(i, 1);
            count++;
          }
        }
        return { count };
      },
    });

    return {
      user: model(s.users),
      venue: {
        findUnique: async () => structuredClone(s.venue),
        findFirst: async () => structuredClone(s.venue),
      },
      venueStaff: model(s.venueStaff),
      staffShift: model(s.staffShifts),
      coachProfile: {
        findUnique: async ({ where }) =>
          where.userId === "coach-user" ? { id: "coach-1", userId: "coach-user" } : null,
      },
      booking: {
        ...model([s.booking]),
        findUnique: async ({ where }) =>
          !where || matches(s.booking, where) ? hydrateBooking() : null,
        findFirst: async ({ where }) =>
          !where || matches(s.booking, where) ? hydrateBooking() : null,
        findUniqueOrThrow: async ({ where }) => {
          if (where && !matches(s.booking, where)) throw new Error("Booking missing");
          return hydrateBooking();
        },
      },
      bookingItem: model(s.items),
      coachBooking: {
        ...model(s.coaches),
        findUnique: async ({ where }) => {
          const row = s.coaches.find((c) => matches(c, where));
          return row
            ? structuredClone({ ...row, bookingItem: { ...s.items[0], booking: hydrateBooking() } })
            : null;
        },
      },
      bookingGroup: {
        ...model(s.group ? [s.group] : []),
        findUnique: async ({ where }) =>
          s.group && (!where || matches(s.group, where)) ? hydrateGroup() : null,
        findUniqueOrThrow: async ({ where }) => {
          if (!s.group || (where && !matches(s.group, where))) throw new Error("Group missing");
          return hydrateGroup();
        },
      },
      groupShare: model(s.shares),
      groupPaymentIntent: {
        ...model(s.intents),
        findUnique: async ({ where }) => {
          const intent = s.intents.find((i) => matches(i, where));
          return intent ? structuredClone({ ...intent, group: hydrateGroup() }) : null;
        },
      },
      bookingPriceLine: model(s.priceLines),
      payment: model(s.payments),
      groupRefund: model(s.refunds),
      refundDisbursement: model(s.disbursements),
      sepayReceipt: model(s.receipts),
      offerUsage: model(s.offers),
      voucherUsage: model(s.voucherUsages),
      adminAudit: model(s.audits),
      notification: model(s.notifications),
      emailOutbox: {
        ...model(s.emailOutboxes, {
          outcomeUncertain: false,
          attempts: 0,
          maxAttempts: 5,
          nextAttemptAt: null,
          lockedAt: null,
          lockedUntil: null,
          lockToken: null,
          providerEmailId: null,
          lastError: null,
          sentAt: null,
          idempotencyStartedAt: null,
        }),
        create: async ({ data }) => {
          const dup = s.emailOutboxes.find(
            (e) =>
              (e.eventType === data.eventType && e.bookingId === data.bookingId) ||
              e.idempotencyKey === data.idempotencyKey
          );
          if (dup) {
            const err = new Error("Unique outbox violation");
            err.code = "P2002";
            throw err;
          }
          const row = {
            id: `outbox-${s.emailOutboxes.length + 1}`,
            createdAt: new Date(),
            updatedAt: new Date(),
            outcomeUncertain: false,
            attempts: 0,
            maxAttempts: 5,
            nextAttemptAt: null,
            lockedAt: null,
            lockedUntil: null,
            lockToken: null,
            providerEmailId: null,
            lastError: null,
            sentAt: null,
            idempotencyStartedAt: null,
            ...data,
          };
          s.emailOutboxes.push(row);
          return structuredClone(row);
        },
      },
    };
  };

  let txQueue = Promise.resolve();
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
    $transaction(work) {
      const task = txQueue.then(async () => {
        const draft = structuredClone(state);
        const result = await work(client(draft));
        for (const k of Object.keys(state)) state[k] = draft[k];
        return result;
      });
      txQueue = task.catch(() => {});
      return task;
    },
  };
}

const sepayConfig = {
  SEPAY_AUTH_MODE: "hmac",
  SEPAY_WEBHOOK_SECRET: "unit-sepay-secret-32-chars-minimum!",
  BANK_BIN: "970415",
  BANK_ACCOUNT_NO: "0001234703",
  BANK_ACCOUNT_NAME: "SMASHBOOK TEST",
  SEPAY_BANK_GATEWAY: "VietinBank",
  SEPAY_SUB_ACCOUNT: "",
};

test("SePay direct payment sends exactly 1 escaped confirmation email with VND, Asia/Saigon slots, and detail link; duplicate webhook sends 0 extra", async () => {
  const h = loadWithEmailStub();
  const db = createOutboxDb();
  const sepay = h.loadService("src/services/sepay.service.ts");

  const event = {
    id: 50001,
    accountNumber: sepayConfig.BANK_ACCOUNT_NO,
    gateway: "VietinBank",
    content: `Thanh toan ${db.state.booking.code}`,
    transferAmount: 150000,
    transferType: "in",
  };

  const first = await sepay.receiveSepayPayment(db, event, sepayConfig);
  assert.equal(first.result, "PAID");
  assert.equal(h.sentCalls.length, 1);
  assert.equal(db.state.emailOutboxes.length, 1);
  assert.equal(db.state.emailOutboxes[0].status, "SENT");
  assert.equal(db.state.emailOutboxes[0].recipientEmail, "player.owner@example.test");

  const email = h.sentCalls[0];
  assert.equal(email.headers["Idempotency-Key"], "booking-confirmed-bk-100");
  assert.equal(email.body.to[0], "player.owner@example.test");
  assert.equal(email.body.subject, "SmashBook xác nhận đặt sân #DATSAN1000000001");
  // HTML escaping check for <script>/<Admin>/<Smash>/<b>
  assert.ok(!email.body.html.includes("Sân <Smash>"));
  assert.ok(email.body.html.includes("Sân &lt;Smash&gt; Cầu Giấy"));
  assert.ok(email.body.html.includes("Sân &lt;b&gt;1&lt;/b&gt;"));
  assert.ok(email.body.html.includes("18 Phạm Hùng, Mỹ Đình 2, Cầu Giấy, Hà Nội"));
  assert.ok(email.body.html.includes("18:00 – 19:00"));
  assert.ok(email.body.html.includes("150.000"));
  assert.ok(email.body.html.includes("Xem đơn đặt sân"));
  assert.ok(email.body.html.includes("https://smashbook.test/payment/result?booking=DATSAN1000000001"));
  assert.ok(email.body.text.includes("18:00 – 19:00 (Asia/Saigon)"));
  assert.ok(email.body.text.includes("https://smashbook.test/payment/result?booking=DATSAN1000000001"));

  // Duplicate webhook does NOT re-send
  const dup = await sepay.receiveSepayPayment(db, event, sepayConfig);
  assert.equal(dup.result, "DUPLICATE");
  assert.equal(h.sentCalls.length, 1);
  assert.equal(db.state.emailOutboxes.length, 1);
});

test("group payment sends confirmation email ONLY when full payment completes (CONFIRMED + PAID), not on partial pay or cash approval", async () => {
  const h = loadWithEmailStub();
  const db = createOutboxDb({
    booking: {
      id: "bk-group",
      code: "DATSAN2000000002",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Trưởng nhóm",
      customerPhone: "0912345678",
      status: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      paymentMethod: "BANK_TRANSFER",
      subtotal: 200000,
      discount: 0,
      total: 200000,
      expiresAt: new Date(Date.now() + 600000),
      voucherId: null,
      cancelApprovedAt: null,
    },
    items: [
      {
        id: "item-g1",
        bookingId: "bk-group",
        courtId: "court-1",
        date: new Date("2026-12-10T00:00:00.000Z"),
        startMin: 1140,
        endMin: 1200,
        price: 200000,
        status: "HELD",
      },
    ],
    priceLines: [{ id: "pl-g1", bookingId: "bk-group", type: "COURT", amount: 200000 }],
    group: { id: "grp-1", bookingId: "bk-group", inviteToken: "invite-abc", closedAt: null, policyVersion: "2026-v2" },
    shares: [
      { id: "s1", groupId: "grp-1", position: 1, label: "Trưởng nhóm", amount: 100000, userId: "owner-user", cashRequested: true, cashApprovedAt: null, paymentId: null, currentIntentId: "int-1" },
      { id: "s2", groupId: "grp-1", position: 2, label: "Thành viên 2", amount: 100000, userId: "staff-1", cashRequested: false, cashApprovedAt: null, paymentId: null, currentIntentId: "int-2" },
    ],
    intents: [
      { id: "int-1", groupId: "grp-1", code: "GP" + "1".repeat(24), payerId: "owner-user", amount: 100000, shareIds: ["s1"], status: "OPEN", bank: sepayConfig },
      { id: "int-2", groupId: "grp-1", code: "GP" + "2".repeat(24), payerId: "staff-1", amount: 100000, shareIds: ["s2"], status: "OPEN", bank: sepayConfig },
    ],
  });

  const sepay = h.loadService("src/services/sepay.service.ts");
  const groupSvc = h.loadService("src/services/group-payment.service.ts");

  // 1. Partial transfer (share 1 only -> PARTIALLY_PAID): NO email
  const partialRes = await sepay.receiveSepayPayment(
    db,
    {
      id: 60001,
      accountNumber: sepayConfig.BANK_ACCOUNT_NO,
      gateway: "VietinBank",
      content: `CK ${"GP" + "1".repeat(24)}`,
      transferAmount: 100000,
      transferType: "in",
    },
    sepayConfig
  );
  assert.equal(partialRes.result, "GROUP_PAID");
  assert.equal(db.state.booking.paymentStatus, "PARTIALLY_PAID");
  assert.equal(h.sentCalls.length, 0);
  assert.equal(db.state.emailOutboxes.length, 0);

  // 2. Final transfer (share 2 -> CONFIRMED + PAID): sends 1 email pointing to /groups/invite-abc
  const finalRes = await sepay.receiveSepayPayment(
    db,
    {
      id: 60002,
      accountNumber: sepayConfig.BANK_ACCOUNT_NO,
      gateway: "VietinBank",
      content: `CK ${"GP" + "2".repeat(24)}`,
      transferAmount: 100000,
      transferType: "in",
    },
    sepayConfig
  );
  assert.equal(finalRes.result, "GROUP_PAID");
  assert.equal(db.state.booking.status, "CONFIRMED");
  assert.equal(db.state.booking.paymentStatus, "PAID");
  assert.equal(h.sentCalls.length, 1);
  assert.ok(h.sentCalls[0].body.html.includes("https://smashbook.test/groups/invite-abc"));

  // 3. Repeated sync never sends a second email
  await db.$transaction((tx) => groupSvc.sync(tx, "grp-1"));
  assert.equal(db.state.emailOutboxes.length, 1);
  assert.equal(h.sentCalls.length, 1);
});

test("skips email without failing payment when owner has missing/unverified email or order is coach-only; payment result GET never sends", async () => {
  // Missing verified email -> payment succeeds, 0 emails
  const h1 = loadWithEmailStub();
  const dbUnverified = createOutboxDb();
  dbUnverified.state.users[0].emailVerified = null;
  const sepay1 = h1.loadService("src/services/sepay.service.ts");
  const outcome1 = await sepay1.receiveSepayPayment(
    dbUnverified,
    {
      id: 70001,
      accountNumber: sepayConfig.BANK_ACCOUNT_NO,
      gateway: "VietinBank",
      content: dbUnverified.state.booking.code,
      transferAmount: 150000,
      transferType: "in",
    },
    sepayConfig
  );
  assert.equal(outcome1.result, "PAID");
  assert.equal(dbUnverified.state.booking.status, "CONFIRMED");
  assert.equal(dbUnverified.state.booking.paymentStatus, "PAID");
  assert.equal(dbUnverified.state.emailOutboxes.length, 0);
  assert.equal(h1.sentCalls.length, 0);

  // Coach-only order (only COACH price line, no COURT line) -> 0 emails
  const h2 = loadWithEmailStub();
  const dbCoachOnly = createOutboxDb({
    priceLines: [{ id: "pl-c1", bookingId: "bk-100", type: "COACH", amount: 150000 }],
  });
  const sepay2 = h2.loadService("src/services/sepay.service.ts");
  const outcome2 = await sepay2.receiveSepayPayment(
    dbCoachOnly,
    {
      id: 70002,
      accountNumber: sepayConfig.BANK_ACCOUNT_NO,
      gateway: "VietinBank",
      content: dbCoachOnly.state.booking.code,
      transferAmount: 150000,
      transferType: "in",
    },
    sepayConfig
  );
  assert.equal(outcome2.result, "PAID");
  assert.equal(dbCoachOnly.state.emailOutboxes.length, 0);
  assert.equal(h2.sentCalls.length, 0);

  // Opening /payment/result -> GET /api/bookings/[code] is strictly read-only
  const bookingRouteSrc = fs.readFileSync("src/app/api/bookings/[code]/route.ts", "utf8");
  assert.ok(!bookingRouteSrc.includes("booking-email"));
  assert.ok(!bookingRouteSrc.includes("enqueueBookingConfirmationOutbox"));
});

test("Resend failure does not fail payment; retry uses same Idempotency-Key within 23h and blocks lost-response retry after 23h", async () => {
  let attemptCount = 0;
  const seenKeys = [];
  const h = loadWithEmailStub({
    fetchResponder: async (url, init) => {
      attemptCount++;
      seenKeys.push(init.headers["Idempotency-Key"]);
      if (attemptCount === 1) {
        const abortErr = new Error("Timed out");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      return new Response(JSON.stringify({ id: "re_recovered_1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const db = createOutboxDb();
  const sepay = h.loadService("src/services/sepay.service.ts");

  const paidOutcome = await sepay.receiveSepayPayment(
    db,
    {
      id: 80001,
      accountNumber: sepayConfig.BANK_ACCOUNT_NO,
      gateway: "VietinBank",
      content: db.state.booking.code,
      transferAmount: 150000,
      transferType: "in",
    },
    sepayConfig
  );

  // Payment succeeded despite Resend timeout!
  assert.equal(paidOutcome.result, "PAID");
  assert.equal(db.state.booking.status, "CONFIRMED");
  assert.equal(db.state.booking.paymentStatus, "PAID");
  assert.equal(db.state.emailOutboxes.length, 1);
  assert.equal(db.state.emailOutboxes[0].status, "FAILED");
  assert.equal(db.state.emailOutboxes[0].outcomeUncertain, true);
  assert.equal(db.state.emailOutboxes[0].lastError, "RESEND_TIMEOUT");
  assert.ok(db.state.emailOutboxes[0].nextAttemptAt);

  // Retry within 24h idempotency window reuses EXACT same Idempotency-Key and succeeds
  const retryTime = new Date(db.state.emailOutboxes[0].nextAttemptAt.getTime() + 1000);
  const batch = await h.bookingEmail.processPendingEmailOutbox(db, { now: retryTime });
  assert.equal(batch.sent, 1);
  assert.equal(db.state.emailOutboxes[0].status, "SENT");
  assert.equal(db.state.emailOutboxes[0].providerEmailId, "re_recovered_1");
  assert.equal(db.state.emailOutboxes[0].outcomeUncertain, false);
  assert.equal(seenKeys.length, 2);
  assert.equal(seenKeys[0], seenKeys[1]);

  // Lost-response after 23h window stops retry to prevent duplicate send
  const hExpired = loadWithEmailStub({
    fetchResponder: async () => {
      throw new Error("Should not call Resend past 23h when outcome is uncertain");
    },
  });
  const dbExpired = createOutboxDb({
    booking: {
      id: "bk-exp",
      code: "DATSAN9000000009",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Khách",
      customerPhone: "0912345678",
      status: "CONFIRMED",
      paymentStatus: "PAID",
      total: 150000,
    },
    emailOutboxes: [
      {
        id: "outbox-exp",
        eventType: "BOOKING_CONFIRMED",
        bookingId: "bk-exp",
        recipientEmail: "player.owner@example.test",
        idempotencyKey: "booking-confirmed-bk-exp",
        idempotencyStartedAt: new Date(Date.now() - 24 * 3600 * 1000),
        outcomeUncertain: true,
        status: "FAILED",
        attempts: 1,
        maxAttempts: 5,
        nextAttemptAt: new Date(Date.now() - 1000),
      },
    ],
  });
  const expiredOutcome = await hExpired.bookingEmail.processOutboxItem(dbExpired, "outbox-exp");
  assert.equal(expiredOutcome.status, "FAILED");
  assert.equal(expiredOutcome.reason, "IDEMPOTENCY_WINDOW_EXPIRED_UNCERTAIN_DELIVERY");
  assert.equal(dbExpired.state.emailOutboxes[0].nextAttemptAt, null);
});

test("concurrent outbox workers allow only one delivery; coach cancel, admin and venue cash paths enqueue once", async () => {
  const h = loadWithEmailStub();
  const db = createOutboxDb({
    booking: {
      id: "bk-conc",
      code: "DATSAN3000000003",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Khách",
      customerPhone: "0912345678",
      status: "CONFIRMED",
      paymentStatus: "PAID",
      total: 150000,
    },
    emailOutboxes: [
      {
        id: "outbox-conc",
        eventType: "BOOKING_CONFIRMED",
        bookingId: "bk-conc",
        recipientEmail: "player.owner@example.test",
        idempotencyKey: "booking-confirmed-bk-conc",
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
      },
    ],
  });

  const [w1, w2] = await Promise.all([
    h.bookingEmail.processOutboxItem(db, "outbox-conc"),
    h.bookingEmail.processOutboxItem(db, "outbox-conc"),
  ]);
  assert.equal(h.sentCalls.length, 1);
  assert.deepEqual([w1.processed, w2.processed].sort(), [false, true]);

  // Admin CASH_PAID & Venue confirmCashPayment & Coach cancel -> each transitions and enqueues once
  const hAdmin = loadWithEmailStub();
  const dbAdmin = createOutboxDb({
    booking: {
      id: "bk-adm",
      code: "DATSAN4000000004",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Khách",
      customerPhone: "0912345678",
      status: "CONFIRMED",
      paymentStatus: "UNPAID",
      paymentMethod: "CASH",
      total: 150000,
      expiresAt: null,
    },
    items: [
      {
        id: "item-a1",
        bookingId: "bk-adm",
        courtId: "court-1",
        date: new Date("2026-12-10T00:00:00.000Z"),
        startMin: 1080,
        endMin: 1140,
        price: 150000,
        status: "CONFIRMED",
      },
    ],
  });
  const venueSessionSvc = hAdmin.loadService("src/services/venue-session.service.ts");
  await venueSessionSvc.confirmCashPayment(
    dbAdmin,
    { id: "staff-1", role: "STAFF", status: "ACTIVE", name: "Nhân Viên" },
    "bk-adm",
    150000,
    "Thu tiền mặt đủ"
  );
  assert.equal(hAdmin.sentCalls.length, 1);
  assert.equal(dbAdmin.state.emailOutboxes.length, 1);

  // Coach cancellation making remaining paid cover new total -> completeBookingSettlement enqueues & sends 1 email
  const hCoach = loadWithEmailStub();
  const dbCoach = createOutboxDb({
    booking: {
      id: "bk-coach-settle",
      code: "DATSAN6000000006",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Khách",
      customerPhone: "0912345678",
      status: "PENDING_PAYMENT",
      paymentStatus: "PARTIALLY_PAID",
      subtotal: 300000,
      discount: 0,
      total: 300000,
      expiresAt: new Date(Date.now() + 600000),
      voucherId: null,
      cancelApprovedAt: null,
    },
    items: [
      {
        id: "item-c1",
        bookingId: "bk-coach-settle",
        courtId: "court-1",
        date: new Date("2026-12-10T00:00:00.000Z"),
        startMin: 1080,
        endMin: 1140,
        price: 150000,
        status: "HELD",
      },
    ],
    coaches: [
      {
        id: "cb-1",
        coachId: "coach-1",
        bookingItemId: "item-c1",
        fee: 150000,
        status: "HELD",
        startsAt: new Date(Date.now() + 3 * 86400000),
        endsAt: new Date(Date.now() + 3 * 86400000 + 3600000),
      },
    ],
    priceLines: [
      { id: "pl-cs1", bookingId: "bk-coach-settle", type: "COURT", amount: 150000, beneficiaryId: "venue-owner" },
      { id: "pl-cs2", bookingId: "bk-coach-settle", type: "COACH", amount: 150000, beneficiaryId: "coach-1" },
    ],
    payments: [
      { id: "pay-c1", bookingId: "bk-coach-settle", provider: "BANK_TRANSFER", amount: 150000, status: "PAID", txnRef: "SEPAY-C1" },
    ],
  });
  const coachSvc = hCoach.loadService("src/services/coach.service.ts");
  await coachSvc.cancelCoachBookingByCoach(
    dbCoach,
    "coach-user",
    "cb-1",
    "HLV bận việc đột xuất"
  );
  assert.equal(dbCoach.state.booking.status, "CONFIRMED");
  assert.equal(dbCoach.state.booking.paymentStatus, "PAID");
  assert.equal(dbCoach.state.emailOutboxes.length, 1);
  assert.equal(hCoach.sentCalls.length, 1);

  // Group APPROVE_CASH (CONFIRMED + PENDING) -> 0 emails; COLLECT_CASH -> 1 email
  const hGrpCash = loadWithEmailStub();
  const dbGrpCash = createOutboxDb({
    booking: {
      id: "bk-gcash",
      code: "DATSAN7000000007",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Trưởng nhóm",
      customerPhone: "0912345678",
      status: "PENDING_PAYMENT",
      paymentStatus: "PENDING",
      paymentMethod: "BANK_TRANSFER",
      subtotal: 200000,
      discount: 0,
      total: 200000,
      expiresAt: new Date(Date.now() + 600000),
      voucherId: null,
      cancelApprovedAt: null,
    },
    items: [
      {
        id: "item-gc1",
        bookingId: "bk-gcash",
        courtId: "court-1",
        date: new Date("2026-12-10T00:00:00.000Z"),
        startMin: 1140,
        endMin: 1200,
        price: 200000,
        status: "HELD",
      },
    ],
    priceLines: [{ id: "pl-gc1", bookingId: "bk-gcash", type: "COURT", amount: 200000 }],
    group: { id: "grp-cash", bookingId: "bk-gcash", inviteToken: "invite-cash", closedAt: null, policyVersion: "2026-v2" },
    shares: [
      { id: "sc1", groupId: "grp-cash", position: 1, label: "Trưởng nhóm", amount: 100000, userId: "owner-user", cashRequested: true, cashApprovedAt: null, paymentId: null, currentIntentId: null },
      { id: "sc2", groupId: "grp-cash", position: 2, label: "Thành viên 2", amount: 100000, userId: "staff-1", cashRequested: true, cashApprovedAt: null, paymentId: null, currentIntentId: null },
    ],
  });
  const groupCashSvc = hGrpCash.loadService("src/services/group-payment.service.ts");
  await groupCashSvc.groupAction(
    dbGrpCash,
    "admin-1",
    "invite-cash",
    { action: "APPROVE_CASH", shareIds: ["sc1", "sc2"], reason: "Duyệt thu tiền mặt tại sân" },
    sepayConfig
  );
  assert.equal(dbGrpCash.state.booking.status, "CONFIRMED");
  assert.equal(dbGrpCash.state.booking.paymentStatus, "PENDING");
  assert.equal(hGrpCash.sentCalls.length, 0);

  await groupCashSvc.groupAction(
    dbGrpCash,
    "admin-1",
    "invite-cash",
    { action: "COLLECT_CASH", shareIds: ["sc1", "sc2"], reason: "Đã thu đủ tiền mặt nhóm" },
    sepayConfig
  );
  assert.equal(dbGrpCash.state.booking.status, "CONFIRMED");
  assert.equal(dbGrpCash.state.booking.paymentStatus, "PAID");
  assert.equal(dbGrpCash.state.emailOutboxes.length, 1);
  assert.equal(hGrpCash.sentCalls.length, 1);

  // Admin MATCH_RECEIPT -> 1 email
  const hMatch = loadWithEmailStub({ env: sepayConfig });
  const dbMatch = createOutboxDb({
    receipts: [
      {
        transactionId: "99001",
        fingerprint: "fp-99001",
        bookingCode: null,
        result: "REVIEW_BOOKING_CODE",
        payload: {
          id: 99001,
          accountNumber: sepayConfig.BANK_ACCOUNT_NO,
          gateway: "VietinBank",
          content: "chuyen nham noi dung",
          transferAmount: 150000,
          transferType: "in",
        },
      },
    ],
  });
  const adminSvc = hMatch.loadService("src/services/admin.service.ts");
  await adminSvc.performAdminAction(dbMatch, "admin-1", {
    action: "MATCH_RECEIPT",
    id: "99001",
    bookingCode: dbMatch.state.booking.code,
    reason: "Đối soát khớp đơn thanh toán",
  });
  assert.equal(dbMatch.state.booking.status, "CONFIRMED");
  assert.equal(dbMatch.state.booking.paymentStatus, "PAID");
  assert.equal(dbMatch.state.emailOutboxes.length, 1);
  assert.equal(hMatch.sentCalls.length, 1);
});

test("cron /api/cron/email-outbox verifies CRON_SECRET and processes pending emails", async () => {
  const h = loadWithEmailStub();
  const db = createOutboxDb({
    booking: {
      id: "bk-cron",
      code: "DATSAN5000000005",
      userId: "owner-user",
      venueId: "venue-1",
      customerName: "Khách",
      customerPhone: "0912345678",
      status: "CONFIRMED",
      paymentStatus: "PAID",
      total: 150000,
    },
    emailOutboxes: [
      {
        id: "outbox-cron",
        eventType: "BOOKING_CONFIRMED",
        bookingId: "bk-cron",
        recipientEmail: "player.owner@example.test",
        idempotencyKey: "booking-confirmed-bk-cron",
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
      },
    ],
  });

  const paymentErrorMod = h.loadService("src/lib/payment-error.ts");
  const cronRoute = h.loadService("src/app/api/cron/email-outbox/route.ts", {
    "next/server": { NextResponse: { json: (...args) => Response.json(...args) } },
    "@/lib/db": { db },
    "@/lib/sepay": {
      PaymentError: paymentErrorMod.PaymentError,
      paymentErrorResponse: (err) =>
        Response.json({ success: false, message: err.message }, { status: err.status || 500 }),
    },
    "@/services/booking-email.service": h.bookingEmail,
  });

  const unauth = await cronRoute.GET(
    new Request("https://smashbook.test/api/cron/email-outbox", {
      headers: { authorization: "Bearer wrong" },
    })
  );
  assert.equal(unauth.status, 401);

  const ok = await cronRoute.GET(
    new Request("https://smashbook.test/api/cron/email-outbox", {
      headers: { authorization: `Bearer ${h.env.CRON_SECRET}` },
    })
  );
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.success, true);
  assert.equal(body.outbox.sent, 1);
  assert.equal(h.sentCalls.length, 1);
});
