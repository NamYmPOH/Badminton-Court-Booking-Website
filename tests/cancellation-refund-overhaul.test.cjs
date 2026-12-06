const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture, actors } = require('./helpers/refund-db.cjs');
const {
  CANCELLATION_POLICY_VERSION,
  LEGACY_GROUP_POLICY_VERSION,
  checkSelfCancellationEligibility,
  evaluateCancellationPolicy,
  evaluateCustomerCoachCancellation,
  resolveCustomerTierSnapshot,
  resolveEffectivePolicyContext,
} = require('../src/lib/cancellation-policy.ts');
const {
  requestBookingCancellation,
  approveBookingCancellation,
  autoApproveOverdueCancellations,
  recordManualRefund,
} = require('../src/services/venue-session.service.ts');
const {
  previewCustomerCoachCancellation,
  cancelCoachBookingByCustomer,
  cancelCoachBookingByCoach,
} = require('../src/services/coach.service.ts');
const {
  createGroup,
  closeGroup,
  expireGroups,
  getGroupView,
  groupAction,
} = require('../src/services/group-payment.service.ts');
const { cleanupExpiredBookings } = require('../src/services/booking-cleanup.service.ts');
const { performAdminAction } = require('../src/services/admin.service.ts');
const { confirmBookingIncident } = require('../src/services/incident.service.ts');
const { refundLedger, reserveRefund, completeRefund } = require('../src/services/refund.service.ts');
const { serializable } = require('../src/lib/transaction.ts');

function setSlotHoursBefore(db, now, hoursBefore) {
  const playTs = now.getTime() + hoursBefore * 3600000;
  const playDate = new Date(playTs);
  // Quy về giờ Việt Nam (+07:00) giống calculateSlotTimestamp
  const vnDate = new Date(playTs + 7 * 3600000);
  const dateStr = vnDate.toISOString().slice(0, 10);
  const startMin = vnDate.getUTCHours() * 60 + vnDate.getUTCMinutes();
  db.state.items[0].date = new Date(`${dateStr}T00:00:00.000Z`);
  db.state.items[0].startMin = startMin;
  db.state.items[0].endMin = startMin + 60;
  db.state.coaches[0].startsAt = playDate;
  db.state.coaches[0].endsAt = new Date(playTs + 3600000);
  return playDate;
}

test('2.1 Tách quyền tự hủy theo cancelBeforeHours khỏi trạng thái chưa thu tiền vs đã thu tiền', async () => {
  const now = new Date('2026-12-01T10:00:00+07:00');

  // Đơn chưa thu tiền (PENDING_PAYMENT, received = 0) được hủy sát giờ (còn 2h < cancelBeforeHours 6h)
  const unpaid = fixture({
    amounts: [],
    status: 'PENDING_PAYMENT',
    paymentStatus: 'PENDING',
    cancelBeforeHours: 6,
  });
  setSlotHoursBefore(unpaid, now, 2);
  const unpaidRes = await requestBookingCancellation(unpaid, actors.customer, 'b', 'Khách hủy đơn chưa trả', now);
  assert.equal(unpaidRes.success, true);
  assert.equal(unpaidRes.requiresApproval, false);
  assert.equal(unpaid.state.booking.status, 'CANCELLED');

  // Đơn đã thu tiền (CONFIRMED / PAID) còn 5.5h < cancelBeforeHours 6h -> chặn 409
  const paidBlocked = fixture({ cancelBeforeHours: 6, policyVersion: '2026-v2', customerTier: 'WALK_IN', refundTierCutoffHours: 6 });
  setSlotHoursBefore(paidBlocked, now, 5.5);
  await assert.rejects(
    requestBookingCancellation(paidBlocked, actors.customer, 'b', 'Khách hủy sát giờ khi sân đặt hạn 6h', now),
    { status: 409 }
  );
  assert.equal(paidBlocked.state.booking.status, 'CONFIRMED');

  // Đơn đã thu tiền còn đúng 6h == cancelBeforeHours 6h -> cho phép
  const paidAllowed = fixture({ cancelBeforeHours: 6, policyVersion: '2026-v2', customerTier: 'WALK_IN', refundTierCutoffHours: 6 });
  setSlotHoursBefore(paidAllowed, now, 6);
  const allowedRes = await requestBookingCancellation(paidAllowed, actors.customer, 'b', 'Khách hủy đúng hạn cơ sở', now);
  assert.equal(allowedRes.requiresApproval, true);
  assert.equal(allowedRes.expectedRefundRate, 50);

  // checkSelfCancellationEligibility nhất quán
  const check = checkSelfCancellationEligibility({
    status: 'CONFIRMED',
    items: paidBlocked.state.items,
    cancelBeforeHours: 6,
    hasPaidMoney: true,
    isOwnerOrAdmin: false,
    now,
  });
  assert.equal(check.allowed, false);
  assert.equal(check.code, 'PAST_CANCEL_DEADLINE');
});

test('2.2 Phân hạng Thành viên (4h) vs Vãng lai (6h) vs Nhóm cũ (12h) và kế thừa khi chuyển nhóm', async () => {
  const memberSnap = resolveCustomerTierSnapshot({ emailVerified: new Date('2026-01-01T00:00:00Z') });
  assert.equal(memberSnap.customerTier, 'MEMBER');
  assert.equal(memberSnap.refundTierCutoffHours, 4);

  const walkInSnap = resolveCustomerTierSnapshot({ emailVerified: null });
  assert.equal(walkInSnap.customerTier, 'WALK_IN');
  assert.equal(walkInSnap.refundTierCutoffHours, 6);

  const now = new Date('2026-12-01T08:00:00+07:00');
  const itemsAt5h = [{ date: '2026-12-01', startMin: 13 * 60 }]; // 13:00 -> còn 5 giờ
  const memberEval = evaluateCancellationPolicy(itemsAt5h, 200000, {
    policyVersion: CANCELLATION_POLICY_VERSION,
    customerTier: 'MEMBER',
    minTierHours: 4,
    now,
  });
  assert.equal(memberEval.refundRate, 50);
  assert.equal(memberEval.expectedRefundAmount, 100000);

  const walkInEval = evaluateCancellationPolicy(itemsAt5h, 200000, {
    policyVersion: CANCELLATION_POLICY_VERSION,
    customerTier: 'WALK_IN',
    minTierHours: 6,
    now,
  });
  assert.equal(walkInEval.refundRate, 0);
  assert.equal(walkInEval.expectedRefundAmount, 0);

  // Nhóm cũ 2026-v1-group: đúng 24h -> 50%, 12h -> 50%, 11.5h -> 0%, 24.5h -> 100%
  const legacyGroupAt24h = evaluateCancellationPolicy(
    [{ date: '2026-12-02', startMin: 8 * 60 }],
    200000,
    { policyVersion: LEGACY_GROUP_POLICY_VERSION, now }
  );
  assert.equal(legacyGroupAt24h.refundRate, 50);

  const legacyGroupAt25h = evaluateCancellationPolicy(
    [{ date: '2026-12-02', startMin: 9 * 60 }],
    200000,
    { policyVersion: LEGACY_GROUP_POLICY_VERSION, now }
  );
  assert.equal(legacyGroupAt25h.refundRate, 100);

  // Chuyển đơn cũ sang nhóm sau triển khai vẫn kế thừa 2026-v1-group
  const legacyBookingDb = fixture({
    amounts: [],
    shares: null,
    status: 'PENDING_PAYMENT',
    paymentStatus: 'PENDING',
    policyVersion: '2026-v1',
  });
  await createGroup(legacyBookingDb, 'customer', { bookingCode: 'DATSAN123', count: 2 });
  assert.equal(legacyBookingDb.state.group.policyVersion, '2026-v1-group');

  // Chuyển đơn mới sang nhóm nhận 2026-v2
  const newBookingDb = fixture({
    amounts: [],
    shares: null,
    status: 'PENDING_PAYMENT',
    paymentStatus: 'PENDING',
    policyVersion: '2026-v2',
  });
  await createGroup(newBookingDb, 'customer', { bookingCode: 'DATSAN123', count: 2 });
  assert.equal(newBookingDb.state.group.policyVersion, '2026-v2');
  const resolved = resolveEffectivePolicyContext(newBookingDb.state.booking, newBookingDb.state.group);
  assert.equal(resolved.policyVersion, '2026-v2');
});

test('2.3 Nhóm thu một phần chủ động hủy (100% qua duyệt) vs Nhóm hết hạn (idempotent) & phân quyền người nhận hoàn', async () => {
  // A. Trưởng nhóm hủy nhóm PENDING_PAYMENT đã thu một phần 200k/400k -> hoàn 100% qua quy trình duyệt
  const partialGroupDb = fixture({
    total: 400000,
    amounts: [200000],
    status: 'PENDING_PAYMENT',
    paymentStatus: 'PARTIALLY_PAID',
    shares: [
      { amount: 200000, paymentId: 'p0', userId: 'customer' },
      { amount: 200000, paymentId: null, userId: 'member-2' },
    ],
    groupPolicyVersion: '2026-v2',
    policyVersion: '2026-v2',
    cancelBeforeHours: 4,
  });
  const cancelRes = await groupAction(partialGroupDb, 'customer', 'invite', {
    action: 'CANCEL',
    reason: 'Nhóm không đủ người tham gia',
  });
  assert.equal(cancelRes.requiresApproval, true);
  assert.equal(cancelRes.expectedRefundRate, 100);
  assert.equal(cancelRes.expectedRefundAmount, 200000);
  assert.equal(partialGroupDb.state.booking.status, 'CANCELLED');
  assert.equal(partialGroupDb.state.booking.cancelApprovedAt, null);
  assert.equal(partialGroupDb.state.intents[0].status, 'CLOSED');
  assert.ok(partialGroupDb.state.group.closedAt);
  assert.equal(partialGroupDb.state.refunds.length, 0);

  await approveBookingCancellation(partialGroupDb, actors.owner, 'b', 200000, 'Duyệt hoàn nhóm chưa xác nhận');
  assert.equal(partialGroupDb.state.booking.paymentStatus, 'REFUND_PENDING');
  assert.equal(partialGroupDb.state.refunds.length, 1);
  assert.equal(partialGroupDb.state.refunds[0].amount, 200000);

  // B. Nhóm hết hạn + recover khi trạng thái đã thành EXPIRED trước đó: không bỏ sót hoàn tiền và idempotent
  const expiringDb = fixture({
    total: 400000,
    amounts: [200000],
    status: 'PENDING_PAYMENT',
    paymentStatus: 'PARTIALLY_PAID',
    shares: [
      { amount: 200000, paymentId: 'p0', userId: 'member-2' }, // Member 2 được leader trả thay
      { amount: 200000, paymentId: null, userId: null },
    ],
  });
  expiringDb.state.booking.expiresAt = new Date(Date.now() - 60000);
  expiringDb.state.payments[0].rawPayload = { initiatedBy: 'customer', groupIntentId: 'intent' };
  expiringDb.state.intents[0].status = 'PAID';
  expiringDb.state.intents[0].payerId = 'customer';
  expiringDb.state.users.push({ id: 'member-2', name: 'Thành viên 2', role: 'CUSTOMER', status: 'ACTIVE', emailVerified: null });

  const cleanup1 = await cleanupExpiredBookings(expiringDb);
  assert.equal(cleanup1.expiredGroupBookingsCount, 1);
  assert.equal(expiringDb.state.booking.status, 'EXPIRED');
  assert.equal(expiringDb.state.refunds.length, 1);
  assert.equal(expiringDb.state.refunds[0].amount, 200000);

  // Gọi expireGroups tiếp -> hoàn toàn idempotent
  const cleanup2 = await expireGroups(expiringDb);
  assert.equal(cleanup2, 0);
  assert.equal(expiringDb.state.refunds.length, 1);

  // C. Check scope hoàn tiền trên getGroupView: member-2 được leader trả thay không nhìn thấy refund của leader
  const memberView = await getGroupView(expiringDb, 'member-2', 'invite');
  assert.equal(memberView.refunds.length, 0);
  const leaderView = await getGroupView(expiringDb, 'customer', 'invite');
  assert.equal(leaderView.refunds.length, 1);
  assert.equal(leaderView.refunds[0].isMine, true);
});

test('2.4 Cron tự duyệt sau 24h là idempotent và đưa hồ sơ thiếu snapshot vào hàng đợi đối soát', async () => {
  const db = fixture({ total: 200000, amounts: [200000] });
  const now = new Date('2026-12-01T10:00:00+07:00');
  setSlotHoursBefore(db, now, 30);

  await requestBookingCancellation(db, actors.customer, 'b', 'Khách bận việc cá nhân', now);
  assert.equal(db.state.booking.cancelApprovedAt, null);

  // Chưa đủ 24h -> chưa tự duyệt
  const before24h = await autoApproveOverdueCancellations(db, new Date(now.getTime() + 23 * 3600000));
  assert.equal(before24h.autoApprovedCount, 0);
  assert.equal(db.state.booking.cancelApprovedAt, null);

  // Sau 25h -> tự duyệt đúng số tiền đã chốt (200k)
  const after25h = await autoApproveOverdueCancellations(db, new Date(now.getTime() + 25 * 3600000));
  assert.equal(after25h.autoApprovedCount, 1);
  assert.equal(db.state.booking.paymentStatus, 'REFUND_PENDING');
  assert.equal(db.state.refunds[0].amount, 200000);

  // Chạy lặp lại -> không tạo hoàn trùng
  const repeat = await autoApproveOverdueCancellations(db, new Date(now.getTime() + 26 * 3600000));
  assert.equal(repeat.autoApprovedCount, 0);
  assert.equal(db.state.refunds.length, 1);

  // Ca thiếu snapshot -> đưa vào reconciliationRequired, không tự đoán
  const brokenDb = fixture({ total: 200000, amounts: [200000] });
  brokenDb.state.booking.status = 'CANCELLED';
  brokenDb.state.booking.cancelRequestedAt = new Date(now.getTime() - 25 * 3600000);
  brokenDb.state.booking.cancelExpectedAmount = null;
  brokenDb.state.booking.cancelExpectedRate = null;
  const flaggedRes = await autoApproveOverdueCancellations(brokenDb, now);
  assert.equal(flaggedRes.flaggedReconciliationCount, 1);
  assert.equal(brokenDb.state.booking.reconciliationRequired, true);
  assert.equal(brokenDb.state.refunds.length, 0);
});

test('2.5 Khách tự hủy riêng HLV (ví dụ 400k = 200k sân + 200k HLV): giữ sân, tách phí hủy HLV và không hoàn lại khi hủy sân sau', async () => {
  const now = new Date('2026-12-01T10:00:00+07:00');

  // Chỉ áp dụng cho đơn đã xác nhận và thanh toán đủ
  const unpaid = fixture({ status: 'PENDING_PAYMENT', paymentStatus: 'PARTIALLY_PAID', amounts: [100000], total: 400000, fee: 200000 });
  await assert.rejects(
    cancelCoachBookingByCustomer(unpaid, 'customer', 'DATSAN123', 'Hủy riêng HLV khi chưa trả đủ'),
    { status: 409 }
  );

  // Đơn 400k = 200k sân + 200k HLV, khách tự hủy HLV trước 12h (50%)
  const db = fixture({ total: 400000, fee: 200000, amounts: [400000], policyVersion: '2026-v2', cancelBeforeHours: 4 });
  setSlotHoursBefore(db, now, 12);

  // Fake clock cho evaluateCustomerCoachCancellation qua Date hoặc setSlotHoursBefore relative với Date.now()
  const livePlayTs = Date.now() + 12 * 3600000;
  const liveVn = new Date(livePlayTs + 7 * 3600000);
  db.state.items[0].date = new Date(`${liveVn.toISOString().slice(0, 10)}T00:00:00.000Z`);
  db.state.items[0].startMin = liveVn.getUTCHours() * 60 + liveVn.getUTCMinutes();
  db.state.items[0].endMin = db.state.items[0].startMin + 60;
  db.state.coaches[0].startsAt = new Date(livePlayTs);
  db.state.coaches[0].endsAt = new Date(livePlayTs + 3600000);

  const preview = await previewCustomerCoachCancellation(db, 'customer', 'DATSAN123');
  assert.equal(preview.canCancel, true);
  assert.equal(preview.refundRate, 50);
  assert.equal(preview.expectedRefundAmount, 100000);
  assert.equal(preview.forfeitedFee, 100000);

  const coachCancelRes = await cancelCoachBookingByCustomer(db, 'customer', 'DATSAN123', 'Khách đổi kế hoạch chỉ giữ sân');
  assert.equal(coachCancelRes.refundAmount, 100000);
  assert.equal(coachCancelRes.forfeitedFee, 100000);
  assert.equal(coachCancelRes.courtKept, true);
  assert.equal(db.state.booking.status, 'CONFIRMED');
  assert.equal(db.state.booking.paymentStatus, 'PAID');
  assert.equal(db.state.booking.total, 300000);
  assert.equal(db.state.coaches[0].status, 'CANCELLED');
  assert.equal(db.state.coaches[0].cancelledBy, 'CUSTOMER');
  assert.equal(db.state.coaches[0].forfeitedFee, 100000);
  assert.ok(db.state.priceLines.some((l) => l.type === 'COACH_CANCEL_FEE' && l.amount === 100000));
  assert.equal(db.state.refunds[0].amount, 100000);

  // Kiểm tra sổ hoàn tiền: courtAvailable phải là 200k, KHÔNG PHẢI 300k!
  const ledgerAfterCoach = await serializable(db, (tx) => refundLedger(tx, 'b'));
  assert.equal(ledgerAfterCoach.available, 300000);
  assert.equal(ledgerAfterCoach.forfeitedCoachFee, 100000);
  assert.equal(ledgerAfterCoach.courtAvailable, 200000);

  // Khách sau đó hủy sân ở mốc 50% (12h) -> chỉ được 50% của 200k = 100k!
  const courtCancelDb = structuredClone(db.state);
  await requestBookingCancellation(db, actors.customer, 'b', 'Khách hủy tiếp phần sân');
  assert.equal(db.state.booking.cancelExpectedRate, 50);
  assert.equal(db.state.booking.cancelExpectedAmount, 100000);
  await approveBookingCancellation(db, actors.owner, 'b', 100000, 'Duyệt hoàn 50% tiền sân');
  assert.equal(db.state.refunds[0].amount, 200000); // 100k HLV + 100k sân (phí hủy HLV 100k + phí hủy sân 100k giữ lại)

  // Chủ sân hủy trực tiếp (VENUE_FAULT) sau khi khách đã tự hủy HLV 50%: hoàn tối đa 200k tiền sân, không đụng vào 100k forfeitedFee
  const ownerFaultDb = fixture({ total: 400000, fee: 200000, amounts: [400000] });
  const ts12 = Date.now() + 12 * 3600000;
  ownerFaultDb.state.coaches[0].startsAt = new Date(ts12);
  ownerFaultDb.state.coaches[0].endsAt = new Date(ts12 + 3600000);
  await cancelCoachBookingByCustomer(ownerFaultDb, 'customer', 'DATSAN123', 'Hủy HLV trước 12h');
  await performAdminAction(ownerFaultDb, 'owner', {
    action: 'CANCEL',
    id: 'b',
    reason: 'Sân bảo trì khẩn cấp',
    cancelOrigin: 'VENUE_FAULT',
  });
  assert.equal(ownerFaultDb.state.refunds[0].amount, 300000); // 100k HLV + 200k sân (giữ lại đúng 100k forfeitedFee)

  // Sự cố 100% sau khi khách đã tự hủy HLV 50% + phân quyền OWNER
  const incidentDb = fixture({
    total: 400000,
    fee: 200000,
    amounts: [400000],
    forceMajeurePolicy: { HEAVY_RAIN: 100 },
  });
  incidentDb.state.coaches[0].startsAt = new Date(ts12);
  incidentDb.state.coaches[0].endsAt = new Date(ts12 + 3600000);
  await cancelCoachBookingByCustomer(incidentDb, 'customer', 'DATSAN123', 'Hủy HLV trước 12h');
  incidentDb.state.incidentRequests.push({
    id: 'inc-1',
    bookingId: 'b',
    incidentType: 'HEAVY_RAIN',
    requestType: 'REFUND',
    description: 'Mưa ngập sân không thể thi đấu',
    status: 'PENDING',
  });
  await assert.rejects(
    confirmBookingIncident(incidentDb, {
      incidentId: 'inc-1',
      actorId: 'other-owner',
      action: 'APPROVE',
      adminNote: 'Chủ sân khác cố duyệt',
    }),
    { status: 403 }
  );
  const incRes = await confirmBookingIncident(incidentDb, {
    incidentId: 'inc-1',
    actorId: 'owner',
    action: 'APPROVE',
    adminNote: 'Xác nhận mưa lớn tại cơ sở',
  });
  assert.equal(incRes.refundAmount, 200000);
  assert.equal(incidentDb.state.refunds[0].amount, 300000); // 100k HLV + 200k sân
});

test('2.5b Khách hủy riêng HLV dưới 6 giờ (hoàn 0%) vẫn thành công để giải phóng lịch HLV', async () => {
  const db = fixture({ total: 400000, fee: 200000, amounts: [400000] });
  const ts3 = Date.now() + 3 * 3600000;
  db.state.coaches[0].startsAt = new Date(ts3);
  db.state.coaches[0].endsAt = new Date(ts3 + 3600000);
  const res = await cancelCoachBookingByCustomer(db, 'customer', 'DATSAN123', 'Khách báo hủy sát giờ để HLV nghỉ');
  assert.equal(res.refundRate, 0);
  assert.equal(res.refundAmount, 0);
  assert.equal(res.forfeitedFee, 200000);
  assert.equal(res.courtKept, true);
  assert.equal(db.state.booking.status, 'CONFIRMED');
  assert.equal(db.state.coaches[0].status, 'CANCELLED');
  assert.equal(db.state.refunds.length, 0);
  const ledger = await serializable(db, (tx) => refundLedger(tx, 'b'));
  assert.equal(ledger.forfeitedCoachFee, 200000);
  assert.equal(ledger.courtAvailable, 200000);
});

test('2.6 Tiền chuyển muộn SePay (REVIEW_EXPIRED / REVIEW_GROUP_CLOSED): tách khỏi doanh thu, chống ghi trùng và chi trả an toàn', async () => {
  const db = fixture({
    total: 400000,
    amounts: [],
    status: 'PENDING_PAYMENT',
    paymentStatus: 'PENDING',
  });
  db.state.booking.expiresAt = new Date(Date.now() - 60000);
  db.state.receipts.push({
    transactionId: '999001',
    bookingCode: 'DATSAN123',
    result: 'REVIEW_EXPIRED',
    receivedAt: new Date(),
    payload: {
      id: 999001,
      transferType: 'in',
      transferAmount: 200000,
      accountNumber: '123456',
      gateway: 'TestBank',
      content: 'DATSAN123 chuyen muon',
    },
  });

  process.env.BANK_BIN = '970415';
  process.env.BANK_ACCOUNT_NO = '123456';
  process.env.BANK_ACCOUNT_NAME = 'TEST';
  process.env.SEPAY_BANK_GATEWAY = 'TestBank';
  process.env.SEPAY_SUB_ACCOUNT = '';
  process.env.SEPAY_WEBHOOK_SECRET = 'test-sepay-secret-123456';

  await performAdminAction(db, 'admin-1', {
    action: 'RECORD_LATE_PAYMENT_REFUND',
    id: '999001',
    reason: 'Đã đối soát sao kê nhận 200k sau khi hết hạn giữ chỗ',
  });

  // 1. Booking được chuyển EXPIRED và Payment nằm ở REFUND_PENDING (không dùng PAID)
  assert.equal(db.state.booking.status, 'EXPIRED');
  assert.equal(db.state.booking.paymentStatus, 'REFUND_PENDING');
  assert.equal(db.state.payments.length, 1);
  assert.equal(db.state.payments[0].txnRef, 'LATE-SEPAY-999001');
  assert.equal(db.state.payments[0].status, 'REFUND_PENDING');
  assert.equal(db.state.refunds.length, 1);
  assert.equal(db.state.refunds[0].amount, 200000);
  assert.equal(db.state.refunds[0].status, 'PENDING');
  assert.equal(db.state.receipts[0].result, 'REFUND_RECORDED_LATE');

  // 2. Gửi lại cùng transactionId -> bị chặn 409
  await assert.rejects(
    performAdminAction(db, 'admin-1', {
      action: 'RECORD_LATE_PAYMENT_REFUND',
      id: '999001',
      reason: 'Ghi nhận lại giao dịch muộn',
    }),
    { status: 409 }
  );

  // 3. Chi trả một phần giữ Payment ở REFUND_PENDING; chi nốt phần còn lại chuyển REFUNDED
  const lateRefundId = db.state.refunds[0].id;
  await recordManualRefund(db, actors.owner, 'b', 100000, 'Chuyển hoàn đợt 1', lateRefundId, 'LATE-PAY-1');
  assert.equal(db.state.payments[0].status, 'REFUND_PENDING');
  assert.equal(db.state.booking.paymentStatus, 'REFUND_PENDING');

  await recordManualRefund(db, actors.owner, 'b', 100000, 'Chuyển hoàn đợt 2', lateRefundId, 'LATE-PAY-2');
  assert.equal(db.state.payments[0].status, 'REFUNDED');
  assert.equal(db.state.booking.paymentStatus, 'REFUNDED');
});

test('2.3b Khôi phục đồng thời khi nhóm đã EXPIRED ở DB nhưng chưa closeGroup (SQL / cleanup / expireGroups)', async () => {
  const db = fixture({
    total: 400000,
    amounts: [200000],
    status: 'EXPIRED',
    paymentStatus: 'PARTIALLY_PAID',
    shares: [
      { amount: 200000, paymentId: 'p0', userId: 'customer' },
      { amount: 200000, paymentId: null, userId: null },
    ],
  });
  db.state.booking.expiresAt = new Date(Date.now() - 120000);
  db.state.group.closedAt = null;

  const [resA, resB] = await Promise.allSettled([
    cleanupExpiredBookings(db),
    expireGroups(db),
  ]);
  assert.equal(resA.status, 'fulfilled');
  assert.equal(resB.status, 'fulfilled');
  assert.ok(db.state.group.closedAt);
  assert.equal(db.state.refunds.length, 1);
  assert.equal(db.state.refunds[0].amount, 200000);
});

test('2.4b Cạnh tranh giữa duyệt tay của chủ sân và cron tự duyệt 24h chỉ tạo một nghĩa vụ hoàn', async () => {
  const db = fixture({ total: 200000, amounts: [200000] });
  const now = new Date('2026-12-01T10:00:00+07:00');
  setSlotHoursBefore(db, now, 30);
  await requestBookingCancellation(db, actors.customer, 'b', 'Khách bận đột xuất', now);

  const overdueNow = new Date(now.getTime() + 25 * 3600000);
  const [manualRes, cronRes] = await Promise.allSettled([
    approveBookingCancellation(db, actors.owner, 'b', 200000, 'Chủ sân duyệt tay', false, undefined, overdueNow),
    autoApproveOverdueCancellations(db, overdueNow),
  ]);
  assert.equal(manualRes.status, 'fulfilled');
  assert.equal(cronRes.status, 'fulfilled');
  assert.equal(cronRes.value.autoApprovedCount, 0);
  assert.equal(db.state.refunds.length, 1);
  assert.equal(db.state.refunds[0].amount, 200000);
});

test('2.6b Tiền chuyển muộn trên đơn đã CONFIRMED/PAID không đè vào quota hoàn đơn và giữ hiệu lực sân', async () => {
  const db = fixture({ total: 200000, amounts: [200000], status: 'CONFIRMED', paymentStatus: 'PAID' });
  db.state.receipts.push({
    transactionId: '888002',
    bookingCode: 'DATSAN123',
    result: 'REVIEW_BOOKING_NOT_PENDING',
    receivedAt: new Date(),
    payload: {
      id: 888002,
      transferType: 'in',
      transferAmount: 200000,
      accountNumber: '123456',
      gateway: 'TestBank',
      content: 'DATSAN123 chuyen trung',
    },
  });
  process.env.BANK_BIN = '970415';
  process.env.BANK_ACCOUNT_NO = '123456';
  process.env.BANK_ACCOUNT_NAME = 'TEST';
  process.env.SEPAY_BANK_GATEWAY = 'TestBank';
  process.env.SEPAY_SUB_ACCOUNT = '';
  process.env.SEPAY_WEBHOOK_SECRET = 'test-sepay-secret-123456';

  await performAdminAction(db, 'admin-1', {
    action: 'RECORD_LATE_PAYMENT_REFUND',
    id: '888002',
    reason: 'Khách chuyển khoản đúp lần 2 sau khi đơn đã xác nhận',
  });
  assert.equal(db.state.booking.status, 'CONFIRMED');
  assert.equal(db.state.booking.paymentStatus, 'PAID');
  assert.equal(db.state.payments[1].status, 'REFUND_PENDING');

  const ledger = await serializable(db, (tx) => refundLedger(tx, 'b'));
  assert.equal(ledger.bookingReceived, 200000);
  assert.equal(ledger.lateReceived, 200000);
  assert.equal(ledger.courtAvailable, 200000);

  // reserveRefund cho hủy sân chỉ được lấy tối đa 200k của giao dịch gốc, không được đụng vào LATE-SEPAY
  await assert.rejects(
    serializable(db, (tx) => reserveRefund(tx, 'b', 200001, 'Vượt tiền gốc')),
    { status: 409 }
  );
});
