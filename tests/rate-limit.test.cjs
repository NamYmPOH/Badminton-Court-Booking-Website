const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const compile = path => ts.transpileModule(fs.readFileSync(path, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const source = compile('src/lib/rate-limit.ts');
const errorModule = { exports: {} };
new Function('module', 'exports', compile('src/lib/payment-error.ts'))(errorModule, errorModule.exports);

function setup(options = {}) {
  const clock = options.clock || { now: 10_000 };
  const server = options.server || { values: new Map(), calls: [], clients: [], fail: null };
  const logs = [];
  class FakeRedis {
    constructor(url, config) { this.status = 'wait'; this.url = url; this.config = config; server.clients.push(this); }
    on() { return this; }
    async connect() {
      server.calls.push(['connect']);
      if (server.fail === 'connect') throw new Error('redis://user:VERY_SECRET@private.internal');
      if (server.fail === 'hangConnect') return new Promise(() => {});
      this.status = 'ready';
    }
    disconnect() { this.status = 'end'; }
    async eval(script, keyCount, key, windowMs) {
      server.calls.push(['eval', key, windowMs]);
      assert.equal(keyCount, 1);
      assert.match(script, /redis.call\('INCR'/);
      assert.match(script, /redis.call\('PEXPIRE'/);
      if (server.fail === 'eval') throw new Error('redis://user:VERY_SECRET@private.internal');
      if (server.fail === 'hangEval') return new Promise(() => {});
      if (server.fail === 'invalid') return ['bad', -1];
      let entry = server.values.get(key);
      if (!entry || entry.expiresAt <= clock.now) {
        entry = { count: 0, expiresAt: clock.now + Number(windowMs) };
        server.values.set(key, entry);
      }
      return [++entry.count, entry.expiresAt - clock.now];
    }
  }
  const globals = {};
  const env = { ...(options.redis === false ? {} : { REDIS_URL: 'redis://unit.test:6379' }), ...options.env };
  const mod = { exports: {} };
  class FakeDate extends Date { static now() { return clock.now; } }
  new Function('require', 'module', 'exports', 'process', 'globalThis', 'Date', 'console', source)(
    name => name === 'ioredis' ? FakeRedis : name === './payment-error' ? errorModule.exports : require(name),
    mod, mod.exports, { env }, globals, FakeDate, { warn: (...args) => logs.push(args.join(' ')) },
  );
  return { ...mod.exports, clock, server, env, globals, logs };
}

function request(ip = '203.0.113.1', extra = {}) {
  return new Request('https://example.test/api', { headers: { 'x-forwarded-for': ip, ...extra } });
}
const limited = e => e.status === 429 && e.retryAfter > 0;

for (const redis of [false, true]) {
  test(`${redis ? 'Redis Lua' : 'memory'}: counts atomically, keeps fixed expiry and resets at boundary`, async () => {
    const limiter = setup({ redis, env: { RATE_LIMIT_BOOKING_IP_MAX: '2', RATE_LIMIT_BOOKING_IP_WINDOW_SECONDS: '10' } });
    await limiter.rateLimitIp(request(), 'BOOKING_IP');
    limiter.clock.now += 5_001;
    await limiter.rateLimitIp(request(), 'BOOKING_IP');
    await assert.rejects(limiter.rateLimitIp(request(), 'BOOKING_IP'), e => limited(e) && e.retryAfter === 5);
    await limiter.rateLimitIp(request('203.0.113.2'), 'BOOKING_IP');
    limiter.clock.now = 20_000;
    await limiter.rateLimitIp(request(), 'BOOKING_IP');
  });
  test(`${redis ? 'Redis Lua' : 'memory'}: concurrent attempts never exceed the configured limit`, async () => {
    const limiter = setup({ redis, env: { RATE_LIMIT_LOGIN_IP_MAX: '5' } });
    const results = await Promise.allSettled(Array.from({ length: 25 }, () => limiter.rateLimitIp(request(), 'LOGIN_IP')));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 5);
    assert.equal(results.filter(r => r.status === 'rejected' && limited(r.reason)).length, 20);
    if (redis) assert.equal(limiter.server.clients.length, 1, 'coalesce connection startup');
  });
}

test('IP selection uses first forwarded element, then real IP; canonicalizes IPv6', () => {
  const limiter = setup({ redis: false });
  assert.equal(limiter.clientRateLimitIp(request('203.0.113.3, 192.0.2.8', { 'x-real-ip': '192.0.2.9' })), '203.0.113.3');
  assert.equal(limiter.clientRateLimitIp(request('invalid, 192.0.2.8', { 'x-real-ip': '192.0.2.9' })), '192.0.2.9');
  assert.equal(limiter.clientRateLimitIp(request('2001:0db8:0:0:0:0:0:1')), '2001:db8::1');
  assert.equal(limiter.clientRateLimitIp(request('garbage')), 'unknown');
});

test('IP and normalized identifiers are hashed, separately scoped and share limits across IPs', async () => {
  const limiter = setup({ env: { RATE_LIMIT_LOGIN_IDENTIFIER_MAX: '1' } });
  await limiter.rateLimitIp(request(), 'LOGIN_IP');
  await limiter.rateLimitIdentifier('LOGIN_IDENTIFIER', '  PERSON@EXAMPLE.TEST ');
  await assert.rejects(limiter.rateLimitIdentifier('LOGIN_IDENTIFIER', 'person@example.test'), limited);
  await limiter.rateLimitIdentifier('REGISTER_IDENTIFIER', 'person@example.test');
  const keys = limiter.server.calls.filter(call => call[0] === 'eval').map(call => call[1]);
  assert.ok(keys.every(key => !key.includes('203.0.113.1') && !key.includes('person@example')));
  assert.ok(keys.every(key => /:[a-f0-9]{64}$/.test(key)));
});

test('two independent app instances share Redis counters and do not depend on public cache flag', async () => {
  const env = { PUBLIC_CACHE_ENABLED: 'false', RATE_LIMIT_REGISTER_IP_MAX: '1', RATE_LIMIT_PREFIX: 'test:shared' };
  const first = setup({ env });
  const second = setup({ env, server: first.server, clock: first.clock });
  await first.rateLimitIp(request(), 'REGISTER_IP');
  await assert.rejects(second.rateLimitIp(request(), 'REGISTER_IP'), limited);
  assert.ok(first.server.calls.some(call => String(call[1]).startsWith('test:shared:')));
});

for (const fail of ['connect', 'eval', 'invalid', 'hangConnect', 'hangEval']) {
  test(`Redis ${fail}: falls back to per-instance memory limits (login not blocked) and no credential logs`, async () => {
    const limiter = setup({ env: { RATE_LIMIT_LOGIN_IP_MAX: '2' } });
    limiter.server.fail = fail;
    await limiter.rateLimitIp(request(), 'REGISTER_IP');
    await limiter.rateLimitIdentifier('BOOKING_USER', 'user');
    await limiter.rateLimitIp(request(), 'LOGIN_IP');
    await limiter.rateLimitIp(request(), 'LOGIN_IP');
    await assert.rejects(limiter.rateLimitIp(request(), 'LOGIN_IP'), limited);
    assert.equal(limiter.logs.length, 1);
    assert.ok(!limiter.logs.join('').includes('VERY_SECRET'));
    assert.ok(!limiter.logs.join('').includes('private.internal'));
    assert.equal(limiter.server.clients[0].config.enableOfflineQueue, false);
    assert.equal(limiter.server.clients[0].config.retryStrategy, null);
  });
}

test('requests during Redis cooldown use memory without reconnecting; Redis resumes after cooldown', async () => {
  const limiter = setup();
  limiter.server.fail = 'connect';
  await limiter.rateLimitIp(request(), 'LOGIN_IP');
  limiter.server.fail = null;
  limiter.clock.now += 4_000;
  await limiter.rateLimitIp(request(), 'LOGIN_IP');
  assert.equal(limiter.server.clients.length, 1);
  limiter.clock.now += 1_001;
  await limiter.rateLimitIp(request(), 'LOGIN_IP');
  assert.equal(limiter.server.clients.length, 2);
  assert.ok(limiter.server.calls.some(call => call[0] === 'eval'));
});

test('memory fallback bounds cardinality without discarding active counters and prunes expired counters', async () => {
  const limiter = setup({ redis: false });
  const memory = limiter.globals.__smashbookRateLimitV1.memory;
  for (let i = 0; i < 10_000; i++) memory.set(`seed:${i}`, { count: 1, expiresAt: 11_000 });
  await assert.rejects(limiter.rateLimitIp(request(), 'BOOKING_IP'), e => e.status === 503);
  assert.equal(memory.size, 10_000);
  limiter.clock.now = 11_000;
  await limiter.rateLimitIp(request(), 'BOOKING_IP');
  assert.equal(memory.size, 1);
});

test('invalid env overrides cannot disable limiting', async () => {
  const limiter = setup({ redis: false, env: { RATE_LIMIT_LOGIN_IDENTIFIER_MAX: '-1', RATE_LIMIT_LOGIN_IDENTIFIER_WINDOW_SECONDS: 'NaN' } });
  for (let i = 0; i < 8; i++) await limiter.rateLimitIdentifier('LOGIN_IDENTIFIER', 'user');
  await assert.rejects(limiter.rateLimitIdentifier('LOGIN_IDENTIFIER', 'user'), e => limited(e) && e.retryAfter === 900);
});

test('429/503 responses preserve auth/payment envelopes and carry Retry-After without cache', async () => {
  const limiter = setup({ redis: false });
  assert.equal(limiter.rateLimitErrorResponse(new Error('unrelated')), null);
  for (const status of [429, 503]) {
    const error = new limiter.RateLimitError(status, 11);
    for (const format of ['auth', 'payment']) {
      const response = limiter.rateLimitErrorResponse(error, format);
      assert.equal(response.status, status);
      assert.equal(response.headers.get('retry-after'), '11');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.json();
      if (format === 'auth') assert.equal(body.error.code, status === 429 ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE');
      else assert.deepEqual(body, { success: false, message: error.message });
    }
  }
});
