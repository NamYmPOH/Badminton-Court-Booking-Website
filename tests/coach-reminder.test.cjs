const fs = require("node:fs");
const ts = require("typescript");
const assert = require("node:assert/strict");
const { test } = require("node:test");

require.extensions[".ts"] = (module, filename) =>
  module._compile(
    ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    }).outputText,
    filename,
  );

const { sendDueCoachReminders } = require("../src/services/coach-reminder.service.ts");

const NOW = new Date("2026-12-09T01:00:00.000Z"); // 08:00 giờ Việt Nam

function session(id, minutesFromNow, extra = {}) {
  const startsAt = new Date(NOW.getTime() + minutesFromNow * 60_000);
  return {
    id,
    status: "CONFIRMED",
    reminderSentAt: null,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 60 * 60_000),
    coach: { userId: "coach-user", user: { name: "HLV Lan" } },
    bookingItem: {
      court: { name: "Sân 1", venue: { name: "Cụm sân A" } },
      booking: { code: `DATSAN-${id}`, userId: "student-user", customerName: "Học viên Minh" },
    },
    ...extra,
  };
}

// Mô phỏng Prisma đủ cho service: lọc theo where, updateMany có điều kiện reminderSentAt = null.
function mockDb(rows) {
  const notifications = [];
  const matches = (row, where) =>
    row.status === where.status &&
    row.reminderSentAt === null &&
    row.startsAt > where.startsAt.gt &&
    row.startsAt <= where.startsAt.lte &&
    (!where.OR ||
      where.OR.some((c) => (c.coach ? row.coach.userId === c.coach.userId : row.bookingItem.booking.userId === c.bookingItem.booking.userId)));
  const tx = {
    coachBooking: {
      updateMany: async ({ where, data }) => {
        const row = rows.find((r) => r.id === where.id && r.reminderSentAt === null);
        if (!row) return { count: 0 };
        row.reminderSentAt = data.reminderSentAt;
        return { count: 1 };
      },
    },
    notification: { createMany: async ({ data }) => notifications.push(...data) },
  };
  return {
    notifications,
    coachBooking: { findMany: async ({ where }) => rows.filter((r) => matches(r, where)) },
    $transaction: (work) => work(tx),
    tx,
  };
}

test("nhắc trước 1 giờ: chỉ buổi CONFIRMED bắt đầu trong 60 phút tới, gửi cho cả HLV và học viên", async () => {
  const rows = [
    session("soon", 45),
    session("edge", 60),
    session("later", 90),
    session("started", -5),
    session("held", 30, { status: "HELD" }),
  ];
  const db = mockDb(rows);
  const result = await sendDueCoachReminders(db, { now: NOW });

  assert.deepEqual(result, { checked: 2, sent: 2 });
  assert.equal(db.notifications.length, 4);
  const coachNote = db.notifications.find((n) => n.userId === "coach-user" && n.data.coachBookingId === "soon");
  assert.equal(coachNote.type, "BOOKING_REMINDER");
  assert.match(coachNote.body, /Học viên Minh/);
  assert.match(coachNote.body, /08:45/);
  assert.ok(db.notifications.some((n) => n.userId === "student-user" && n.data.audience === "CUSTOMER"));
  assert.equal(rows.find((r) => r.id === "later").reminderSentAt, null);
});

test("chạy cron lặp lại hoặc song song không gửi trùng thông báo", async () => {
  const rows = [session("s1", 30)];
  const db = mockDb(rows);
  const [a, b] = await Promise.all([
    sendDueCoachReminders(db, { now: NOW }),
    sendDueCoachReminders(db, { now: NOW }),
  ]);
  assert.equal(a.sent + b.sent, 1);
  const again = await sendDueCoachReminders(db, { now: new Date(NOW.getTime() + 5 * 60_000) });
  assert.equal(again.sent, 0);
  assert.equal(db.notifications.length, 2);
});

test("quét theo userId chỉ xử lý buổi của người đó; học viên đặt hộ (không tài khoản) chỉ nhắc HLV", async () => {
  const other = session("other", 20, { coach: { userId: "coach-2", user: { name: "HLV B" } } });
  other.bookingItem = { ...other.bookingItem, booking: { code: "X", userId: null, customerName: "Khách quầy" } };
  const rows = [session("mine", 20), other];
  const db = mockDb(rows);

  const mine = await sendDueCoachReminders(db, { now: NOW, userId: "student-user" });
  assert.equal(mine.sent, 1);
  assert.equal(rows[1].reminderSentAt, null);

  await sendDueCoachReminders(db, { now: NOW });
  const forOther = db.notifications.filter((n) => n.data.coachBookingId === "other");
  assert.deepEqual(forOther.map((n) => n.userId), ["coach-2"]);
});
