import test from "node:test";
import assert from "node:assert/strict";
import { auditPageSpecs } from "../../scripts/lib/ui-phase2-contract-audit.mjs";
import { runContractAudit } from "../../scripts/audit-ui-phase2-contracts.mjs";
const matrix = "| P01 | `/a` A | `A` | direction |\n| P02 | `/b` B | `B` | direction |";
const specs = new Map([
  ["P01", "# /a"],
  ["P02", "# /b"],
]);
const inspect = (routes, extra = {}) =>
  auditPageSpecs({
    catalog: { routes: routes.map((path) => ({ path })) },
    matrix,
    specs,
    exists: () => true,
    ...extra,
  });
test("stable page IDs survive route catalog reordering without changing bindings", () => {
  assert.deepEqual(inspect(["/a", "/b"]).issues, []);
  assert.deepEqual(inspect(["/b", "/a"]).issues, []);
});
test("new or duplicate routes cannot borrow an unrelated page specification", () => {
  assert.ok(inspect(["/a", "/b", "/new"]).issues.some((i) => i.kind === "matrix-route-mismatch"));
  assert.ok(inspect(["/a", "/a"]).issues.some((i) => i.kind === "matrix-route-mismatch"));
  assert.ok(
    inspect(["/a", "/b"], { matrix: matrix.replace("P02", "P01") }).issues.some(
      (i) => i.kind === "matrix-route-mismatch",
    ),
  );
});
test("only the exact documented retirement keeps its historical spec without an active route", () => {
  const retiredPages = [{ id: "P02", path: "/b" }];
  assert.deepEqual(inspect(["/a"], { retiredPages }).issues, []);
  assert.ok(
    inspect(["/a"], { retiredPages: [{ id: "P02", path: "/other" }] }).issues.some(
      (i) => i.kind === "extra-matrix-row",
    ),
  );
  assert.ok(
    inspect(["/a"], {
      retiredPages,
      specs: new Map([
        ["P01", "# /a"],
        ["P02", "# /wrong"],
      ]),
    }).issues.some((i) => i.kind === "spec-route-missing"),
  );
});
test("live audits reject accidental reactivation of retired paths", () => {
  assert.ok(
    inspect(["/a", "/b"], {
      retiredPages: [{ id: "P02", path: "/b" }],
      rejectRetiredActive: true,
    }).issues.some((i) => i.kind === "retired-route-reactivated"),
  );
});
test("retirement and historical inventory overrides remain strict and fail closed", () => {
  assert.throws(
    () =>
      inspect(["/a"], {
        retiredPages: [
          { id: "P02", path: "/b" },
          { id: "P02", path: "/c" },
        ],
      }),
    /invalid_retired_page_inventory/,
  );
  for (const ids of [[], ["P01", "P01"], ["../outside"]])
    assert.throws(
      () => runContractAudit(undefined, undefined, ids),
      /invalid_page_spec_inventory_override/,
    );
});
