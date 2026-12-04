const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');
const { test } = require('node:test');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, filename);
const { MOCK_VENUES } = require('../src/data/venues.data.ts');
const { freeRanges } = require('../src/services/court-availability.service.ts');
const { overChatLimit } = require('../src/lib/chatbot/rate-limit.ts');
const { chatSystemPrompt } = require('../src/lib/chatbot/system-prompt.ts');

const venue = MOCK_VENUES[0];
const morning = new Date('2026-10-06T00:00:00+07:00');

test('freeRanges merges free slots and drops fully busy or past ones', () => {
  const all = freeRanges(venue, '2026-10-06', [], morning);
  const courts = venue.courts.filter(c => c.isActive).length;
  assert.ok(all.length > 0);
  assert.ok(all.every(r => r.freeCourts === courts));
  // Book every court 17:00–18:00: that hour disappears.
  const busy = venue.courts.map(c => ({ courtId: c.id, startMin: 1020, endMin: 1080 }));
  const ranges = freeRanges(venue, '2026-10-06', busy, morning);
  assert.ok(!ranges.some(r => r.from <= '17:00' && r.to > '17:00'));
  assert.ok(!ranges.some(r => r.from <= '17:30' && r.to > '17:30'));
  // One court busy: one fewer free court at 17:00.
  const one = freeRanges(venue, '2026-10-06', [busy[0]], morning).find(r => r.from <= '17:00' && r.to > '17:00');
  assert.equal(one.freeCourts, courts - 1);
  // Late evening: earlier slots are past.
  const late = freeRanges(venue, '2026-10-06', [], new Date('2026-10-06T21:00:00+07:00'));
  assert.ok(late.every(r => r.from >= '21:00'));
});

test('overChatLimit counts per minute and fails open without Redis', async () => {
  const store = new Map();
  const redis = { incr: async k => { store.set(k, (store.get(k) || 0) + 1); return store.get(k); }, expire: async () => 1 };
  const now = new Date('2026-10-06T10:00:00Z');
  const limits = { perMinute: 2, perDay: 100 };
  assert.equal(await overChatLimit(redis, 'ip:1', now, limits), false);
  assert.equal(await overChatLimit(redis, 'ip:1', now, limits), false);
  assert.equal(await overChatLimit(redis, 'ip:1', now, limits), true);
  assert.equal(await overChatLimit(redis, 'ip:2', now, limits), false);
  assert.equal(await overChatLimit(null, 'ip:1', now, limits), false);
  assert.equal(await overChatLimit({ incr: async () => { throw new Error('down'); }, expire: async () => 1 }, 'ip:1', now, limits), false);
});

test('system prompt carries refund rates from the cancellation policy and login state', () => {
  const guest = chatSystemPrompt(false, morning);
  assert.match(guest, /hoàn 100%/);
  assert.match(guest, /hoàn 50%/);
  assert.match(guest, /hoàn 0%/);
  assert.match(guest, /CHƯA đăng nhập/);
  assert.match(guest, /2026-10-06/);
  assert.doesNotMatch(chatSystemPrompt(true, morning), /CHƯA đăng nhập/);
});
