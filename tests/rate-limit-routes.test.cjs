const fs = require('node:fs');
const ts = require('typescript');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const compile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const errorModule = { exports: {} };
new Function('module', 'exports', compile('src/lib/payment-error.ts'))(errorModule, errorModule.exports);
const { PaymentError } = errorModule.exports;
const authValidationModule = { exports: {} };
new Function('require', 'module', 'exports', compile('src/lib/auth-validation.ts'))(
  require, authValidationModule, authValidationModule.exports,
);

function setup(file, options = {}) {
  const calls = { service: 0, cookies: 0, limits: [] };
  const session = { userId: 'user-1' };
  const env = { ...options.env };
  const limiterModule = { exports: {} };
  class UnavailableRedis { constructor() { throw new Error('unit-test: Redis unavailable'); } }
  new Function('require', 'module', 'exports', 'process', 'globalThis', 'console', compile('src/lib/rate-limit.ts'))(
    name => name === 'ioredis' ? UnavailableRedis : name === './payment-error' ? { PaymentError } : require(name),
    limiterModule, limiterModule.exports, { env }, {}, { warn() {} },
  );
  const limiter = limiterModule.exports;
  for (const policy of Object.keys(limiter.RATE_LIMIT_POLICIES)) env[`RATE_LIMIT_${policy}_MAX`] = '1';
  const service = async () => { calls.service++; return { id: 'new-1', rating: 5, comment: 'Sân tốt' }; };
  const authService = async () => { calls.service++; return { success: true, data: { id: 'user-1' } }; };
  const imports = {
    'next/server': { NextResponse: { json: (...args) => Response.json(...args) } },
    'next/headers': { cookies: () => ({ set: () => { calls.cookies++; } }) },
    '@/services/auth.service': { loginUser: authService, registerUser: authService },
    '@/lib/auth-token': { signSessionToken: () => 'unit-test-token', AUTH_COOKIE: { name: 'auth', maxAge: 60 } },
    '@/lib/auth-validation': authValidationModule.exports,
    '@/lib/http': {
      apiOk: data => Response.json({ ok: true, data }),
      apiError: (code, message, status) => Response.json({ ok: false, error: { code, message } }, { status }),
      handleApiError: error => Response.json({ message: error.message }, { status: 500 }),
    },
    '@/lib/rate-limit': {
      ...limiter,
      rateLimitIp: async (req, policy) => { calls.limits.push(policy); await limiter.rateLimitIp(req, policy); },
      rateLimitIdentifier: async (policy, value) => { calls.limits.push([policy, value]); await limiter.rateLimitIdentifier(policy, value); },
    },
    '@/lib/db': { db: { user: { findUnique: async () => ({ role: 'CUSTOMER', status: 'ACTIVE' }) }, verificationToken: { deleteMany: service } } },
    '@/lib/payment-session': { requirePaymentUser: async () => session.userId },
    '@/lib/admin-policy': { assertSameOrigin() {} },
    '@/lib/sepay': {
      PaymentError,
      paymentErrorResponse: error => Response.json({ success: false, message: error.message }, { status: error.status || 500 }),
      readPaymentBody: async req => Buffer.from(await req.arrayBuffer()),
    },
    '@/lib/booking-request': { bookingRequestSchema: { safeParse: value => ({ success: true, data: value }) } },
    '@/services/reservation.service': { createReservation: service, publicBooking: value => value, bookingDetails: {} },
    '@/services/partner.service': { validateAndQuoteOffer: service },
    '@/services/email.service': { sendEmailVerification: service, confirmEmailVerification: async () => { calls.service++; return { success: true }; } },
    '@/services/review.service': { submitBookingReview: service },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', compile(file))(
    name => name in imports ? imports[name] : require(name), mod, mod.exports,
  );
  const post = (body, ip = '203.0.113.1') => mod.exports.POST(new Request('https://example.test/api', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body),
  }), { params: { code: 'DATSAN123' } });
  return { calls, post, session };
}

const cases = [
  ['login', 'src/app/api/auth/login/route.ts', { identifier: 'user@example.test', password: 'Password1' }, 'LOGIN_IP', 200, 'auth'],
  ['register', 'src/app/api/auth/register/route.ts', { name: 'Test User', phone: '0912345678', password: 'Password1', email: 'user@example.test' }, 'REGISTER_IP', 200, 'auth'],
  ['offers', 'src/app/api/offers/validate/route.ts', { code: 'OFFER', venueId: 'v', courtSubtotal: 100000 }, 'OFFERS_IP', 200, 'payment'],
  ['verify email', 'src/app/api/auth/verify-email/route.ts', { action: 'send', email: 'user@example.test' }, 'VERIFY_EMAIL_IP', 200, 'payment'],
  ['bookings', 'src/app/api/bookings/route.ts', {}, 'BOOKING_IP', 201, 'payment'],
  ['reviews', 'src/app/api/bookings/[code]/review/route.ts', { rating: 5, comment: 'Sân tốt' }, 'REVIEW_IP', 200, 'payment'],
];

for (const [name, file, body, policy, success, format] of cases) {
  test(`${name}: IP throttle returns 429 + Retry-After before the second side effect`, async () => {
    const route = setup(file);
    assert.equal((await route.post(body)).status, success);
    const response = await route.post(body);
    assert.equal(response.status, 429);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assert.equal(route.calls.service, 1);
    assert.equal(route.calls.limits.filter(value => value === policy).length, 2);
    const result = await response.json();
    if (format === 'auth') assert.equal(result.error.code, 'RATE_LIMITED');
    else assert.equal(result.success, false);
    if (format === 'auth') assert.equal(route.calls.cookies, 1);
  });
  if (name !== 'offers') {
    test(`${name}: identifier/user throttle survives changing the IP`, async () => {
      const route = setup(file);
      assert.equal((await route.post(body)).status, success);
      const response = await route.post(body, '203.0.113.2');
      assert.equal(response.status, 429);
      assert.ok(Number(response.headers.get('retry-after')) > 0);
      assert.equal(route.calls.service, 1);
    });
  }
}

test('register: shared email remains limited across different phones and IPs', async () => {
  const [, file, body] = cases.find(item => item[0] === 'register');
  const route = setup(file);
  assert.equal((await route.post(body)).status, 200);
  assert.equal((await route.post({ ...body, phone: '0987654321' }, '203.0.113.2')).status, 429);
  assert.equal(route.calls.service, 1);
});

test('verify email: shared destination is limited across different users and IPs', async () => {
  const [, file, body] = cases.find(item => item[0] === 'verify email');
  const route = setup(file);
  assert.equal((await route.post(body)).status, 200);
  route.session.userId = 'user-2';
  assert.equal((await route.post(body, '203.0.113.2')).status, 429);
  assert.equal(route.calls.service, 1);
});

test('verify email: confirmation/cancellation do not consume resend limits', async () => {
  const [, file, body] = cases.find(item => item[0] === 'verify email');
  const route = setup(file);
  for (const payload of [{ action: 'confirm', token: 'unit-token' }, { action: 'confirm', token: 'unit-token' }, { action: 'cancel' }]) {
    assert.equal((await route.post(payload)).status, 200);
  }
  assert.equal(route.calls.limits.length, 0);
  assert.equal((await route.post(body)).status, 200);
});

test('login: unavailable Redis returns auth 503 without password work or session cookie', async () => {
  const [, file, body] = cases.find(item => item[0] === 'login');
  const route = setup(file, { env: { REDIS_URL: 'redis://unit.invalid' } });
  const response = await route.post(body);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.equal((await response.json()).error.code, 'SERVICE_UNAVAILABLE');
  assert.equal(route.calls.service, 0);
  assert.equal(route.calls.cookies, 0);
});

test('register: unavailable Redis fails open and allows existing registration flow', async () => {
  const [, file, body] = cases.find(item => item[0] === 'register');
  const route = setup(file, { env: { REDIS_URL: 'redis://unit.invalid' } });
  assert.equal((await route.post(body)).status, 200);
  assert.equal(route.calls.service, 1);
});
