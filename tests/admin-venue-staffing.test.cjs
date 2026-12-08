const fs = require("node:fs");
const ts = require("typescript");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const load = (file, mocks) => {
  const source = ts.transpileModule(fs.readFileSync(require.resolve(file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const compiled = { exports: {} };
  new Function("require", "exports", "module", source)(
    (id) => (id in mocks ? mocks[id] : require(id)),
    compiled.exports,
    compiled,
  );
  return compiled.exports;
};

function setup({ admin = true, venues = [] } = {}) {
  const calls = [];
  class PaymentError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }
  const filters = load("../src/lib/admin-filters.ts", {});
  const route = load("../src/app/api/admin/route.ts", {
    "@/lib/db": {
      db: { venue: { findMany: async (args) => { calls.push(args); return venues; } } },
    },
    "@/lib/admin-session": {
      requireAdmin: async () => {
        if (!admin) throw new PaymentError(403, "Chỉ quản trị viên.");
        return { id: "admin", name: "Admin" };
      },
    },
    "@/lib/admin-policy": {},
    "@/lib/sepay": {
      PaymentError,
      paymentErrorResponse: (e) => Response.json({ message: e.message }, { status: e.status || 500 }),
    },
    "@/services/admin.service": {},
    "@/lib/admin-filters": filters,
  });
  return { GET: route.GET, calls };
}

const venue = {
  id: "v1",
  name: "Sân Demo",
  owner: { id: "o1", name: "Chủ sân", phone: "0900", email: null, status: "ACTIVE" },
  staff: [
    { role: "RECEPTIONIST", user: { id: "s1", name: "Lễ tân", phone: "0901", email: null, status: "ACTIVE" } },
    { role: "STAFF", user: { id: "s2", name: "Nhân viên", phone: null, email: "nv@test", status: "ACTIVE" } },
  ],
  _count: { courts: 1, pricing: 2 },
};

test("ADMIN nhận danh sách cơ sở kèm chủ sân và nhân viên đang hoạt động", async () => {
  const { GET, calls } = setup({ venues: [venue] });
  const response = await GET(new Request("https://app.test/api/admin?tab=venues"));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.rows[0].owner.name, "Chủ sân");
  assert.equal(data.rows[0].staff.length, 2);
  const select = calls[0].select;
  assert.ok(select.owner.select.phone && select.owner.select.email);
  assert.deepEqual(select.staff.where, { isActive: true });
  // Không gõ gì thì không thêm điều kiện OR.
  assert.equal(calls[0].where.OR, undefined);
});

test("tìm cơ sở theo tên, địa chỉ và thông tin chủ sân; lọc theo trạng thái", async () => {
  const { GET, calls } = setup();
  const response = await GET(new Request("https://app.test/api/admin?tab=venues&q=%20Nam%20&status=SUSPENDED"));
  assert.equal(response.status, 200);
  const { where } = calls[0];
  assert.equal(where.status, "SUSPENDED");
  const fields = where.OR.flatMap((c) => Object.keys(c));
  for (const f of ["name", "address", "district", "owner"]) assert.ok(fields.includes(f), f);
  assert.equal(where.OR[0].name.contains, "Nam");
});

test("không phải ADMIN thì bị chặn và không truy vấn dữ liệu", async () => {
  const { GET, calls } = setup({ admin: false, venues: [venue] });
  const response = await GET(new Request("https://app.test/api/admin?tab=venues"));
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});

test("trạng thái không thuộc tab bị từ chối", async () => {
  const { GET, calls } = setup();
  const response = await GET(new Request("https://app.test/api/admin?tab=venues&status=PAID"));
  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
});
