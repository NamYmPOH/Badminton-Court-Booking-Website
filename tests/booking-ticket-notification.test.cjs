const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');
const { test } = require('node:test');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
const { getSepayConfig } = require('../src/lib/sepay.ts');
const { receiveSepayPayment } = require('../src/services/sepay.service.ts');
const { bookingTicketValue, validBookingTicket, bookingIdFromTicket, ticketValue, inCheckInWindow } = require('../src/lib/group-payment.ts');

const secret = 'x'.repeat(40);
const booking = { id: 'ckbooking123', userId: 'user-1' };

test('vé đơn thường: ký, đọc mã đơn và xác thực', () => {
  const ticket = bookingTicketValue(booking, secret);
  assert.match(ticket, /^BT\.ckbooking123\.[a-f0-9]{64}$/);
  assert.equal(bookingIdFromTicket(ticket), booking.id);
  assert.equal(validBookingTicket(ticket, booking, secret), true);
  // Sửa chữ ký, đổi tài khoản, đổi khóa hoặc đơn không có tài khoản đều bị từ chối.
  assert.equal(validBookingTicket(ticket.slice(0, -1) + (ticket.endsWith('a') ? 'b' : 'a'), booking, secret), false);
  assert.equal(validBookingTicket(ticket, { ...booking, userId: 'user-2' }, secret), false);
  assert.equal(validBookingTicket(ticket, booking, 'y'.repeat(40)), false);
  assert.equal(validBookingTicket(ticket, { ...booking, userId: null }, secret), false);
  // Vé nhóm GT không được hiểu là vé đơn thường và ngược lại.
  const group = ticketValue({ id: booking.id, ticketNonce: booking.userId }, secret);
  assert.equal(bookingIdFromTicket(group), null);
  assert.notEqual(group.split('.')[2], ticket.split('.')[2]);
  assert.throws(() => bookingTicketValue(booking, 'short'), (e) => e.status === 503);
});

test('khung giờ nhận sân: từ 15 phút trước tới khi ô giờ kết thúc', () => {
  const items = [{ date: new Date('2026-12-09T00:00:00Z'), startMin: 9 * 60, endMin: 10 * 60 }];
  const at = (hhmm) => new Date(`2026-12-09T${hhmm}:00+07:00`).getTime();
  assert.equal(inCheckInWindow(items, at('08:44')), false);
  assert.equal(inCheckInWindow(items, at('08:45')), true);
  assert.equal(inCheckInWindow(items, at('09:59')), true);
  assert.equal(inCheckInWindow(items, at('10:00')), false);
});

const config = getSepayConfig({ SEPAY_WEBHOOK_SECRET: 'test-only-secret-not-for-real-transfers', BANK_BIN: '970415', BANK_ACCOUNT_NO: '0001234703', BANK_ACCOUNT_NAME: 'NGUYEN VAN A', SEPAY_BANK_GATEWAY: 'VietinBank' });
const event = { id: 555, accountNumber: config.BANK_ACCOUNT_NO, gateway: 'VietinBank', content: 'SEVQR DATSAN1234567890', transferAmount: 150000, transferType: 'in' };

function db(patch = {}) {
  const state = {
    booking: {
      id: 'bk', code: 'DATSAN1234567890', userId: 'user-1', total: 150000, status: 'PENDING_PAYMENT', paymentStatus: 'PENDING',
      expiresAt: new Date(Date.now() + 600000), venue: { name: 'Sân Demo' }, group: null,
      items: [
        { status: 'HELD', date: new Date('2026-12-09T00:00:00Z'), startMin: 570, endMin: 600, court: { name: 'Sân 1' } },
        { status: 'HELD', date: new Date('2026-12-09T00:00:00Z'), startMin: 540, endMin: 570, court: { name: 'Sân 1' } },
      ],
      ...patch,
    },
    receipts: [], payments: [], notifications: [],
  };
  const find = ({ where }) => (where.code ?? where.id) === state.booking[where.code ? 'code' : 'id'] ? state.booking : null;
  const tx = {
    sepayReceipt: { findUnique: async () => null, create: async ({ data }) => state.receipts.push(data) },
    booking: { findUnique: async (args) => find(args), updateMany: async ({ data }) => { Object.assign(state.booking, data); return { count: 1 }; } },
    bookingItem: { updateMany: async () => { state.booking.items.forEach((i) => (i.status = 'CONFIRMED')); return { count: 2 }; } },
    payment: { create: async ({ data }) => state.payments.push(data) },
    notification: { create: async ({ data }) => state.notifications.push(data) },
  };
  return { state, $transaction: (work) => work(tx) };
}

test('SePay xác nhận đơn thường thì gửi thông báo cho chủ đơn kèm mã, sân, giờ và link', async () => {
  const d = db();
  assert.deepEqual(await receiveSepayPayment(d, event, config), { result: 'PAID' });
  assert.equal(d.state.notifications.length, 1);
  const n = d.state.notifications[0];
  assert.equal(n.userId, 'user-1');
  assert.equal(n.type, 'BOOKING_CONFIRMED');
  assert.match(n.title, /DATSAN1234567890/);
  assert.match(n.body, /Sân Demo · Sân 1 · 2026-12-09 09:00–10:00/);
  assert.equal(n.data.url, '/payment/result?booking=DATSAN1234567890');
});

test('đơn khách vãng lai hoặc đơn nhóm không tạo thông báo đơn thường', async () => {
  for (const patch of [{ userId: null }, { group: { id: 'g1' } }]) {
    const d = db(patch);
    // Đơn có group bị SePay chuyển sang đối soát; vẫn kiểm tra không có thông báo nào.
    await receiveSepayPayment(d, event, config);
    assert.equal(d.state.notifications.length, 0);
  }
});
