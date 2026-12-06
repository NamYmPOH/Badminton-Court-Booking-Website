const fs = require('node:fs');
const ts = require('typescript');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const TEST_SECRET = 'unit-test-session-secret-32-characters-never-production';
function load(file, imports = {}, env = { AUTH_SECRET: TEST_SECRET }) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', 'process', 'console', code)(name => {
    if (Object.hasOwn(imports, name)) return imports[name];
    if (['crypto', 'node:crypto', 'zod'].includes(name)) return require(name);
    throw new Error(`Unexpected real dependency in auth mock: ${name}`);
  }, mod, mod.exports, { env }, { error() {} });
  return mod.exports;
}
const { PaymentError } = load('src/lib/payment-error.ts');

function signedPayload(payload, secret = TEST_SECRET) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${data}.${crypto.createHmac('sha256', secret).update(data).digest('base64url')}`;
}
const futureExpiry = () => Math.floor(Date.now() / 1000) + 600;

function setup(options = {}) {
  const env = { AUTH_SECRET: TEST_SECRET, ...options.env };
  const tokens = load('src/lib/auth-token.ts', {}, env);
  const state = {
    user: {
      id: 'user-1', name: 'Test User', phone: '0912345678', email: 'user@example.test',
      emailVerified: new Date('2026-01-01T00:00:00Z'), role: 'CUSTOMER', status: 'ACTIVE',
      tokenVersion: 0, passwordHash: 'unit-password-hash', loyaltyPoints: 0, image: null,
    },
    failRead: false, failCommit: false,
  };
  const calls = { reads: [], transactionOptions: [], updates: 0, commits: 0, cleared: [], issued: [] };
  const cookie = { value: tokens.signSessionToken('user-1', 0) };
  const project = (record, select) => {
    if (!record) return null;
    if (!select) return structuredClone(record);
    return Object.fromEntries(Object.keys(select).filter(key => select[key]).map(key => [key, structuredClone(record[key])]));
  };
  const read = async (query, record = state.user) => {
    calls.reads.push(query);
    if (state.failRead) throw new Error('unit-db-unavailable');
    return project(query.where?.id && query.where.id !== record?.id ? null : record, query.select);
  };
  let queue = Promise.resolve();
  const db = {
    user: {
      findUnique: query => read(query),
      findFirst: query => read(query),
      create: async query => project({ ...state.user, ...query.data, tokenVersion: 0 }, query.select),
    },
    $transaction(work, transactionOptions) {
      calls.transactionOptions.push(transactionOptions);
      const execute = async () => {
        let draft = structuredClone(state.user);
        const tx = { user: {
          findUnique: query => read(query, draft),
          update: async query => {
            calls.updates++;
            assert.equal(query.where.id, draft.id);
            for (const [key, value] of Object.entries(query.data)) {
              draft[key] = value && typeof value === 'object' && 'increment' in value ? draft[key] + value.increment : value;
            }
            return project(draft, query.select);
          },
        } };
        const result = await work(tx);
        if (state.failCommit) throw new Error('unit-commit-failed');
        state.user = draft;
        calls.commits++;
        return result;
      };
      const pending = queue.then(execute, execute);
      queue = pending.catch(() => {});
      return pending;
    },
  };
  const cookieApi = {
    get: () => cookie.value ? { value: cookie.value } : undefined,
    set(name, value, settings) {
      if (settings?.maxAge === 0 || !value) { calls.cleared.push({ name, value, settings }); cookie.value = undefined; }
      else { calls.issued.push({ name, value, settings }); cookie.value = value; }
    },
    delete(name) { calls.cleared.push({ name }); cookie.value = undefined; },
  };
  const headers = { cookies: () => cookieApi };
  const service = load('src/services/auth.service.ts', {
    '../lib/db': { db },
    bcryptjs: { hash: async () => 'unit-password-hash', compare: async password => password === 'Password1' },
  }, env);
  const authValidation = load('src/lib/auth-validation.ts', {}, env);
  const common = {
    'next/headers': headers,
    './auth-token': tokens,
    '@/lib/auth-token': tokens,
    '@/lib/auth-validation': authValidation,
    '@/services/auth.service': service,
    './db': { db },
    '@/lib/db': { db },
    './sepay': { PaymentError },
    '@/lib/sepay': { PaymentError, paymentErrorResponse: error => Response.json({ success: false, message: error.message }, { status: error.status || 500 }) },
    '@/lib/http': {
      apiOk: data => Response.json({ ok: true, data }),
      apiError: (code, message, status) => Response.json({ ok: false, error: { code, message } }, { status }),
      handleApiError: error => Response.json({ ok: false, error: { message: error.message } }, { status: error.statusCode || error.status || 500 }),
    },
  };
  const session = load('src/lib/auth-session.ts', common, env);
  const payment = load('src/lib/payment-session.ts', common, env);
  const me = load('src/app/api/auth/me/route.ts', common, env);
  const serializable = load('src/lib/transaction.ts', {
    '@prisma/client': { Prisma: { TransactionIsolationLevel: { Serializable: 'Serializable' } } },
  }, env);
  const adminPolicy = load('src/lib/admin-policy.ts', {
    './sepay': { PaymentError }, './booking-payment': load('src/lib/booking-payment.ts'),
  }, env);
  const logoutAll = () => load('src/app/api/auth/logout-all/route.ts', {
    ...common, '@/lib/admin-policy': adminPolicy, '@/lib/transaction': serializable,
  }, env);
  const authRoute = kind => load(`src/app/api/auth/${kind}/route.ts`, {
    ...common,
    '@/lib/rate-limit': { rateLimitIp: async () => {}, rateLimitIdentifier: async () => {}, rateLimitErrorResponse: () => null },
  }, env);
  return { tokens, service, session, payment, me, logoutAll, authRoute, state, cookie, calls, env };
}

test('session token contains required version; tampering, legacy and invalid claims are rejected', () => {
  const tokens = load('src/lib/auth-token.ts');
  const token = tokens.signSessionToken('user-1', 7);
  const payload = tokens.verifySessionToken(token);
  assert.equal(payload.userId, 'user-1');
  assert.equal(payload.tokenVersion, 7);
  assert.ok(payload.exp > Math.floor(Date.now() / 1000));
  assert.equal(tokens.verifySessionToken(`${token}tampered`), null);
  assert.equal(tokens.verifySessionToken(`${token}.extra`), null);
  assert.equal(tokens.verifySessionToken('invalid'), null);
  assert.equal(tokens.verifySessionToken(signedPayload({ userId: 'user-1', exp: futureExpiry() })), null, 'legacy token has no version');
  for (const tokenVersion of [undefined, -1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(tokens.verifySessionToken(signedPayload({ userId: 'user-1', tokenVersion, exp: futureExpiry() })), null);
    assert.throws(() => tokens.signSessionToken('user-1', tokenVersion));
  }
  for (const patch of [{ exp: 0 }, { exp: Math.floor(Date.now() / 1000) }, { exp: '9999999999' }, { exp: Number.MAX_SAFE_INTEGER + 1 }, { userId: '' }, { userId: null }]) {
    assert.equal(tokens.verifySessionToken(signedPayload({ userId: 'user-1', tokenVersion: 0, exp: futureExpiry(), ...patch })), null);
  }
});

test('all token operations require a configured secret of at least 32 characters', () => {
  const token = load('src/lib/auth-token.ts').signSessionToken('user-1', 0);
  for (const secret of [undefined, '', 'a'.repeat(31)]) {
    const tokens = load('src/lib/auth-token.ts', {}, { AUTH_SECRET: secret });
    assert.throws(() => tokens.signSessionToken('user-1', 0));
    assert.equal(tokens.verifySessionToken(token), null);
  }
  assert.ok(load('src/lib/auth-token.ts', {}, { AUTH_SECRET: 'a'.repeat(32) }).signSessionToken('user-1', 0));
});

test('getSession, requirePaymentUser and auth/me accept current version and reject it immediately after DB increment', async () => {
  const app = setup();
  assert.equal((await app.session.getSession()).user.id, 'user-1');
  assert.equal(await app.payment.requirePaymentUser(), 'user-1');
  assert.equal((await (await app.me.GET()).json()).data.user.id, 'user-1');
  app.state.user.tokenVersion++;
  assert.equal(await app.session.getSession(), null);
  await assert.rejects(app.payment.requirePaymentUser(), error => error.status === 401);
  assert.equal((await (await app.me.GET()).json()).data.user, null);
  app.cookie.value = app.tokens.signSessionToken('user-1', app.state.user.tokenVersion);
  assert.equal((await app.session.getSession()).user.id, 'user-1');
  assert.equal(await app.payment.requirePaymentUser(), 'user-1');
  assert.equal((await (await app.me.GET()).json()).data.user.id, 'user-1');
});

test('all three auth gates reject blocked, deleted, legacy and absent sessions', async () => {
  for (const change of [
    app => { app.state.user.status = 'BLOCKED'; },
    app => { app.state.user = null; },
    app => { app.cookie.value = signedPayload({ userId: 'user-1', exp: futureExpiry() }); },
    app => { app.cookie.value = undefined; },
  ]) {
    const app = setup();
    change(app);
    assert.equal(await app.session.getSession(), null);
    await assert.rejects(app.payment.requirePaymentUser(), error => error.status === 401);
    assert.equal((await (await app.me.GET()).json()).data.user, null);
  }
});

test('DB failures never create an authenticated session; auth/me explicitly returns 503', async () => {
  const app = setup();
  app.state.failRead = true;
  assert.equal(await app.session.getSession(), null);
  await assert.rejects(app.payment.requirePaymentUser());
  const response = await app.me.GET();
  assert.equal(response.status, 503);
  assert.equal((await response.json()).ok, false);
});

test('auth service keeps tokenVersion in private login/register envelope and excludes it from public users', async () => {
  const app = setup();
  app.state.user.tokenVersion = 4;
  const login = await app.service.loginUser({ identifier: 'user@example.test', password: 'Password1' });
  assert.equal(login.success, true);
  assert.equal(login.tokenVersion, 4);
  assert.ok(!Object.hasOwn(login.data, 'tokenVersion'));
  assert.ok(!Object.hasOwn(login.data, 'passwordHash'));
  const register = await app.service.registerUser({ name: 'Test User', phone: '0912345678', password: 'Password1', email: 'user@example.test' });
  assert.equal(register.success, true);
  assert.equal(register.tokenVersion, 0);
  assert.ok(!Object.hasOwn(register.data, 'tokenVersion'));
  assert.ok(!Object.hasOwn(register.data, 'passwordHash'));
  const user = await app.service.getUserById('user-1', 4);
  assert.equal(user.id, 'user-1');
  assert.ok(!Object.hasOwn(user, 'tokenVersion'));
  assert.ok(!Object.hasOwn(user, 'passwordHash'));
  assert.equal(await app.service.getUserById('user-1', 3), null);
});

test('actual login/register routes issue cookies using private service version and keep public response clean', async () => {
  for (const kind of ['login', 'register']) {
    const app = setup();
    app.state.user.tokenVersion = 4;
    const body = kind === 'login'
      ? { identifier: 'user@example.test', password: 'Password1' }
      : { name: 'Test User', phone: '0912345678', password: 'Password1', email: 'user@example.test' };
    const response = await app.authRoute(kind).POST(new Request(`https://example.test/api/auth/${kind}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.data.user.id, 'user-1');
    assert.ok(!Object.hasOwn(result.data.user, 'tokenVersion'));
    assert.ok(!Object.hasOwn(result.data.user, 'passwordHash'));
    assert.equal(app.calls.issued.length, 1);
    const issued = app.calls.issued[0];
    assert.equal(issued.name, app.tokens.AUTH_COOKIE.name);
    assert.equal(issued.settings.httpOnly, true);
    assert.equal(app.tokens.verifySessionToken(issued.value).tokenVersion, kind === 'login' ? 4 : 0);
  }
});

test('server env rejects 16/31-character auth secrets and accepts 32 characters using fake configuration', () => {
  for (const length of [16, 31, 32]) {
    const config = load('src/lib/env.ts', {}, {
      DATABASE_URL: 'postgresql://unit:unit@127.0.0.1:1/unit', AUTH_SECRET: 'a'.repeat(length),
    });
    if (length < 32) assert.throws(() => config.getServerEnv());
    else assert.equal(config.getServerEnv().AUTH_SECRET.length, 32);
  }
});

const logoutRequest = (headers = {}) => new Request('https://example.test/api/auth/logout-all', {
  method: 'POST', headers: { origin: 'https://example.test', ...headers },
});

test('logout-all atomically increments version, clears cookie after commit and rejects replay', async () => {
  const app = setup();
  const oldToken = app.cookie.value;
  const route = app.logoutAll();
  const response = await route.POST(logoutRequest());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.loggedOut, true);
  assert.equal(app.state.user.tokenVersion, 1);
  assert.equal(app.calls.commits, 1);
  assert.equal(app.calls.cleared.length, 1);
  assert.equal(app.calls.cleared[0].name, app.tokens.AUTH_COOKIE.name);
  assert.equal(app.calls.transactionOptions[0].isolationLevel, 'Serializable');
  app.cookie.value = oldToken;
  assert.equal((await route.POST(logoutRequest())).status, 401);
  assert.equal(app.state.user.tokenVersion, 1);
  assert.equal(await app.session.getSession(), null);
  await assert.rejects(app.payment.requirePaymentUser(), error => error.status === 401);
  assert.equal((await (await app.me.GET()).json()).data.user, null);
  app.cookie.value = app.tokens.signSessionToken('user-1', 1);
  assert.equal(await app.payment.requirePaymentUser(), 'user-1');
});

test('logout-all denies cross-site requests before writing or clearing the cookie', async () => {
  for (const headers of [{ origin: 'https://attacker.test' }, { 'sec-fetch-site': 'cross-site' }]) {
    const app = setup();
    const response = await app.logoutAll().POST(logoutRequest(headers));
    assert.equal(response.status, 403);
    assert.equal(app.state.user.tokenVersion, 0);
    assert.equal(app.calls.updates, 0);
    assert.equal(app.calls.cleared.length, 0);
  }
});

test('logout-all failed transaction rolls back version and keeps the current session usable', async () => {
  const app = setup();
  app.state.failCommit = true;
  const response = await app.logoutAll().POST(logoutRequest());
  assert.equal(response.status, 500);
  assert.equal(app.state.user.tokenVersion, 0);
  assert.equal(app.calls.commits, 0);
  assert.equal(app.calls.cleared.length, 0);
  assert.equal(await app.payment.requirePaymentUser(), 'user-1');
});

test('two simultaneous logout-all calls cannot increment twice using the same old session', async () => {
  const app = setup();
  const route = app.logoutAll();
  const responses = await Promise.all([route.POST(logoutRequest()), route.POST(logoutRequest())]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 401]);
  assert.equal(app.state.user.tokenVersion, 1);
  assert.equal(app.calls.updates, 1);
});
