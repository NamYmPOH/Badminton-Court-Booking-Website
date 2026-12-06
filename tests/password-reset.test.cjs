const fs = require("node:fs");
const ts = require("typescript");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const bcrypt = require("bcryptjs");

const TEST_SECRET = "unit-test-session-secret-32-characters-never-production";
const TEST_RESEND_KEY = "re_unit_test_secret_key_never_log";

function compileTs(file, isTsx = false) {
  return ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      ...(isTsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
    },
  }).outputText;
}

function load(
  file,
  imports = {},
  env = { AUTH_SECRET: TEST_SECRET },
  logger = console,
  sandboxGlobal = {}
) {
  const code = compileTs(file, file.endsWith(".tsx"));
  const mod = { exports: {} };
  new Function("require", "module", "exports", "process", "console", "globalThis", code)(
    (name) => {
      if (Object.hasOwn(imports, name)) return imports[name];
      if (
        ["crypto", "node:crypto", "node:net", "zod", "bcryptjs", "react/jsx-runtime"].includes(name)
      ) {
        return require(name);
      }
      throw new Error(`Unexpected dependency in password-reset test: ${name}`);
    },
    mod,
    mod.exports,
    { env },
    logger,
    sandboxGlobal
  );
  return mod.exports;
}

function setupHarness(options = {}) {
  const env = {
    NODE_ENV: "test",
    AUTH_SECRET: TEST_SECRET,
    RESEND_API_KEY: TEST_RESEND_KEY,
    SYSTEM_SENDER_EMAIL: "noreply@smashbook.test",
    NEXTAUTH_URL: "https://smashbook.test",
    ...options.env,
  };

  const logs = [];
  const captureConsole = {
    log: (...args) => logs.push(args.join(" ")),
    warn: (...args) => logs.push(args.join(" ")),
    error: (...args) => logs.push(args.join(" ")),
  };

  const state = {
    users: [
      {
        id: "user-verified",
        name: "Người Dùng Hợp Lệ",
        phone: "0912345678",
        email: "player@example.test",
        emailVerified: new Date("2026-01-01T00:00:00Z"),
        passwordHash: bcrypt.hashSync("OldPass123", 4),
        tokenVersion: 2,
        role: "CUSTOMER",
        status: "ACTIVE",
        loyaltyPoints: 0,
        image: null,
      },
      {
        id: "user-unverified",
        name: "Chưa Xác Minh",
        phone: "0912345679",
        email: "unverified@example.test",
        emailVerified: null,
        passwordHash: bcrypt.hashSync("OldPass123", 4),
        tokenVersion: 0,
        role: "CUSTOMER",
        status: "ACTIVE",
        loyaltyPoints: 0,
        image: null,
      },
      {
        id: "user-blocked",
        name: "Bị Khóa",
        phone: "0912345680",
        email: "blocked@example.test",
        emailVerified: new Date("2026-01-01T00:00:00Z"),
        passwordHash: bcrypt.hashSync("OldPass123", 4),
        tokenVersion: 0,
        role: "CUSTOMER",
        status: "BLOCKED",
        loyaltyPoints: 0,
        image: null,
      },
    ],
    resetRequests: [],
  };

  const emailsSent = [];
  const fetchImpl =
    options.fetchImpl ??
    (async (url, init) => {
      emailsSent.push({
        url,
        headers: init.headers,
        body: JSON.parse(init.body),
      });
      return new Response(JSON.stringify({ id: `re_msg_${emailsSent.length}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

  const matches = (row, where = {}) =>
    Object.entries(where).every(([key, value]) => {
      if (key === "OR" && Array.isArray(value)) {
        return value.some((sub) => matches(row, sub));
      }
      if (value && typeof value === "object" && !(value instanceof Date)) {
        if ("not" in value) {
          return value.not === null ? row[key] !== null : row[key] !== value.not;
        }
        if ("gt" in value) {
          return row[key] != null && new Date(row[key]).getTime() > new Date(value.gt).getTime();
        }
        return true;
      }
      if (value instanceof Date) {
        return row[key] != null && new Date(row[key]).getTime() === value.getTime();
      }
      return row[key] === value;
    });

  const project = (row, select) => {
    if (!row) return null;
    if (!select) return structuredClone(row);
    return Object.fromEntries(
      Object.keys(select)
        .filter((k) => select[k])
        .map((k) => [k, structuredClone(row[k])])
    );
  };

  const client = (s) => ({
    user: {
      findUnique: async ({ where, select }) => {
        const found = s.users.find(
          (u) => (!where.id || u.id === where.id) && (!where.email || u.email === where.email)
        );
        return project(found || null, select);
      },
      findFirst: async ({ where, select }) => {
        const found = s.users.find((u) => matches(u, where));
        return project(found || null, select);
      },
      update: async ({ where, data, select }) => {
        const row = s.users.find((u) => matches(u, where));
        if (!row) throw new Error("User missing");
        for (const [k, v] of Object.entries(data)) {
          row[k] = v && typeof v === "object" && "increment" in v ? row[k] + v.increment : v;
        }
        return project(row, select);
      },
      updateMany: async ({ where, data }) => {
        const found = s.users.filter((u) => matches(u, where));
        for (const row of found) {
          for (const [k, v] of Object.entries(data)) {
            row[k] = v && typeof v === "object" && "increment" in v ? row[k] + v.increment : v;
          }
        }
        return { count: found.length };
      },
    },
    passwordResetRequest: {
      findUnique: async ({ where, select }) => {
        const found = s.resetRequests.find(
          (r) =>
            (!where.id || r.id === where.id) &&
            (!where.tokenHash || r.tokenHash === where.tokenHash)
        );
        return project(found || null, select);
      },
      create: async ({ data, select }) => {
        if (s.resetRequests.some((r) => r.tokenHash === data.tokenHash)) {
          const err = new Error("Unique violation");
          err.code = "P2002";
          throw err;
        }
        const row = {
          id: `pr_${s.resetRequests.length + 1}`,
          usedAt: null,
          invalidatedAt: null,
          createdAt: new Date(),
          ...data,
        };
        s.resetRequests.push(row);
        return project(row, select);
      },
      updateMany: async ({ where, data }) => {
        const found = s.resetRequests.filter((r) => matches(r, where));
        for (const row of found) {
          Object.assign(row, data);
        }
        return { count: found.length };
      },
    },
  });

  let txQueue = Promise.resolve();
  const db = {
    ...client(state),
    get user() {
      return client(state).user;
    },
    get passwordResetRequest() {
      return client(state).passwordResetRequest;
    },
    $transaction(work, txOptions) {
      assert.equal(txOptions.isolationLevel, "Serializable");
      const task = txQueue.then(async () => {
        const draft = structuredClone(state);
        const result = await work(client(draft));
        state.users = draft.users;
        state.resetRequests = draft.resetRequests;
        return result;
      });
      txQueue = task.catch(() => {});
      return task;
    },
  };

  const authValidation = load("src/lib/auth-validation.ts", {}, env, captureConsole);
  const resendEmail = load("src/lib/resend-email.ts", {}, env, captureConsole);
  const paymentErrorMod = load("src/lib/payment-error.ts", {}, env, captureConsole);
  const serializableMod = load(
    "src/lib/transaction.ts",
    { "@prisma/client": { Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } } } },
    env,
    captureConsole
  );

  const resetService = load(
    "src/services/password-reset.service.ts",
    {
      "../lib/auth-validation": authValidation,
      "../lib/resend-email": {
        ...resendEmail,
        sendEmailViaResend: (input) =>
          resendEmail.sendEmailViaResend({ ...input, fetchImpl, env }),
      },
      "../lib/transaction": serializableMod,
    },
    env,
    captureConsole
  );

  const authService = load(
    "src/services/auth.service.ts",
    { "../lib/db": { db } },
    env,
    captureConsole
  );
  const authToken = load("src/lib/auth-token.ts", {}, env, captureConsole);

  class UnavailableRedis {
    constructor() {
      throw new Error("no redis in unit test");
    }
  }
  const sandboxGlobal = {};
  const limiter = load(
    "src/lib/rate-limit.ts",
    {
      ioredis: UnavailableRedis,
      "./payment-error": paymentErrorMod,
    },
    env,
    captureConsole,
    sandboxGlobal
  );

  const clearedCookies = [];
  const commonRouteImports = {
    "next/headers": {
      cookies: () => ({
        set: (name, value, settings) => clearedCookies.push({ name, value, settings }),
      }),
    },
    "@/lib/db": { db },
    "@/lib/admin-policy": {
      assertSameOrigin: (req) => {
        const origin = req.headers.get("origin");
        if (origin && origin !== new URL(req.url).origin) {
          throw new paymentErrorMod.PaymentError(403, "Yêu cầu không đến từ website này.");
        }
      },
    },
    "@/lib/auth-token": authToken,
    "@/lib/auth-validation": authValidation,
    "@/lib/http": {
      apiOk: (data) => Response.json({ ok: true, data }),
      apiError: (code, message, status, fields) =>
        Response.json({ ok: false, error: { code, message, ...(fields ? { fields } : {}) } }, { status }),
    },
    "@/lib/rate-limit": limiter,
    "@/lib/sepay": { PaymentError: paymentErrorMod.PaymentError },
    "@/services/password-reset.service": resetService,
  };

  const forgotRoute = load(
    "src/app/api/auth/forgot-password/route.ts",
    commonRouteImports,
    env,
    captureConsole
  );
  const resetRoute = load(
    "src/app/api/auth/reset-password/route.ts",
    commonRouteImports,
    env,
    captureConsole
  );

  return {
    state,
    db,
    emailsSent,
    logs,
    clearedCookies,
    authValidation,
    resendEmail,
    resetService,
    authService,
    authToken,
    forgotRoute,
    resetRoute,
  };
}

function makePost(url, body, ip = "198.51.100.10") {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: new URL(url).origin,
      "x-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  });
}

test("shared password rules validate register and forgot-password consistently with specific field errors", async () => {
  const app = setupHarness();
  const badCases = [
    { email: "not-an-email", password: "NewPass123", confirmPassword: "NewPass123", field: "email" },
    { email: "player@example.test", password: "short1", confirmPassword: "short1", field: "password" },
    { email: "player@example.test", password: "onlyletters", confirmPassword: "onlyletters", field: "password" },
    { email: "player@example.test", password: "12345678", confirmPassword: "12345678", field: "password" },
    { email: "player@example.test", password: "NewPass123", confirmPassword: "OtherPass123", field: "confirmPassword" },
  ];

  for (const item of badCases) {
    const res = await app.forgotRoute.POST(
      makePost("https://smashbook.test/api/auth/forgot-password", item)
    );
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.error.code, "VALIDATION_ERROR");
    assert.ok(json.error.fields[item.field], `Expected error for field ${item.field}`);
  }
  assert.equal(app.emailsSent.length, 0);
  assert.equal(app.state.resetRequests.length, 0);
});

test("forgot-password normalizes email and returns identical neutral message for eligible, unknown, unverified and blocked emails", async () => {
  const app = setupHarness();
  const emails = [
    "  PLAYER@Example.TEST ",
    "unknown@example.test",
    "unverified@example.test",
    "blocked@example.test",
  ];
  const responses = [];
  for (let i = 0; i < emails.length; i++) {
    const res = await app.forgotRoute.POST(
      makePost(
        "https://smashbook.test/api/auth/forgot-password",
        {
          email: emails[i],
          password: "NewPassword1",
          confirmPassword: "NewPassword1",
        },
        `198.51.100.${20 + i}`
      )
    );
    assert.equal(res.status, 200);
    responses.push(await res.json());
  }

  for (const body of responses) {
    assert.deepEqual(body, {
      ok: true,
      data: {
        message: "Nếu email đủ điều kiện, bạn sẽ nhận được thư xác nhận đặt lại mật khẩu.",
      },
    });
  }
  assert.equal(app.emailsSent.length, 1);
  assert.equal(app.state.resetRequests.length, 1);
  assert.equal(app.state.resetRequests[0].email, "player@example.test");
});

test("forgot-password enforces IP and normalized-email rate limits", async () => {
  const app = setupHarness({
    env: {
      RATE_LIMIT_FORGOT_PASSWORD_IP_MAX: "2",
      RATE_LIMIT_FORGOT_PASSWORD_IDENTIFIER_MAX: "2",
    },
  });

  // Same IP exceeds limit at 3rd request even with different emails
  for (let i = 0; i < 2; i++) {
    const okRes = await app.forgotRoute.POST(
      makePost(
        "https://smashbook.test/api/auth/forgot-password",
        { email: `missing${i}@example.test`, password: "NewPassword1", confirmPassword: "NewPassword1" },
        "203.0.113.55"
      )
    );
    assert.equal(okRes.status, 200);
  }
  const ipBlocked = await app.forgotRoute.POST(
    makePost(
      "https://smashbook.test/api/auth/forgot-password",
      { email: "missing9@example.test", password: "NewPassword1", confirmPassword: "NewPassword1" },
      "203.0.113.55"
    )
  );
  assert.equal(ipBlocked.status, 429);
  assert.ok(Number(ipBlocked.headers.get("retry-after")) > 0);

  // Same normalized email across different IPs exceeds identifier limit
  for (const [ip, addr] of [
    ["203.0.113.60", "PLAYER@example.test"],
    ["203.0.113.61", " player@EXAMPLE.test "],
  ]) {
    const res = await app.forgotRoute.POST(
      makePost(
        "https://smashbook.test/api/auth/forgot-password",
        { email: addr, password: "NewPassword1", confirmPassword: "NewPassword1" },
        ip
      )
    );
    assert.equal(res.status, 200);
  }
  const emailBlocked = await app.forgotRoute.POST(
    makePost(
      "https://smashbook.test/api/auth/forgot-password",
      { email: "player@example.test", password: "NewPassword1", confirmPassword: "NewPassword1" },
      "203.0.113.62"
    )
  );
  assert.equal(emailBlocked.status, 429);
});

test("reset email uses HTTPS origin, token-only link, hashed token & password, 15m TTL, no tracking, and hides secrets from logs", async () => {
  const app = setupHarness();
  const secretPass = "SuperSecret99";
  await app.forgotRoute.POST(
    makePost("https://smashbook.test/api/auth/forgot-password", {
      email: "player@example.test",
      password: secretPass,
      confirmPassword: secretPass,
    })
  );

  assert.equal(app.emailsSent.length, 1);
  const sent = app.emailsSent[0];
  assert.equal(sent.body.to[0], "player@example.test");
  assert.ok(sent.body.html.includes("Xác nhận đặt lại mật khẩu"));
  assert.ok(sent.body.html.includes("15 phút"));
  assert.ok(sent.body.html.includes("bỏ qua thư này"));
  assert.ok(!("click_tracking" in sent.body));

  const urlMatch = sent.body.text.match(/https:\/\/[^\s]+/);
  assert.ok(urlMatch, "Email must contain HTTPS reset link");
  const parsedUrl = new URL(urlMatch[0]);
  assert.equal(parsedUrl.origin, "https://smashbook.test");
  assert.equal(parsedUrl.pathname, "/reset-password");
  assert.deepEqual(Array.from(parsedUrl.searchParams.keys()), ["token"]);

  const rawToken = parsedUrl.searchParams.get("token");
  assert.ok(rawToken.length >= 64);

  const stored = app.state.resetRequests[0];
  assert.notEqual(stored.tokenHash, rawToken);
  assert.equal(
    stored.tokenHash,
    crypto.createHash("sha256").update(rawToken).digest("hex")
  );
  assert.notEqual(stored.passwordHash, secretPass);
  assert.equal(bcrypt.compareSync(secretPass, stored.passwordHash), true);
  assert.equal(stored.tokenVersion, 2);
  assert.equal(
    stored.expiresAt.getTime() - stored.createdAt.getTime() <= 15 * 60 * 1000 + 2000,
    true
  );

  // Logs must not contain secret token, password, passwordHash, or Resend API key
  const joinedLogs = app.logs.join("\n");
  for (const sensitive of [rawToken, secretPass, stored.passwordHash, TEST_RESEND_KEY]) {
    assert.ok(!joinedLogs.includes(sensitive));
  }

  // Production non-HTTPS origin must refuse to issue token link
  const insecureApp = setupHarness({
    env: { NODE_ENV: "production", NEXTAUTH_URL: "http://smashbook.test" },
  });
  const insecureRes = await insecureApp.forgotRoute.POST(
    makePost("https://smashbook.test/api/auth/forgot-password", {
      email: "player@example.test",
      password: secretPass,
      confirmPassword: secretPass,
    })
  );
  assert.equal(insecureRes.status, 200);
  assert.equal(insecureApp.state.resetRequests.length, 0);
  assert.equal(insecureApp.emailsSent.length, 0);
});

test("issuing new reset request invalidates previous ones safely under concurrency", async () => {
  const app = setupHarness({
    env: { RATE_LIMIT_FORGOT_PASSWORD_IP_MAX: "20", RATE_LIMIT_FORGOT_PASSWORD_IDENTIFIER_MAX: "20" },
  });

  await Promise.all([
    app.resetService.requestPasswordReset(app.db, {
      email: "player@example.test",
      password: "PasswordOne1",
    }),
    app.resetService.requestPasswordReset(app.db, {
      email: "player@example.test",
      password: "PasswordTwo2",
    }),
  ]);

  assert.equal(app.state.resetRequests.length, 2);
  const active = app.state.resetRequests.filter((r) => !r.usedAt && !r.invalidatedAt);
  assert.equal(active.length, 1);

  const tokens = app.emailsSent.map((e) =>
    new URL(e.body.text.match(/https:\/\/[^\s]+/)[0]).searchParams.get("token")
  );
  // First token cannot be confirmed after being superseded
  const firstConfirm = await app.resetRoute.POST(
    makePost("https://smashbook.test/api/auth/reset-password", { token: tokens[0] })
  );
  assert.equal(firstConfirm.status, 409);

  // Active token succeeds
  const secondConfirm = await app.resetRoute.POST(
    makePost("https://smashbook.test/api/auth/reset-password", { token: tokens[1] })
  );
  assert.equal(secondConfirm.status, 200);
});

test("GET /api/auth/reset-password never mutates password; concurrent POSTs succeed once; old sessions revoked", async () => {
  const app = setupHarness();
  const oldSessionToken = app.authToken.signSessionToken("user-verified", 2);

  await app.forgotRoute.POST(
    makePost("https://smashbook.test/api/auth/forgot-password", {
      email: "player@example.test",
      password: "BrandNewPassword1",
      confirmPassword: "BrandNewPassword1",
    })
  );

  const rawToken = new URL(
    app.emailsSent[0].body.text.match(/https:\/\/[^\s]+/)[0]
  ).searchParams.get("token");

  // GET inspection must NOT mutate state or change password
  const getRes = await app.resetRoute.GET(
    new Request(`https://smashbook.test/api/auth/reset-password?token=${rawToken}`)
  );
  assert.equal(getRes.status, 200);
  assert.equal((await getRes.json()).data.valid, true);
  assert.equal(app.state.users[0].tokenVersion, 2);
  assert.equal(app.state.resetRequests[0].usedAt, null);

  // Old password still works after GET
  assert.equal(
    (await app.authService.loginUser({ identifier: "player@example.test", password: "OldPass123" }))
      .success,
    true
  );

  // Two concurrent POST confirms: strictly one 200, one 409
  const [r1, r2] = await Promise.all([
    app.resetRoute.POST(
      makePost("https://smashbook.test/api/auth/reset-password", { token: rawToken })
    ),
    app.resetRoute.POST(
      makePost("https://smashbook.test/api/auth/reset-password", { token: rawToken })
    ),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  assert.equal(app.state.users[0].tokenVersion, 3);
  assert.ok(app.state.resetRequests[0].usedAt instanceof Date);

  // Replay fails
  const replay = await app.resetRoute.POST(
    makePost("https://smashbook.test/api/auth/reset-password", { token: rawToken })
  );
  assert.equal(replay.status, 409);

  // Old session is revoked immediately
  const claims = app.authToken.verifySessionToken(oldSessionToken);
  assert.equal(
    await app.authService.getUserById(claims.userId, claims.tokenVersion),
    null
  );

  // Old password rejected, new password succeeds
  assert.equal(
    (await app.authService.loginUser({ identifier: "player@example.test", password: "OldPass123" }))
      .success,
    false
  );
  const newLogin = await app.authService.loginUser({
    identifier: "player@example.test",
    password: "BrandNewPassword1",
  });
  assert.equal(newLogin.success, true);
  assert.equal(newLogin.tokenVersion, 3);
});

test("confirm rejects wrong, expired, email-changed, and tokenVersion-bumped tokens", async () => {
  const app = setupHarness();

  // Wrong token
  const wrongRes = await app.resetRoute.POST(
    makePost("https://smashbook.test/api/auth/reset-password", { token: "invalid-token-value" })
  );
  assert.equal(wrongRes.status, 400);

  // Expired token
  await app.resetService.requestPasswordReset(app.db, {
    email: "player@example.test",
    password: "NewPassword99",
  });
  const expiredToken = new URL(
    app.emailsSent[0].body.text.match(/https:\/\/[^\s]+/)[0]
  ).searchParams.get("token");
  app.state.resetRequests[0].expiresAt = new Date(Date.now() - 1000);
  const expiredRes = await app.resetRoute.POST(
    makePost("https://smashbook.test/api/auth/reset-password", { token: expiredToken })
  );
  assert.equal(expiredRes.status, 410);

  // Stale tokenVersion (e.g., logout-all happened after request)
  await app.resetService.requestPasswordReset(app.db, {
    email: "player@example.test",
    password: "NewPassword88",
  });
  const staleToken = new URL(
    app.emailsSent[1].body.text.match(/https:\/\/[^\s]+/)[0]
  ).searchParams.get("token");
  app.state.users[0].tokenVersion += 1;
  const staleRes = await app.resetRoute.POST(
    makePost("https://smashbook.test/api/auth/reset-password", { token: staleToken })
  );
  assert.equal(staleRes.status, 409);

  // Email changed on user before confirmation
  await app.resetService.requestPasswordReset(app.db, {
    email: "player@example.test",
    password: "NewPassword77",
  });
  const emailChangedToken = new URL(
    app.emailsSent[2].body.text.match(/https:\/\/[^\s]+/)[0]
  ).searchParams.get("token");
  app.state.users[0].email = "other@example.test";
  const emailChangedRes = await app.resetRoute.POST(
    makePost("https://smashbook.test/api/auth/reset-password", { token: emailChangedToken })
  );
  assert.equal(emailChangedRes.status, 409);
});

test("analytics wrapper redacts ?token= and drops /reset-password telemetry; login links to /forgot-password", () => {
  const analyticsMod = load(
    "src/components/SafeAnalytics.tsx",
    {
      "@vercel/analytics/next": {
        Analytics: () => null,
      },
    },
    {}
  );
  const analyticsElement = analyticsMod.SafeAnalytics();
  const capturedBeforeSend = analyticsElement?.props?.beforeSend;
  assert.equal(typeof capturedBeforeSend, "function");
  assert.equal(
    capturedBeforeSend({
      type: "pageview",
      url: "https://smashbook.test/reset-password?token=secret123",
    }),
    null
  );
  const redacted = capturedBeforeSend({
    type: "pageview",
    url: "https://smashbook.test/verify-email?token=secret123&foo=1",
  });
  assert.equal(redacted.url, "https://smashbook.test/verify-email?foo=1");

  const loginPage = fs.readFileSync("src/app/login/page.tsx", "utf8");
  assert.ok(loginPage.includes('href="/forgot-password"'));
  assert.ok(loginPage.includes("Quên mật khẩu?"));
});
