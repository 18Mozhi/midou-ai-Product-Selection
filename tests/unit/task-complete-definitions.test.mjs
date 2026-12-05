import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
const modulePath = resolve(
  process.env.SCOUTOPS_DEFINITIONS_SOURCE ?? "scripts/lib/task-complete-definitions.mjs",
);
if (process.argv.includes("--observe") && !existsSync(modulePath)) {
  console.log(JSON.stringify({ scope: "local_no_network_no_database", capability: "unavailable" }));
  process.exit(0);
}
const { captureTaskCompleteDefinitions, createTaskCompleteDefinitionsVerifier } = await import(
  pathToFileURL(modulePath).href
);
const ddl =
  "CREATE TABLE `items` (`id` int DEFAULT NULL, CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `parents` (`id`) ON UPDATE RESTRICT) ENGINE=InnoDB AUTO_INCREMENT=7 DEFAULT CHARSET=utf8mb4";
function fixture() {
  const state = { ddl, connection: 7, names: ["items"], type: "BASE TABLE", reads: 0, queries: [] };
  const db = {
    async query(sql) {
      state.queries.push(sql);
      if (sql.startsWith("SELECT DATABASE"))
        return [
          [{ db: "product_scout", version: "5.7.44", authenticated_as: "product_scout@localhost" }],
        ];
      if (sql.startsWith("SELECT CONNECTION_ID"))
        return [[{ connection_id: state.connection, quote_names: 1 }]];
      if (sql.includes("information_schema.TABLES"))
        return [state.names.map((name) => ({ name, type: state.type }))];
      if (sql.startsWith("SHOW CREATE")) {
        state.reads++;
        return [[{ Table: "items", "Create Table": state.ddl }]];
      }
      throw Error("unexpected query");
    },
  };
  return { state, db };
}
const stable = async () => {};
test("full definitions read twice, exact raw bytes and same connection", async () => {
  const { db, state } = fixture();
  const result = await captureTaskCompleteDefinitions(db, stable);
  assert.equal(result.snapshot.definitions[0].create_sql, ddl);
  assert.equal(state.reads, 2);
  assert.equal(
    result.sha256,
    createHash("sha256").update(JSON.stringify(result.snapshot)).digest("hex"),
  );
  assert.ok(state.queries.every((q) => /^(SELECT|SHOW) /.test(q)));
});
test("independent snapshots bind both phases and resist caller mutation", async () => {
  const { db, state } = fixture();
  const snap = await captureTaskCompleteDefinitions(db, stable);
  const verify = createTaskCompleteDefinitionsVerifier({
    before: snap,
    after: snap,
    assertStable: stable,
  });
  const binding = { before_definitions_sha256: snap.sha256, after_definitions_sha256: snap.sha256 };
  snap.snapshot.definitions[0].create_sql = "mutated";
  for (const phase of ["before", "after"])
    assert.equal(
      (await verify(db, { phase, expected_sha256: snap.sha256, binding })).status,
      "complete_definitions_verified",
    );
  await assert.rejects(verify(db, { phase: "before", expected_sha256: snap.sha256, binding: {} }));
  state.ddl = ddl.replace("RESTRICT", "CASCADE");
  await assert.rejects(verify(db, { phase: "after", expected_sha256: snap.sha256, binding }));
});
for (const [name, change] of [
  ["default", (s) => (s.ddl = ddl.replace("DEFAULT NULL", "DEFAULT 0"))],
  ["table option", (s) => (s.ddl = ddl.replace("AUTO_INCREMENT=7", "AUTO_INCREMENT=8"))],
  ["table removed", (s) => (s.names = [])],
  ["extra table", (s) => s.names.push("unexpected")],
  ["view", (s) => (s.type = "VIEW")],
  ["unsafe identifier", (s) => (s.names = ["items`; DROP TABLE items"])],
])
  test("reject " + name + " drift", async () => {
    const { db, state } = fixture();
    const snap = await captureTaskCompleteDefinitions(db, stable);
    const verify = createTaskCompleteDefinitionsVerifier({
      before: snap,
      after: snap,
      assertStable: stable,
    });
    change(state);
    await assert.rejects(
      verify(db, {
        phase: "before",
        expected_sha256: snap.sha256,
        binding: { before_definitions_sha256: snap.sha256 },
      }),
    );
  });
test("reject connection change during capture", async () => {
  const { db, state } = fixture();
  await assert.rejects(
    captureTaskCompleteDefinitions(db, async () => {
      if (state.reads === 2) state.connection = 8;
    }),
  );
});
test("reject gate loss and changing definition between passes", async () => {
  const { db, state } = fixture();
  await assert.rejects(captureTaskCompleteDefinitions(db, async () => false));
  await assert.rejects(
    captureTaskCompleteDefinitions(db, async () => {
      if (state.reads === 1) state.ddl = ddl + " ";
    }),
  );
});
test("missing independent snapshot or callback cannot authorize", () => {
  assert.throws(() => createTaskCompleteDefinitionsVerifier());
  assert.throws(() =>
    createTaskCompleteDefinitionsVerifier({
      before: { sha256: "a".repeat(64), snapshot: {} },
      after: {},
      assertStable: stable,
    }),
  );
});

if (process.argv.includes("--observe")) {
  const { db, state } = fixture();
  const snapshot = await captureTaskCompleteDefinitions(db, stable);
  const verify = createTaskCompleteDefinitionsVerifier({
    before: snapshot,
    after: snapshot,
    assertStable: stable,
  });
  const request = {
    phase: "before",
    expected_sha256: snapshot.sha256,
    binding: { before_definitions_sha256: snapshot.sha256 },
  };
  await verify(db, request);
  state.ddl = ddl.replace("RESTRICT", "CASCADE");
  await assert.rejects(verify(db, request));
  console.log(
    JSON.stringify({
      scope: "local_no_network_no_database",
      capability: "full_definition_readback",
      exact_match: true,
      update_rule_drift_rejected: true,
    }),
  );
  process.exit(0);
}
