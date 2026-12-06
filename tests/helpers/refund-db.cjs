// Stateful transaction fixture: commit on success, rollback on failure, serialize writers.
// This tests service invariants; it does not replace PostgreSQL concurrency verification.
const fs = require('node:fs');
const ts = require('typescript');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true } }).outputText, filename);
const actors = {
  admin: { id: 'admin-1', name: 'Quản trị viên', role: 'ADMIN', status: 'ACTIVE', emailVerified: new Date('2026-01-01T00:00:00Z') },
  owner: { id: 'owner', name: 'Chủ sân', role: 'OWNER', status: 'ACTIVE', emailVerified: new Date('2026-01-01T00:00:00Z') },
  staff: { id: 'staff', name: 'Nhân viên', role: 'STAFF', status: 'ACTIVE', emailVerified: new Date('2026-01-01T00:00:00Z') },
  customer: { id: 'customer', name: 'Khách', role: 'CUSTOMER', status: 'ACTIVE', emailVerified: null },
  coach: { id: 'coach-user', name: 'HLV', role: 'CUSTOMER', status: 'ACTIVE', emailVerified: new Date('2026-01-01T00:00:00Z') },
};
function fixture({
  total = 400000,
  fee = 200000,
  amounts = [400000],
  shares = null,
  status = 'CONFIRMED',
  paymentStatus = 'PAID',
  refunds = [],
  payments,
  failAudit = false,
  policyVersion = '2026-v1',
  groupPolicyVersion = '2026-v1-group',
  customerTier = 'WALK_IN',
  refundTierCutoffHours = 6,
  cancelBeforeHours = 6,
  forceMajeurePolicy = null,
  customerEmailVerified = null,
} = {}) {
  const initialPayments = payments || amounts.map((amount, i) => ({ id: `p${i}`, bookingId: 'b', amount, status: 'PAID', txnRef: `RECEIPT-${i}`, provider: i % 2 ? 'CASH' : 'BANK_TRANSFER', paidAt: new Date(), rawPayload: null }));
  let state = {
    booking: {
      id: 'b',
      code: 'DATSAN123',
      venueId: 'v',
      userId: 'customer',
      customerName: 'Khách',
      total,
      subtotal: total,
      paymentStatus,
      status,
      policyVersion,
      customerTier,
      refundTierCutoffHours,
      cancelOrigin: null,
      cancelRequestedAt: null,
      cancelApprovedAt: null,
      cancelReason: null,
      cancelExpectedRate: null,
      cancelExpectedAmount: null,
      cancelNonRefundable: null,
      cancelPolicyVersion: null,
      cancelCalculation: null,
      cancelFirstSlotStartsAt: null,
      reconciliationRequired: false,
      reconciliationNote: null,
      refundAmountApproved: null,
      refundCompletedAt: null,
      refundCompletedById: null,
      expiresAt: new Date(Date.now() + 3600000),
      voucherId: null,
    },
    venue: { id: 'v', name: 'Sân Test', ownerId: 'owner', status: 'ACTIVE', paymentMode: 'AT_VENUE', cancelBeforeHours, forceMajeurePolicy },
    items: [{ id: 'item', bookingId: 'b', status: status === 'PENDING_PAYMENT' ? 'HELD' : 'CONFIRMED', date: new Date(Date.now() + 3 * 86400000), startMin: 600, endMin: 660, court: { id: 'court-1', name: 'Sân 1' } }],
    coaches: [{
      id: 'cb',
      coachId: 'coach',
      fee,
      status: 'CONFIRMED',
      bookingItemId: 'item',
      startsAt: new Date(Date.now() + 3 * 86400000),
      endsAt: new Date(Date.now() + 3 * 86400000 + 3600000),
      forfeitedFee: 0,
      cancelledBy: null,
      cancelPolicyRate: null,
      refundAmount: 0,
      cancelCalculation: null,
    }],
    users: Object.values(actors).map((a) => a.id === 'customer' ? { ...a, emailVerified: customerEmailVerified } : { ...a }),
    voucherUsages: [], voucherUsedCount: 0, receipts: [], payments: initialPayments, refunds: structuredClone(refunds), disbursements: [], audits: [], notifications: [],
    priceLines: [{ id: 'line', bookingId: 'b', type: 'COACH', beneficiaryId: 'coach', amount: fee }],
    group: shares ? { id: 'g', bookingId: 'b', inviteToken: 'invite', closedAt: null, policyVersion: groupPolicyVersion } : null,
    shares: shares ? shares.map((s, i) => ({ id: `s${i}`, position: i + 1, cashRequested: false, cashApprovedAt: null, currentIntentId: 'intent', user: null, ...s })) : [],
    intents: [{ id: 'intent', groupId: 'g', code: 'GP' + 'A'.repeat(24), payerId: 'customer', amount: total, shareIds: shares ? shares.map((_, i) => `s${i}`) : [], status: 'OPEN', bank: { BANK_BIN: '970415', BANK_ACCOUNT_NO: '123456', BANK_ACCOUNT_NAME: 'TEST', SEPAY_BANK_GATEWAY: 'TestBank' } }],
    offers: [{ id: 'offer', bookingId: 'b', state: 'RESERVED', expiresAt: new Date() }],
    rescheduleHistories: [],
    transferHistories: [],
    incidentRequests: [],
    courtBlocks: [],
  };
  const compareVal = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() - new Date(b).getTime() : a - b);
  const client = (s) => {
    const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => {
      if (key === 'OR' && Array.isArray(value)) return value.some((sub) => matches(row, sub));
      if (key === 'bookingItem' && value && typeof value === 'object') {
        if (!row.bookingItemId) return value.bookingId ? s.booking.id === value.bookingId : true;
        const item = s.items.find((i) => i.id === row.bookingItemId);
        return item ? matches(item, value) : false;
      }
      if (key === 'payment' && value && typeof value === 'object') {
        const p = s.payments.find((pay) => pay.id === row.paymentId);
        return p ? matches(p, value) : false;
      }
      if (key === 'group') {
        if (value === null) return !s.group;
        if (value && typeof value === 'object' && 'is' in value) {
          if (value.is === null) return !s.group;
          return s.group ? matches(s.group, value.is) : false;
        }
        if (value && typeof value === 'object') return s.group ? matches(s.group, value) : false;
        return true;
      }
      if (['venue'].includes(key)) return true;
      if (value instanceof Date) {
        return row[key] != null && new Date(row[key]).getTime() === value.getTime();
      }
      if (value && typeof value === 'object') {
        if ('in' in value) return value.in.includes(row[key]);
        if ('notIn' in value) return !value.notIn.includes(row[key]);
        if ('not' in value) return row[key] !== value.not;
        if ('lte' in value) return row[key] != null && compareVal(row[key], value.lte) <= 0;
        if ('lt' in value) return row[key] != null && compareVal(row[key], value.lt) < 0;
        if ('gte' in value) return row[key] != null && compareVal(row[key], value.gte) >= 0;
        if ('gt' in value) return row[key] != null && compareVal(row[key], value.gt) > 0;
        if ('startsWith' in value) return String(row[key] || '').startsWith(value.startsWith);
        return true;
      }
      return row[key] === value;
    });
    const model = (rows, defaults = {}) => ({
      findMany: async ({ where } = {}) => structuredClone(rows.filter((r) => matches(r, where))),
      findUnique: async ({ where }) => structuredClone(rows.find((r) => matches(r, where)) || null),
      findFirst: async ({ where }) => structuredClone(rows.find((r) => matches(r, where)) || null),
      create: async ({ data }) => { const row = { id: `id-${rows.length}`, ...defaults, ...data }; rows.push(row); return structuredClone(row); },
      update: async ({ where, data }) => { const row = rows.find((r) => matches(r, where)); if (!row) throw new Error('Fixture row missing'); Object.assign(row, data); return structuredClone(row); },
      updateMany: async ({ where, data }) => { const found = rows.filter((r) => matches(r, where)); found.forEach((r) => Object.assign(r, data)); return { count: found.length }; },
      count: async ({ where } = {}) => rows.filter((r) => matches(r, where)).length,
      deleteMany: async ({ where }) => { let count = 0; for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], where)) { rows.splice(i, 1); count++; } return { count }; },
    });
    const bookingWithRelations = () => structuredClone({
      ...s.booking,
      venue: s.venue,
      items: s.items.map((item) => {
        const cb = s.coaches.find((c) => c.bookingItemId === item.id);
        return {
          ...item,
          coachBooking: cb
            ? { ...cb, coach: { id: cb.coachId, userId: 'coach-user', user: { name: 'HLV' } } }
            : null,
        };
      }),
      payments: s.payments,
      group: s.group,
    });
    const groupWithRelations = () => s.group ? structuredClone({ ...s.group, booking: bookingWithRelations(), shares: s.shares, intents: s.intents }) : null;
    const tx = {
      user: {
        findUnique: async ({ where }) => {
          const found = s.users.find((a) => (!where.id || a.id === where.id) && (!where.email || a.email === where.email));
          return found ? structuredClone(found) : null;
        },
      },
      venue: { findUnique: async () => structuredClone(s.venue), findFirst: async ({ where }) => (!where?.ownerId || where.ownerId === s.venue.ownerId) && (!where?.id || where.id === s.venue.id) ? structuredClone(s.venue) : null },
      venueStaff: { findMany: async () => [], findFirst: async ({ where }) => where.userId === 'staff' ? { isActive: true } : null },
      staffShift: { findFirst: async () => ({ id: 'shift' }) },
      coachProfile: { findUnique: async ({ where }) => where.userId === 'coach-user' ? { id: 'coach', userId: 'coach-user' } : null },
      booking: {
        ...model([s.booking]),
        findMany: async ({ where } = {}) => matches(s.booking, where) ? [bookingWithRelations()] : [],
        findUnique: async ({ where }) => (!where || matches(s.booking, where)) ? bookingWithRelations() : null,
        findFirst: async ({ where }) => (!where || matches(s.booking, where)) ? bookingWithRelations() : null,
        findUniqueOrThrow: async ({ where } = {}) => {
          if (where && !matches(s.booking, where)) throw new Error('Booking missing');
          return bookingWithRelations();
        },
      },
      bookingItem: model(s.items),
      coachBooking: {
        ...model(s.coaches),
        findUnique: async ({ where }) => {
          const row = s.coaches.find((r) => matches(r, where));
          return row ? structuredClone({ ...row, bookingItem: { ...s.items[0], booking: bookingWithRelations() } }) : null;
        },
      },
      bookingGroup: {
        ...model(s.group ? [s.group] : []),
        create: async ({ data }) => {
          const { shares, ...rest } = data;
          const row = { id: 'g', closedAt: null, ...rest };
          s.group = row;
          if (shares?.create && Array.isArray(shares.create)) {
            shares.create.forEach((sh, i) => s.shares.push({ id: `s${i}`, cashRequested: false, cashApprovedAt: null, currentIntentId: null, user: null, ...sh }));
          }
          return groupWithRelations();
        },
        findMany: async ({ where } = {}) => s.group && matches(s.group, where) ? [groupWithRelations()] : [],
        findUnique: async ({ where } = {}) => s.group && (!where || matches(s.group, where)) ? groupWithRelations() : null,
        findUniqueOrThrow: async ({ where } = {}) => {
          if (!s.group || (where && !matches(s.group, where))) throw new Error('Group missing');
          return groupWithRelations();
        },
      },
      voucherUsage: { ...model(s.voucherUsages), findUnique: async ({ where }) => s.voucherUsages.find((r) => r.voucherId === where.voucherId_bookingId.voucherId && r.bookingId === where.voucherId_bookingId.bookingId) || null },
      voucher: { update: async ({ data }) => { s.voucherUsedCount += data.usedCount.increment; return {}; } },
      bookingPriceLine: model(s.priceLines),
      groupShare: model(s.shares),
      groupPaymentIntent: model(s.intents),
      offerUsage: model(s.offers),
      sepayReceipt: model(s.receipts),
      payment: {
        ...model(s.payments),
        findMany: async ({ where } = {}) => structuredClone(s.payments.filter((p) => matches(p, where)).map((p) => ({
          ...p,
          groupRefund: s.refunds.filter((r) => r.paymentId === p.id).map((r) => ({ ...r, disbursements: s.disbursements.filter((d) => d.refundId === r.id) }))[0] || null,
        }))),
      },
      groupRefund: {
        ...model(s.refunds, { completedAmount: 0, status: 'PENDING', completedAt: null }),
        findMany: async ({ where } = {}) =>
          structuredClone(
            s.refunds
              .filter((r) => matches(r, where))
              .map((r) => ({
                ...r,
                payment: s.payments.find((p) => p.id === r.paymentId) || null,
              }))
          ),
      },
      refundDisbursement: model(s.disbursements),
      notification: model(s.notifications),
      bookingRescheduleHistory: model(s.rescheduleHistories),
      bookingTransferHistory: model(s.transferHistories),
      bookingIncidentRequest: {
        ...model(s.incidentRequests),
        findUnique: async ({ where }) => {
          const row = s.incidentRequests.find((r) => matches(r, where));
          return row ? structuredClone({ ...row, booking: bookingWithRelations() }) : null;
        },
      },
      courtBlock: model(s.courtBlocks),
      adminAudit: { ...model(s.audits), create: async ({ data }) => { if (failAudit) throw new Error('audit unavailable'); s.audits.push(data); return data; } },
    };
    return tx;
  };
  let queue = Promise.resolve();
  const db = {
    get state() { return state; },
    tx() { return client(state); },
    get booking() { return client(state).booking; },
    get bookingGroup() { return client(state).bookingGroup; },
    get payment() { return client(state).payment; },
    get coachBooking() { return client(state).coachBooking; },
    get user() { return client(state).user; },
    get venue() { return client(state).venue; },
    $transaction(work, options) {
      if (options?.isolationLevel !== 'Serializable') throw new Error('Expected Serializable transaction');
      const task = queue.then(async () => { const copy = structuredClone(state); const result = await work(client(copy)); state = copy; return result; });
      queue = task.catch(() => {});
      return task;
    },
  };
  return db;
}
module.exports = { fixture, actors };
