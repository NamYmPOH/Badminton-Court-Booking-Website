const fs = require("node:fs");
const ts = require("typescript");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const source = ts.transpileModule(fs.readFileSync(require.resolve("../src/lib/venue-operations.ts"), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;
const mod = { exports: {} };
new Function("require", "exports", "module", source)(
  (id) => (id === "./sepay" ? { PaymentError: Error } : require(id)),
  mod.exports,
  mod
);
const { sortOwnedVenuesFirst, myVenuesScope } = mod.exports;

test("cơ sở user làm chủ được xếp trước, giữ thứ tự gốc trong từng nhóm", () => {
  const venues = [
    { id: "a", ownerId: "other" },
    { id: "b", ownerId: "me" },
    { id: "c", ownerId: "other2" },
    { id: "d", ownerId: "me" },
  ];
  assert.deepEqual(sortOwnedVenuesFirst(venues, "me").map((v) => v.id), ["b", "d", "a", "c"]);
  assert.deepEqual(venues.map((v) => v.id), ["a", "b", "c", "d"], "không sửa mảng gốc");
});

test("không có cơ sở nào của user thì giữ nguyên thứ tự", () => {
  const venues = [{ id: "a", ownerId: "x" }, { id: "b", ownerId: "y" }];
  assert.deepEqual(sortOwnedVenuesFirst(venues, "me").map((v) => v.id), ["a", "b"]);
  assert.deepEqual(sortOwnedVenuesFirst([], "me"), []);
});

test("phạm vi sân của tôi chỉ gồm sân làm chủ hoặc nhân viên đang hoạt động", () => {
  assert.deepEqual(myVenuesScope("me"), {
    OR: [{ ownerId: "me" }, { status: "ACTIVE", staff: { some: { userId: "me", isActive: true } } }],
  });
});
