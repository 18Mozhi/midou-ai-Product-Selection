import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const source = await readFile("apps/web/src/platform-user-directory.ts", "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext },
}).outputText;
const { directoryUsers, nextUserLoginStatus } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const people = [
  { id: "owner", email: "owner@example.test", status: "active" },
  { id: "old", email: "old@example.test", status: "disabled" },
  { id: "pending", email: "pending@example.test", status: "pending_verification" },
  { id: "crawler", email: "crawler-service@internal.invalid", status: "active" },
  { id: "automatic", email: "automatic-source-service@internal.invalid", status: "active" },
  { id: "other", email: "another@internal.invalid", status: "active" },
];
test("everyday view hides inactive users and only the two exact reserved system identities without mutating rows", () => {
  const before = JSON.stringify(people);
  assert.deepEqual(
    directoryUsers(people, "", "").map((p) => p.id),
    ["owner", "other"],
  );
  assert.equal(JSON.stringify(people), before);
});
test("history remains explicitly accessible; system identity requires an exact case-insensitive email search", () => {
  assert.deepEqual(
    directoryUsers(people, "disabled", "").map((p) => p.id),
    ["old"],
  );
  assert.deepEqual(
    directoryUsers(people, "all", "").map((p) => p.id),
    ["owner", "old", "pending", "other"],
  );
  assert.equal(
    directoryUsers(people, "active", "crawler").some((p) => p.id === "crawler"),
    false,
  );
  assert.equal(
    directoryUsers(people, "active", " CRAWLER-SERVICE@INTERNAL.INVALID ").some(
      (p) => p.id === "crawler",
    ),
    true,
  );
});
test("pending and locked users can be disabled, never accidentally activated by a disable action", () => {
  for (const status of ["active", "pending_verification", "locked"])
    assert.equal(nextUserLoginStatus(status), "disabled");
  assert.equal(nextUserLoginStatus("disabled"), "active");
});
