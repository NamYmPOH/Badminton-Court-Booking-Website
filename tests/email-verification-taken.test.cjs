const fs = require("node:fs");
const ts = require("typescript");
const assert = require("node:assert/strict");
const { test } = require("node:test");

function load(db) {
  const mod = { exports: {} };
  const js = ts.transpileModule(fs.readFileSync("src/services/email.service.ts", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const stubs = {
    "@/lib/db": { db },
    "@/lib/resend-email": {
      getResendConfig: () => ({ apiKey: "k", fromEmail: "a@b.c" }),
      getEmailAppOrigin: () => "https://x.test",
      sendEmailViaResend: async () => { throw new Error("không được gửi"); },
    },
  };
  new Function("require", "module", "exports", js)((n) => stubs[n] ?? require(n), mod, mod.exports);
  return mod.exports;
}

test("Email đã thuộc tài khoản khác: trả 409 kèm lý do rõ ràng, không gửi thư", async () => {
  const { sendEmailVerification } = load({ user: { findFirst: async () => ({ id: "other" }) } });
  const result = await sendEmailVerification("me", " Taken@Gmail.com ");
  assert.equal(result.success, false);
  assert.equal(result.status, 409);
  assert.match(result.message, /tài khoản SmashBook khác/);
});
