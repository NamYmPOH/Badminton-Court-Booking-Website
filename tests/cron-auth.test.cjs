const fs = require('node:fs');
const crypto = require('node:crypto');
const ts = require('typescript');
const assert = require('node:assert/strict');
const { test } = require('node:test');

function setup(options = {}) {
  const { environment = 'production', fail = false } = options;
  const secret = Object.hasOwn(options, 'secret') ? options.secret : 'cron-secret-for-tests';
  const calls = { sessions: 0, cleanup: 0, comparisons: 0 };
  const db = {};
  class PaymentError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const mocks = {
    'node:crypto': {
      timingSafeEqual: (a, b) => { calls.comparisons++; return crypto.timingSafeEqual(a, b); },
    },
    'next/server': { NextResponse: { json: (...args) => Response.json(...args) } },
    '@/lib/db': { db },
    '@/lib/sepay': {
      PaymentError,
      paymentErrorResponse: error => Response.json({ success: false, message: error.status ? error.message : 'Lỗi xử lý.' }, { status: error.status || 500 }),
    },
    '@/services/venue-session.service': {
      processOverdueAndCompletions: async client => {
        assert.equal(client, db);
        calls.sessions++;
        if (fail) throw Error('fixture failure');
        return { completed: 2 };
      },
    },
    '@/services/booking-cleanup.service': {
      cleanupExpiredBookings: async client => { assert.equal(client, db); calls.cleanup++; return { expired: 3 }; },
    },
  };
  const source = ts.transpileModule(fs.readFileSync(require.resolve('../src/app/api/cron/venue-sessions/route.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const compiled = { exports: {} };
  new Function('require', 'exports', 'module', 'process', source)(
    name => { if (!(name in mocks)) throw Error(`Unexpected import: ${name}`); return mocks[name]; },
    compiled.exports, compiled, { env: { CRON_SECRET: secret, NODE_ENV: environment } },
  );
  return { ...compiled.exports, calls };
}

function request(method, authorization, query = '') {
  return new Request(`https://example.test/api/cron/venue-sessions${query}`, {
    method,
    headers: authorization === undefined ? {} : { authorization },
  });
}

for (const method of ['GET', 'POST']) {
  test(`cron ${method}: thiếu secret luôn trả 503 và không chạy tác vụ`, async () => {
    for (const environment of ['production', 'development', 'test']) {
      for (const secret of ['', ' ', undefined]) {
        const env = setup({ secret, environment });
        const response = await env[method](request(method, 'Bearer anything'));
        assert.equal(response.status, 503);
        assert.match((await response.json()).message, /chưa được cấu hình/);
        assert.match(response.headers.get('cache-control'), /no-store/);
        assert.deepEqual(env.calls, { sessions: 0, cleanup: 0, comparisons: 0 });
      }
    }
  });

  test(`cron ${method}: từ chối thiếu/sai Bearer và bỏ hoàn toàn query key`, async () => {
    for (const authorization of [undefined, 'Bearer wrong', 'Basic cron-secret-for-tests', 'bearer cron-secret-for-tests', 'Bearer cron-secret-for-testS', 'Bearer éron-secret-for-test']) {
      const env = setup();
      const response = await env[method](request(method, authorization, '?key=cron-secret-for-tests'));
      assert.equal(response.status, 401);
      assert.equal(env.calls.sessions, 0);
      assert.equal(env.calls.cleanup, 0);
      assert.equal((await response.json()).success, false);
      assert.match(response.headers.get('cache-control'), /no-store/);
    }
  });

  test(`cron ${method}: Bearer đúng chạy hai tác vụ và dùng timingSafeEqual`, async () => {
    const env = setup();
    const response = await env[method](request(method, 'Bearer cron-secret-for-tests', '?key=wrong'));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.success, true);
    assert.equal(data.completed, 2);
    assert.deepEqual(data.cleanup, { expired: 3 });
    assert.ok(Number.isFinite(Date.parse(data.timestamp)));
    assert.deepEqual(env.calls, { sessions: 1, cleanup: 1, comparisons: 1 });
    assert.match(response.headers.get('cache-control'), /no-store/);
  });
}

test('cron: dùng độ dài UTF-8, không lỗi 500 với Unicode khác số bytes', async () => {
  const env = setup({ secret: 'é' });
  const response = await env.GET({ headers: { get: () => 'Bearer a' } });
  assert.equal(response.status, 401);
  assert.deepEqual(env.calls, { sessions: 0, cleanup: 0, comparisons: 0 });
  const valid = await env.GET({ headers: { get: () => 'Bearer é' } });
  assert.equal(valid.status, 200);
  assert.equal(env.calls.comparisons, 1);
});

test('cron: lỗi service không được báo thành công', async () => {
  const env = setup({ fail: true });
  const response = await env.GET(request('GET', 'Bearer cron-secret-for-tests'));
  assert.equal(response.status, 500);
  assert.equal((await response.json()).success, false);
  assert.match(response.headers.get('cache-control'), /no-store/);
});

test('cron: Vercel chạy một lần mỗi ngày, 18:00 UTC tức 01:00 Asia/Saigon', () => {
  const config = JSON.parse(fs.readFileSync(require.resolve('../vercel.json'), 'utf8'));
  assert.deepEqual(config.crons, [{ path: '/api/cron/venue-sessions', schedule: '0 18 * * *' }]);
});
