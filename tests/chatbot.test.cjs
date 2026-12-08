const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');
const { test } = require('node:test');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, filename);
const { MOCK_VENUES } = require('../src/data/venues.data.ts');
const { freeRanges } = require('../src/services/court-availability.service.ts');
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

function eveningAvailability(overrides = {}) {
  return {
    openMin: 1020, closeMin: 1140, advanceDays: 2, minBookingMin: 30, maxBookingMin: 120,
    courts: [{ id: 'a', isActive: true }, { id: 'b', isActive: true }, { id: 'inactive', isActive: false }],
    pricingRules: [{ daysOfWeek: [1, 2, 3, 4, 5, 6, 7], startMin: 1020, endMin: 1140, walkInPrice: 90000 }],
    ...overrides,
  };
}

test('freeRanges separates adjacent slots with the same count but different free court IDs', () => {
  const inventory = eveningAvailability({ closeMin: 1080 });
  const busy = [
    { courtId: 'b', startMin: 1020, endMin: 1050 },
    { courtId: 'a', startMin: 1050, endMin: 1080 },
  ];
  const ranges = freeRanges(inventory, '2026-10-06', busy, morning);
  assert.deepEqual(ranges.map(({ from, to, freeCourts, courtIds }) => [from, to, freeCourts, courtIds]), [
    ['17:00', '17:30', 1, ['a']],
    ['17:30', '18:00', 1, ['b']],
  ]);
  assert.deepEqual(freeRanges({ ...inventory, minBookingMin: 60 }, '2026-10-06', busy, morning), [],
    'two different half-hour openings cannot satisfy a one-hour minimum');
});

test('freeRanges preserves price boundaries while allowing a booking on one court across them', () => {
  const { pricingRules: [rule] } = eveningAvailability();
  const inventory = eveningAvailability({
    closeMin: 1080,
    minBookingMin: 60,
    pricingRules: [{ ...rule, endMin: 1050 }, { ...rule, startMin: 1050, walkInPrice: 120000 }],
  });
  const ranges = freeRanges(inventory, '2026-10-06', [], morning);
  assert.deepEqual(ranges.map(({ from, to, pricePerHour, courtIds }) => [from, to, pricePerHour, courtIds]), [
    ['17:00', '17:30', 90000, ['a', 'b']],
    ['17:30', '18:00', 120000, ['a', 'b']],
  ]);
  const unavailable = { ...inventory, pricingRules: [inventory.pricingRules[0], { ...inventory.pricingRules[1], walkInPrice: 0 }] };
  assert.deepEqual(freeRanges(unavailable, '2026-10-06', [], morning), []);
});

test('freeRanges enforces the venue day window and the rounded booking duration bounds', () => {
  const inventory = eveningAvailability({ minBookingMin: 31, maxBookingMin: 89 });
  const ranges = freeRanges(inventory, '2026-10-07', [], morning);
  assert.deepEqual(ranges.map(({ from, to }) => [from, to]), [['17:00', '18:00'], ['18:00', '19:00']]);
  assert.deepEqual(freeRanges(inventory, '2026-10-08', [], morning), [], 'advanceDays is exclusive');
  assert.deepEqual(freeRanges(inventory, '2026-10-05', [], morning), [], 'past date');
  assert.deepEqual(freeRanges({ ...inventory, minBookingMin: 61 }, '2026-10-07', [], morning), [],
    'no 30-minute-aligned duration fits between 61 and 89 minutes');
});

// Block này thay test limiter cũ; dùng fs/ts/assert/test đã import ở chatbot.test.cjs.
function loadChatQuota(env = {}) {
  const compiled = ts.transpileModule(fs.readFileSync('src/lib/chatbot/rate-limit.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', 'process', compiled)(name => {
    if (name === 'node:crypto') return require(name);
    if (name === '../payment-error') return require('../src/lib/payment-error.ts');
    throw new Error(`Unexpected real chat limiter dependency: ${name}`);
  }, module, module.exports, { env });
  return module.exports.overChatLimit;
}

function atomicChatRedis() {
  const entries = new Map();
  const calls = [];
  let clock = new Date('2026-10-06T10:00:00Z').getTime();
  const redis = {
    entries, calls, fail: null,
    setNow(value) { clock = value.getTime(); },
    // Hai phương thức cũ bị cấm: client không thể tách INCR khỏi TTL.
    async incr() { throw new Error('INCR must run inside EVAL'); },
    async expire() { throw new Error('EXPIRE must run inside EVAL'); },
    async eval(script, numberOfKeys, ...arguments_) {
      calls.push({ script, numberOfKeys, keys: arguments_.slice(0, numberOfKeys) });
      assert.match(script, /redis\.call\('INCR'/);
      assert.match(script, /redis\.call\('EXPIRE'/);
      assert.match(script, /redis\.call\('TTL'/);
      assert.equal(arguments_.length, numberOfKeys + 4);
      if (redis.fail === 'before') throw new Error('unit-redis-down');
      if (redis.fail === 'invalid') return 'unexpected response';
      const keys = arguments_.slice(0, numberOfKeys);
      const [minuteMax, dayMax, minuteTtl, dayTtl] = arguments_.slice(numberOfKeys).map(Number);
      let exceeded = false;
      // Giả lập một lệnh Redis nguyên tử: không await giữa các counter.
      keys.forEach((key, index) => {
        let counter = entries.get(key);
        if (!counter || (counter.expiresAt !== null && counter.expiresAt <= clock)) {
          counter = { count: 0, expiresAt: null };
        }
        counter.count++;
        if (counter.expiresAt === null) counter.expiresAt = clock + (index % 2 ? dayTtl : minuteTtl) * 1000;
        if (counter.count > (index % 2 ? dayMax : minuteMax)) exceeded = true;
        entries.set(key, counter);
      });
      if (redis.fail === 'after') throw new Error('unit-response-lost-after-atomic-command');
      return exceeded ? 1 : 0;
    },
  };
  return redis;
}

test('chat quota: switching accounts cannot reset the shared IP quota', async () => {
  const check = loadChatQuota();
  const redis = atomicChatRedis();
  const now = new Date('2026-10-06T10:00:00Z');
  const limits = { perMinute: 2, perDay: 100 };
  assert.equal(await check(redis, ['ip:203.0.113.1', 'user:first'], now, limits), false);
  assert.equal(await check(redis, ['ip:203.0.113.1', 'user:second'], now, limits), false);
  assert.equal(await check(redis, ['ip:203.0.113.1', 'user:third'], now, limits), true);
  assert.equal(await check(redis, ['ip:203.0.113.2', 'user:fourth'], now, limits), false);
});

test('chat quota: switching IPs cannot reset the authenticated user quota', async () => {
  const check = loadChatQuota();
  const redis = atomicChatRedis();
  const now = new Date('2026-10-06T10:00:00Z');
  const limits = { perMinute: 2, perDay: 100 };
  assert.equal(await check(redis, ['ip:203.0.113.1', 'user:shared'], now, limits), false);
  assert.equal(await check(redis, ['ip:203.0.113.2', 'user:shared'], now, limits), false);
  assert.equal(await check(redis, ['ip:203.0.113.3', 'user:shared'], now, limits), true);
});

test('chat quota: both identities and both windows use one atomic EVAL with expiring hashed keys', async () => {
  const check = loadChatQuota();
  const redis = atomicChatRedis();
  await check(redis, ['ip:203.0.113.1', 'user:private-user-id'], new Date('2026-10-06T10:00:00Z'));
  assert.equal(redis.calls.length, 1);
  assert.equal(redis.calls[0].numberOfKeys, 4);
  assert.equal(redis.entries.size, 4);
  redis.calls[0].keys.forEach((key, index) => {
    assert.ok(!key.includes('203.0.113.1'));
    assert.ok(!key.includes('private-user-id'));
    assert.match(key, /:[a-f0-9]{64}:/);
    assert.equal(redis.entries.get(key).expiresAt, new Date('2026-10-06T10:00:00Z').getTime() + (index % 2 ? 86_400_000 : 60_000));
  });
  const hashTags = redis.calls[0].keys.map(key => key.match(/\{([^}]+)\}/)[1]);
  assert.ok(hashTags.every(tag => tag === hashTags[0]));
});

test('chat quota: duplicate identities count once and legacy single-identity calls remain supported', async () => {
  const check = loadChatQuota();
  const redis = atomicChatRedis();
  const now = new Date('2026-10-06T10:00:00Z');
  assert.equal(await check(redis, ['ip:one', 'user:one', 'ip:one'], now), false);
  assert.equal(redis.calls[0].numberOfKeys, 4);
  assert.ok(Array.from(redis.entries.values()).every(counter => counter.count === 1));
  assert.equal(await check(redis, 'ip:guest', now), false);
  assert.equal(redis.calls[1].numberOfKeys, 2);
});

test('chat quota: minute windows reset while daily limits survive minute boundaries', async () => {
  const check = loadChatQuota();
  const redis = atomicChatRedis();
  const now = new Date('2026-10-06T10:00:00Z');
  assert.equal(await check(redis, 'ip:guest', now, { perMinute: 1, perDay: 3 }), false);
  assert.equal(await check(redis, 'ip:guest', now, { perMinute: 1, perDay: 3 }), true);
  const nextMinute = new Date('2026-10-06T10:01:00Z');
  redis.setNow(nextMinute);
  assert.equal(await check(redis, 'ip:guest', nextMinute, { perMinute: 1, perDay: 3 }), false);
  const later = new Date('2026-10-06T10:02:00Z');
  redis.setNow(later);
  assert.equal(await check(redis, 'ip:guest', later, { perMinute: 1, perDay: 3 }), true);
  const tomorrow = new Date('2026-10-07T10:02:00Z');
  redis.setNow(tomorrow);
  assert.equal(await check(redis, 'ip:guest', tomorrow, { perMinute: 1, perDay: 3 }), false);
});

test('chat quota: atomic counting admits only the configured number under concurrent requests', async () => {
  const check = loadChatQuota();
  const redis = atomicChatRedis();
  const now = new Date('2026-10-06T10:00:00Z');
  const results = await Promise.all(Array.from({ length: 20 }, () => check(redis, ['ip:shared', 'user:shared'], now, { perMinute: 5, perDay: 100 })));
  assert.equal(results.filter(value => value === false).length, 5);
  assert.equal(results.filter(value => value === true).length, 15);
  assert.ok(Array.from(redis.entries.values()).every(counter => counter.count === 20));
});

test('chat quota: existing counters without TTL are repaired inside the same atomic command', async () => {
  const check = loadChatQuota();
  const redis = atomicChatRedis();
  const now = new Date('2026-10-06T10:00:00Z');
  await check(redis, ['ip:shared', 'user:shared'], now);
  redis.entries.forEach(counter => { counter.expiresAt = null; });
  assert.equal(await check(redis, ['ip:shared', 'user:shared'], now), false);
  assert.ok(Array.from(redis.entries.values()).every(counter => counter.expiresAt !== null && counter.count === 2));
});

test('chat quota: production denies missing Redis and rejected or malformed atomic commands with 503', async () => {
  const check = loadChatQuota({ VERCEL_ENV: 'production', NODE_ENV: 'test' });
  const unavailable = error => error.status === 503;
  await assert.rejects(check(null, ['ip:shared', 'user:shared']), unavailable);
  await assert.rejects(check(atomicChatRedis(), []), unavailable);
  for (const fail of ['before', 'invalid', 'after']) {
    const redis = atomicChatRedis();
    redis.fail = fail;
    await assert.rejects(check(redis, ['ip:shared', 'user:shared'], new Date('2026-10-06T10:00:00Z')), unavailable);
    if (fail === 'after') {
      assert.equal(redis.entries.size, 4);
      assert.ok(Array.from(redis.entries.values()).every(counter => counter.expiresAt !== null));
    }
  }
});

test('chat quota: development and preview retain fail-open behavior independently of NODE_ENV', async () => {
  for (const env of [{ VERCEL_ENV: 'development' }, { VERCEL_ENV: 'preview', NODE_ENV: 'production' }, { NODE_ENV: 'production' }, {}]) {
    const check = loadChatQuota(env);
    assert.equal(await check(null, ['ip:guest']), false);
    const redis = atomicChatRedis();
    redis.fail = 'before';
    assert.equal(await check(redis, ['ip:guest']), false);
    redis.fail = 'invalid';
    assert.equal(await check(redis, ['ip:guest']), false);
  }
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

test('system prompt states member/walk-in cutoffs and the coach cancellation rules', () => {
  const prompt = chatSystemPrompt(false, morning);
  assert.match(prompt, /từ 4 giờ \(thành viên/);
  assert.match(prompt, /6 giờ \(khách vãng lai/);
  assert.match(prompt, /Hủy riêng HLV/);
  assert.match(prompt, /HLV chủ động hủy: bỏ 100% phí HLV/);
  assert.match(prompt, /12–24 giờ 50%/);
});

test('system prompt uses the hold TTL and tells players to follow the checkout countdown', () => {
  const { HOLD_TTL_SECONDS } = require('../src/lib/config/constants.ts');
  const prompt = chatSystemPrompt(true, morning);
  assert.match(prompt, new RegExp(`tối đa ${HOLD_TTL_SECONDS / 60} phút`, 'i'));
  assert.match(prompt, /ngắn hơn/i);
  assert.match(prompt, /đếm ngược/i);
  assert.doesNotMatch(prompt, /5[–-]10 phút/);
});

function mockChatTools({ databaseVenue, broken = false } = {}) {
  const calls = { lookup: [], busy: [], fallback: 0, logs: [] };
  const secretError = 'prisma private connection detail';
  const fail = async () => { throw new Error(secretError); };
  const fixtureVenue = {
    id: 'venue-active', slug: 'only-db', name: 'Sân trong DB', status: 'ACTIVE',
    openMin: 1020, closeMin: 1080, advanceDays: 1, minBookingMin: 60, maxBookingMin: 60,
    courts: [{ id: 'court-active', status: 'ACTIVE', isActive: true }],
    pricing: [{ id: 'price', daysOfWeek: [1, 2, 3, 4, 5, 6, 7], startMin: 1020, endMin: 1080, walkInPrice: 90000 }],
  };
  const lookup = async query => {
    calls.lookup.push(query);
    return broken ? fail() : (databaseVenue === undefined ? fixtureVenue : databaseVenue);
  };
  const busy = async query => { calls.busy.push(query); return []; };
  const fallback = async () => { calls.fallback++; return broken ? fail() : venue; };
  const source = ts.transpileModule(fs.readFileSync(require.resolve('../src/lib/chatbot/tools.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  const dependencies = {
    ai: { tool: options => options },
    zod: require('zod'),
    '../db': { db: { venue: { findFirst: lookup, findUnique: lookup },
      bookingItem: { findMany: busy }, courtBlock: { findMany: busy } } },
    '../booking': require('../src/lib/booking.ts'),
    '../booking-request': require('../src/lib/booking-request.ts'),
    '../../services/venue.service': { getVenues: fallback, getVenueBySlug: fallback },
    '../../services/court-availability.service': require('../src/services/court-availability.service.ts'),
    '../../services/public-coach-catalog': { listPublicCoachCatalog: fail },
    '../../services/partner.service': { getPublicOffers: fail },
    '../../services/reservation.service': { listUserBookings: fail },
  };
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [morning.getTime()])); }
    static now() { return morning.getTime(); }
  }
  const log = (...args) => calls.logs.push(args);
  new Function('module', 'exports', 'require', 'Date', 'console', source)(mod, mod.exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected real dependency: ${name}`);
    return dependencies[name];
  }, FixedDate, { error: log, warn: log, log });
  return { tools: mod.exports.chatTools('test-user'), calls, secretError };
}

test('checkAvailability reads an active venue from the DB and respects its exclusive advanceDays', async () => {
  const { tools, calls } = mockChatTools();
  const result = await tools.checkAvailability.execute({ slug: 'only-db', date: '2026-10-06' });
  assert.equal(result.venue, 'Sân trong DB');
  assert.equal(result.minBookingMinutes, 60);
  assert.equal(result.maxBookingMinutes, 60);
  assert.deepEqual(result.freeRanges.map(({ from, to, courtIds }) => [from, to, courtIds]), [
    ['17:00', '18:00', ['court-active']],
  ]);
  assert.deepEqual(calls.lookup[0].where, { slug: 'only-db', status: 'ACTIVE' });
  assert.equal(calls.busy.length, 2);
  assert.equal(calls.fallback, 0);

  const missed = await tools.checkAvailability.execute({ slug: 'only-db', date: '2026-10-07' });
  assert.equal(typeof missed.error, 'string');
  assert.equal(calls.busy.length, 2, 'outside the booking window, do not query busy rows');

  const missing = mockChatTools({ databaseVenue: null });
  const missingResult = await missing.tools.checkAvailability.execute({ slug: 'only-db', date: '2026-10-06' });
  assert.equal(typeof missingResult.error, 'string');
  assert.equal(missing.calls.fallback, 0);
  assert.equal(missing.calls.busy.length, 0);
});

test('every chat tool returns a safe message when its data source throws', async () => {
  const { tools, calls, secretError } = mockChatTools({ broken: true });
  const inputs = {
    searchVenues: {}, getVenueDetail: { slug: 'only-db' }, checkAvailability: { slug: 'only-db', date: '2026-10-06' },
    searchCoaches: {}, getOffers: {}, getMyBookings: {}, getBookingDetail: { code: 'TEST' },
  };
  assert.deepEqual(Object.keys(tools).sort(), Object.keys(inputs).sort());
  for (const [name, input] of Object.entries(inputs)) {
    const before = calls.logs.length;
    const result = await tools[name].execute(input);
    assert.deepEqual(Object.keys(result), ['error'], name);
    assert.match(result.error, /không|lỗi|thử lại/i, name);
    assert.ok(!JSON.stringify(result).includes(secretError), name);
    assert.equal(calls.logs.length, before + 1, name);
    assert.deepEqual(calls.logs.at(-1), [name], name);
  }
  assert.equal(calls.fallback, 2, 'availability does not enter the public catalogue fallback');
});

function mockChatRoute({ userId = null, limit = false, stall, stream } = {}) {
  const { PaymentError } = require('../src/lib/payment-error.ts');
  const { createUIMessageStreamResponse } = require('ai');
  const historyPolicy = require('../src/lib/chatbot/client-policy.ts');
  const deadline = new AbortController();
  const timeout = () => deadline.abort(new DOMException('test deadline', 'TimeoutError'));
  const calls = [];
  let reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const stage = async (name, value) => {
    assert.equal(calls[0], 50000, 'The deadline starts before any async work');
    calls.push(name);
    if (stall === name) {
      reached();
      await new Promise(() => {});
    }
    return value;
  };
  const deps = {
    ai: {
      convertToModelMessages: messages => { calls.push({ messages }); return stage('convert', messages); },
      createUIMessageStreamResponse,
      isStepCount: () => () => false,
      streamText: options => {
        calls.push({ streamOptions: options });
        return { toUIMessageStream: () => stream || new ReadableStream({ start: c => c.close() }) };
      },
    },
    '@ai-sdk/google': { google: () => 'test-model' },
    '@/lib/admin-policy': { assertSameOrigin() {} },
    '@/lib/payment-session': { requirePaymentUser: async () => {
      await stage('auth');
      if (!userId) throw new PaymentError(401, 'test anonymous');
      return userId;
    } },
    '@/lib/public-cache': { redisConnection: () => stage('connect', {}) },
    '@/lib/sepay': {
      PaymentError,
      paymentErrorResponse: error => Response.json({ message: error.message }, { status: error.status || 500 }),
      readPaymentBody: async request => { await stage('body'); return Buffer.from(await request.text()); },
    },
    '@/lib/chatbot/rate-limit': { overChatLimit: (_redis, keys) => { calls.push({ keys }); return stage('quota', limit); } },
    '@/lib/chatbot/client-policy': historyPolicy,
    '@/lib/chatbot/system-prompt': { chatSystemPrompt: () => 'test prompt' },
    '@/lib/chatbot/tools': { chatTools: () => ({}) },
  };
  const source = ts.transpileModule(fs.readFileSync(require.resolve('../src/app/api/chat/route.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mock = { exports: {} };
  new Function('module', 'exports', 'require', 'process', 'AbortSignal', source)(
    mock, mock.exports, name => {
      if (name === 'zod') return require(name);
      assert.ok(Object.hasOwn(deps, name), `Unexpected real dependency: ${name}`);
      return deps[name];
    }, { env: { GOOGLE_GENERATIVE_AI_API_KEY: 'unused-fake' } }, {
      any: AbortSignal.any.bind(AbortSignal),
      timeout(ms) { calls.push(ms); return deadline.signal; },
    },
  );
  const post = (messages = [{ role: 'user', parts: [{ type: 'text', text: 'Sân trống?' }] }]) =>
    mock.exports.POST(new Request('https://example.test/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.4, 203.0.113.5' },
      body: JSON.stringify({ messages }),
    }));
  return { post, timeout, waiting, calls };
}

test('chat route applies the shared IP quota even after the user changes', async () => {
  for (const userId of [null, 'first-account', 'second-account']) {
    const route = mockChatRoute({ userId, limit: true });
    const response = await route.post();
    assert.equal(response.status, 429);
    assert.deepEqual(route.calls.find(event => event.keys).keys,
      userId ? ['ip:203.0.113.4', `user:${userId}`] : ['ip:203.0.113.4']);
    assert.ok(!route.calls.some(event => event.streamOptions));
  }
});

test('chat route starts the deadline before reading the body, auth and Redis', async () => {
  for (const stall of ['body', 'auth', 'connect', 'quota', 'convert']) {
    const route = mockChatRoute({ stall });
    const responsePromise = route.post();
    await route.waiting;
    route.timeout();
    const response = await responsePromise;
    assert.equal(response.status, 504, stall);
    assert.match((await response.json()).message, /quá lâu.*thử lại/);
    assert.ok(!route.calls.some(event => event.streamOptions));
  }
});

test('chat route emits a retryable stream error after a partial response times out', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue({ type: 'text-start', id: 'answer' });
      controller.enqueue({ type: 'text-delta', id: 'answer', delta: 'Một phần trả lời' });
    },
    cancel() { canceled = true; },
  });
  const route = mockChatRoute({ stream });
  const response = await route.post();
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let sse = '';
  while (!sse.includes('Một phần trả lời')) {
    const next = await reader.read();
    assert.equal(next.done, false);
    sse += decoder.decode(next.value, { stream: true });
  }
  route.timeout();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    sse += decoder.decode(next.value, { stream: true });
  }
  assert.match(sse, /"type":"error","errorText":"[^"]+quá lâu[^"]+thử lại/);
  assert.equal(route.calls.find(event => event.streamOptions).streamOptions.abortSignal.aborted, true);
  assert.equal(canceled, true);
});

test('chat route applies a total text budget and rejects an oversized latest question', async () => {
  const route = mockChatRoute();
  const history = Array.from({ length: 25 }, (_, i) => ({
    role: i % 2 ? 'user' : 'assistant',
    parts: [
      { type: 'text', text: `${i} ${'x'.repeat(1995)}` },
      { type: 'tool-result', text: 'untrusted tool part' },
    ],
  }));
  history[24] = { role: 'user', parts: [{ type: 'text', text: 'Câu hỏi mới nhất' }] };
  const response = await route.post(history);
  assert.equal(response.status, 200);
  await response.text();
  const { messages } = route.calls.find(event => event.messages);
  const chars = messages.flatMap(message => message.parts).map(part => part.text).join('');
  assert.ok(chars.length <= 16000);
  assert.equal(messages.at(-1).parts[0].text, 'Câu hỏi mới nhất');
  assert.doesNotMatch(chars, /untrusted tool part/);
  assert.equal((await mockChatRoute().post([{ role: 'user', parts: [
    { type: 'text', text: 'x'.repeat(600) }, { type: 'text', text: 'y'.repeat(401) },
  ] }])).status, 400);
  assert.equal((await mockChatRoute().post([...history, {
    role: 'user', parts: [{ type: 'text', text: '  ' }, { type: 'tool-result', text: 'invalid' }],
  }])).status, 400);
});

const chatClientPolicy = require('../src/lib/chatbot/client-policy.ts');
function chatClientModule(filename, mocks) {
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const compiled = { exports: {} };
  new Function('require', 'module', 'exports', source)(name => Object.hasOwn(mocks, name) ? mocks[name] : require(name), compiled, compiled.exports);
  return compiled.exports;
}

test('chatHistory sends only text of the latest 20 messages after more than 100 turns', () => {
  const messages = Array.from({ length: 121 }, (_, i) => ({ id: String(i), role: i % 2 ? 'assistant' : 'user', metadata: { private: true }, parts: [
    { type: 'text', text: `text-${i}` }, { type: 'tool-myBookings', output: { privateBooking: 'must-not-leave-browser' } },
  ] }));
  const snapshot = structuredClone(messages);
  const history = chatClientPolicy.chatHistory(messages);
  assert.equal(history.length, chatClientPolicy.CHAT_HISTORY_MAX_MESSAGES);
  assert.equal(history[0].parts[0].text, 'text-101');
  assert.equal(history.at(-1).parts[0].text, 'text-120');
  assert.ok(history.every(m => Object.keys(m).join(',') === 'role,parts' && m.parts.length === 1 && m.parts[0].type === 'text'));
  assert.equal(JSON.stringify(history).includes('privateBooking'), false);
  assert.deepEqual(messages, snapshot);
});

test('chatHistory caps combined message text and total history, preserving the newest question', () => {
  const messages = Array.from({ length: 19 }, () => ({ role: 'assistant', parts: [
    { type: 'text', text: 'a'.repeat(1500) }, { type: 'text', text: 'b'.repeat(1500) },
  ] }));
  const question = 'Câu hỏi mới nhất '.repeat(50);
  messages.push({ role: 'user', parts: [{ type: 'text', text: question }] });
  const history = chatClientPolicy.chatHistory(messages);
  const texts = history.map(message => message.parts.map(part => part.text).join(''));
  assert.equal(texts.at(-1), question);
  assert.equal(texts.reduce((sum, text) => sum + text.length, 0), chatClientPolicy.CHAT_HISTORY_MAX_CHARACTERS);
  assert.ok(texts.every(text => text.length <= chatClientPolicy.CHAT_MESSAGE_MAX_CHARACTERS));
  assert.ok(history.length <= chatClientPolicy.CHAT_HISTORY_MAX_MESSAGES);
  assert.deepEqual(chatClientPolicy.chatHistory([{ role: 'system', parts: [{ type: 'text', text: 'unsafe instruction' }] }, { role: 'user', parts: [{ type: 'text', text: 42 }, { type: 'tool-myBookings' }] }, { role: 'assistant', parts: [{ type: 'text', text: '   ' }] }]), []);
});

test('chat internal links reject origin escapes, backslashes and control characters', () => {
  const origin = 'https://example.test';
  assert.notEqual(new URL('/\\outside.test', origin).origin, origin, 'reproduce the browser backslash normalization');
  const unsafe = ['//outside.test', '/\\outside.test', '/venues\\court', '/\t/outside.test', '/\r/outside.test', '/\n/outside.test', '/venues\u0000court', '/venues\u007fcourt', '/venues\u0085court', 'https://outside.test', 'javascript:alert(1)', 'venues', ' /venues'];
  for (const path of unsafe) assert.equal(chatClientPolicy.internalChatPath(path, origin), false, JSON.stringify(path));
  for (const path of ['/', '/venues/cau-long', '/venues?q=Hai%20Ba%20Trung#map', '/đặt-sân', '/bookings?returnTo=https://outside.test']) {
    assert.equal(chatClientPolicy.internalChatPath(path, origin), true, path);
  }
  assert.equal(chatClientPolicy.internalChatPath('/venues', ''), false);
});

async function chatClientTransport(chunks, capture = () => {}) {
  const sdk = await import('ai');
  const { ChatWidgetTransport } = chatClientModule('src/lib/chatbot/client-transport.ts', { ai: sdk, './client-policy': chatClientPolicy });
  return new ChatWidgetTransport({ fetch: async (url, init) => {
    capture(url, init);
    const data = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(data, { headers: { 'Content-Type': 'text/event-stream' } });
  } });
}

test('chat transport sends sanitized bounded history through the actual SDK', async () => {
  let body;
  const controller = new AbortController();
  const transport = await chatClientTransport([{ type: 'finish', finishReason: 'stop' }], (url, init) => {
    assert.equal(url, '/api/chat');
    assert.equal(init.signal, controller.signal);
    body = JSON.parse(init.body);
  });
  const messages = Array.from({ length: 120 }, (_, i) => ({ id: String(i), role: i % 2 ? 'user' : 'assistant', parts: [{ type: 'text', text: `message-${i}` }, { type: 'tool-myBookings', output: 'private output' }] }));
  const stream = await transport.sendMessages({ trigger: 'submit-message', chatId: 'test', messageId: undefined, messages, abortSignal: controller.signal });
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(chunks.at(-1).type, 'finish');
  assert.deepEqual(body, { messages: chatClientPolicy.chatHistory(messages) });
  assert.equal(body.messages.length, 20);
  assert.equal(JSON.stringify(body).includes('private output'), false);
});

test('chat transport reports server abort after partial text instead of silently becoming ready', async () => {
  const transport = await chatClientTransport([
    { type: 'start', messageId: 'partial' }, { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: 'Câu trả lời mới có một phần' }, { type: 'abort', reason: 'provider timeout details' },
  ]);
  const stream = await transport.sendMessages({ trigger: 'submit-message', chatId: 'test', messageId: undefined, messages: [{ id: 'q', role: 'user', parts: [{ type: 'text', text: 'Sân nào còn trống?' }] }], abortSignal: undefined });
  const received = [];
  await assert.rejects(async () => { for await (const chunk of stream) received.push(chunk); }, error => error.message === chatClientPolicy.CHAT_INTERRUPTED_MESSAGE);
  assert.ok(received.some(chunk => chunk.type === 'text-delta'));
});

function chatWidgetFixture() {
  let auth = { user: { id: 'user-a' }, isLoading: false };
  let options;
  const effects = [];
  const updates = [];
  let stops = 0;
  const mocks = {
    react: {
      Fragment: Symbol.for('react.fragment'),
      useState: initial => [typeof initial === 'function' ? initial() : initial, value => updates.push(value)],
      useRef: initial => ({ current: initial }),
      useEffect: effect => effects.push(effect),
    },
    'next/link': { __esModule: true, default: () => null },
    'next/navigation': { usePathname: () => '/' },
    '@radix-ui/react-popover': { Root: 'root', Trigger: 'trigger', Portal: 'portal', Content: 'content' },
    '@ai-sdk/react': { useChat: value => {
      options = value;
      return { messages: [], sendMessage: async () => {}, status: 'ready', error: undefined, stop: async () => { stops++; value.onFinish({ isAbort: true, isDisconnect: false }); } };
    } },
    'lucide-react': { Loader2: () => null, MessageCircle: () => null, Send: () => null, X: () => null },
    '@/context/AuthContext': { useAuth: () => auth },
    '@/lib/chatbot/client-policy': chatClientPolicy,
    '@/lib/chatbot/client-transport': { ChatWidgetTransport: class {} },
  };
  const { ChatWidget } = chatClientModule('src/components/chatbot/ChatWidget.tsx', mocks);
  return {
    render: () => ChatWidget(),
    setAuth: value => { auth = value; },
    effects, updates,
    get options() { return options; },
    get stops() { return stops; },
  };
}

test('chat account scope remounts on user changes and logout, within the existing auth provider', () => {
  const fixture = chatWidgetFixture();
  const userA = fixture.render();
  assert.equal(userA.props.chatId, 'smashbook-chat:user:user-a');
  fixture.setAuth({ user: { id: 'user-b' }, isLoading: false });
  const userB = fixture.render();
  assert.notEqual(userA.key, userB.key);
  fixture.setAuth({ user: null, isLoading: false });
  const guest = fixture.render();
  assert.notEqual(guest.key, userA.key);
  assert.notEqual(guest.key, userB.key);
  fixture.setAuth({ user: null, isLoading: true });
  assert.equal(fixture.render(), null);
  const providers = fs.readFileSync('src/components/Providers.tsx', 'utf8');
  const layout = fs.readFileSync('src/app/layout.tsx', 'utf8');
  assert.match(providers, /<AuthProvider>[\s\S]*\{children\}[\s\S]*<\/AuthProvider>/);
  assert.match(layout, /<Providers>[\s\S]*<ChatWidget\s*\/>[\s\S]*<\/Providers>/);
});

test('chat stream cleanup stops the old request and suppresses obsolete abort errors', () => {
  const fixture = chatWidgetFixture();
  const scope = fixture.render();
  scope.type(scope.props);
  assert.equal(fixture.options.id, scope.props.chatId);
  const cleanups = fixture.effects.map(effect => effect()).filter(Boolean);
  fixture.options.onFinish({ isAbort: true, isDisconnect: false });
  assert.deepEqual(fixture.updates, [chatClientPolicy.CHAT_INTERRUPTED_MESSAGE]);
  fixture.updates.length = 0;
  for (const cleanup of cleanups) cleanup();
  fixture.options.onFinish({ isAbort: true, isDisconnect: false });
  fixture.options.onFinish({ isAbort: false, isDisconnect: true });
  assert.equal(fixture.stops, 1);
  assert.deepEqual(fixture.updates, []);
});
