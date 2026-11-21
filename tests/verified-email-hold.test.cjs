const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');
const { test } = require('node:test');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText, filename);
const { createReservation } = require('../src/services/reservation.service.ts');
const { getServerEnv } = require('../src/lib/env.ts');

function fixture({ verified = false, status = 'ACTIVE', previous = null } = {}) {
  const calls = { reads: 0, writes: 0, venue: 0 };
  const venue = { id: 'v', status: 'ACTIVE', openMin: 300, closeMin: 1320, advanceDays: 7,
    minBookingMin: 60, maxBookingMin: 240, courts: [{ id: 'c', name: 'Sân 1', status: 'ACTIVE' }],
    pricing: [{ daysOfWeek: [1,2,3,4,5,6,7], startMin: 300, endMin: 1320, walkInPrice: 100000 }] };
  const tx = {
    user: { findUnique: async () => { calls.reads++; return { status, emailVerified: verified ? new Date() : null }; } },
    venue: { findUnique: async () => { calls.venue++; return venue; } },
    courtBlock: { findFirst: async () => null }, bookingItem: { findFirst: async () => null },
    booking: { findUnique: async () => previous, count: async () => 0,
      create: async ({ data }) => { calls.writes++; return { id: 'booking', ...data }; } },
  };
  const db = { $transaction: async (work, options) => {
    assert.equal(options.isolationLevel, 'Serializable'); return work(tx);
  } };
  const input = { requestId: 'verified-hold-request', venueId: 'v',
    date: new Date(Date.now() + 3 * 86400000).toISOString().slice(0,10),
    customerName: 'Người kiểm thử', customerPhone: '0912345678', note: '',
    slots: [{ courtId: 'c', startMin: 600, endMin: 630 }, { courtId: 'c', startMin: 630, endMin: 660 }] };
  return { db, calls, input };
}
async function withFlag(value, work) {
  const before = process.env.REQUIRE_VERIFIED_EMAIL_FOR_HOLD;
  if (value === undefined) delete process.env.REQUIRE_VERIFIED_EMAIL_FOR_HOLD;
  else process.env.REQUIRE_VERIFIED_EMAIL_FOR_HOLD = value;
  try { await work(); } finally {
    if (before === undefined) delete process.env.REQUIRE_VERIFIED_EMAIL_FOR_HOLD;
    else process.env.REQUIRE_VERIFIED_EMAIL_FOR_HOLD = before;
  }
}
for (const flag of [undefined, 'false']) test(`hold: ${flag ?? 'unset'} keeps demo registration flow without verification query`, async () => {
  await withFlag(flag, async () => {
    const f = fixture(); await createReservation(f.db, 'u', f.input);
    assert.equal(f.calls.writes, 1); assert.equal(f.calls.reads, 0);
  });
});
test('hold: enabled rejects unverified/blocked accounts before venue reads or writes', async () => {
  await withFlag('true', async () => {
    for (const options of [{}, { verified: true, status: 'BLOCKED' }]) {
      const f = fixture(options);
      await assert.rejects(createReservation(f.db, 'u', f.input), e => e.status === 403 && /xác thực email/.test(e.message));
      assert.equal(f.calls.reads, 1); assert.equal(f.calls.venue, 0); assert.equal(f.calls.writes, 0);
    }
  });
});
test('hold: enabled allows verified accounts', async () => {
  await withFlag('true', async () => {
    const f = fixture({ verified: true }); await createReservation(f.db, 'u', f.input);
    assert.equal(f.calls.reads, 1); assert.equal(f.calls.writes, 1);
  });
});
test('hold: enabled keeps idempotent retries without creating or extending a hold', async () => {
  await withFlag('true', async () => {
    const previous = { id: 'old', userId: 'u', expiresAt: new Date() };
    const f = fixture({ previous }); assert.equal(await createReservation(f.db, 'u', f.input), previous);
    assert.equal(f.calls.reads, 0); assert.equal(f.calls.writes, 0);
    await assert.rejects(createReservation(f.db, 'another-user', f.input), e => e.status === 409);
  });
});
test('hold: env defaults to false and rejects misspelled flags', async () => {
  const before = process.env;
  process.env = { DATABASE_URL: 'postgresql://fake:fake@127.0.0.1:1/test', AUTH_SECRET: 'fake-validation-secret-with-more-than-32-characters' };
  try {
    await withFlag(undefined, async () => assert.equal(getServerEnv().REQUIRE_VERIFIED_EMAIL_FOR_HOLD, 'false'));
    await withFlag('TRUE', async () => {
      const log = console.error; console.error = () => {};
      try { assert.throws(() => getServerEnv(), /không hợp lệ/); } finally { console.error = log; }
    });
  } finally { process.env = before; }
});
