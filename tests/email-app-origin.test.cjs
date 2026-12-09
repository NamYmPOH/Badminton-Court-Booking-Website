const fs = require("node:fs");
const ts = require("typescript");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const mod = { exports: {} };
const js = ts.transpileModule(fs.readFileSync("src/lib/resend-email.ts", "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
new Function("require", "module", "exports", js)(require, mod, mod.exports);
const { getEmailAppOrigin } = mod.exports;

test("Production ưu tiên NEXT_PUBLIC_APP_URL hơn tên miền Vercel tự gán", () => {
  const env = {
    VERCEL_ENV: "production",
    VERCEL_PROJECT_PRODUCTION_URL: "app-five.vercel.app",
    NEXT_PUBLIC_APP_URL: "https://smashbook.id.vn",
  };
  assert.equal(getEmailAppOrigin({ env, requireHttps: true }), "https://smashbook.id.vn");
});

test("Preview vẫn dùng URL của bản preview", () => {
  const env = { VERCEL_ENV: "preview", VERCEL_URL: "pr-1.vercel.app", NEXT_PUBLIC_APP_URL: "https://smashbook.id.vn" };
  assert.equal(getEmailAppOrigin({ env }), "https://pr-1.vercel.app");
});

test("NEXTAUTH_URL vẫn thắng tất cả", () => {
  const env = { VERCEL_ENV: "production", NEXTAUTH_URL: "https://a.test", NEXT_PUBLIC_APP_URL: "https://b.test" };
  assert.equal(getEmailAppOrigin({ env }), "https://a.test");
});
