import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import vm from "node:vm";
const source = (await readFile("scripts/amazon-intake-migration.mjs", "utf8"))
  .replace(/^import mysql[^\n]+\n/m, "const mysql=fixture.mysql;\n")
  .replace(/^import \{ createHash \}[^\n]+\n/m, "const createHash=fixture.createHash;\n")
  .replace(
    /^import \{ applyMigration \}[^\n]+\n/m,
    "const applyMigration=fixture.applyMigration;\n",
  );
const sql = (
  await readFile("database/migrations/0198_automatic_intake_source_scope.up.sql", "utf8")
).replace(/\r\n/g, "\n");
const hash = (x) => createHash("sha256").update(x).digest("hex");
function fixture() {
  const state = {
    columns: [{ Field: "id", Type: "char(36)" }],
    rows: [{ id: "original", is_enabled: 0 }],
    ledger: [
      {
        name: "0197_retire_tenancy_roots.up.sql",
        checksum: "03da4bc64a412092af9fdf0326f51bb7618e83c29937a4409866ee6aaca057cf",
      },
    ],
    ddl: 0,
    queries: [],
  };
  const beforeDdl =
    "CREATE TABLE schedules (\n  `id` char(36),\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB";
  const c = {
    end: async () => {},
    async query(q, args = []) {
      state.queries.push(q);
      if (q.startsWith("SET SESSION") || q.startsWith("SELECT RELEASE_LOCK")) return [[]];
      if (q.startsWith("SELECT GET_LOCK")) return [[{ acquired: 1 }]];
      if (q.startsWith("SELECT VERSION"))
        return [[{ version: "5.7.44-log", db: "product_scout", user: "product_scout@127.0.0.1" }]];
      if (q.startsWith("SHOW FULL COLUMNS")) return [state.columns];
      if (q.startsWith("SHOW CREATE"))
        return [
          [
            {
              "Create Table": state.ddl
                ? beforeDdl.replace(
                    "  PRIMARY",
                    "  `intake_scope` enum('all','amazon_product') NOT NULL DEFAULT 'all',\n  PRIMARY",
                  )
                : beforeDdl,
            },
          ],
        ];
      if (q.startsWith("SELECT * FROM automatic")) return [state.rows];
      if (q.startsWith("SELECT COUNT")) return [[{ n: 0 }]];
      if (q.startsWith("SELECT name,checksum")) return [state.ledger];
      if (q.includes("ALTER TABLE automatic_source_schedules")) {
        state.ddl++;
        state.columns.push({
          Field: "intake_scope",
          Type: "enum('all','amazon_product')",
          Null: "NO",
          Default: "all",
          Collation: "utf8mb4_unicode_ci",
        });
        state.rows.forEach((r) => (r.intake_scope = "all"));
        return [{}];
      }
      if (q.startsWith("INSERT INTO schema_migrations")) {
        state.ledger.push({ name: args[0], checksum: args[1] });
        return [{}];
      }
      throw Error("unexpected SQL fixture:" + q);
    },
  };
  const f = {
    state,
    createHash,
    mysql: { createConnection: async () => c },
    applyMigration: async (e, m) => {
      assert.ok(!(await e.queryApplied()).some((x) => x.name === m.name));
      await e.execute(m.sql);
      await e.execute("INSERT INTO schema_migrations VALUES(?,?)", [m.name, hash(m.sql)]);
    },
  };
  async function run(action, plan = {}) {
    const logs = [],
      errors = [];
    const process = {
      argv: ["node", "-", action, Buffer.from(JSON.stringify(plan)).toString("base64")],
      env: { DB_HOST: "127.0.0.1", DB_NAME: "product_scout", DB_USER: "product_scout" },
      exitCode: 0,
    };
    await vm.runInNewContext("(async()=>{ " + source + "\n})()", {
      fixture: f,
      process,
      Buffer,
      console: { log: (x) => logs.push(x), error: (x) => errors.push(x) },
    });
    return {
      status: process.exitCode,
      out: logs.length ? JSON.parse(logs.at(-1)) : null,
      error: errors.join("\n"),
    };
  }
  return { state, run };
}
test("migration uses the existing helper once and verifies old rows, old schema and ledger", async () => {
  const f = fixture();
  const before = (await f.run("probe")).out;
  const plan = { before, sql, sql_sha256: hash(sql) };
  const result = await f.run("migrate", plan);
  assert.equal(result.status, 0, result.error);
  assert.equal(f.state.ddl, 1);
  assert.equal(result.out.rows_sha256, before.rows_sha256);
  assert.equal((await f.run("verify", plan)).status, 0);
  assert.equal(f.state.ddl, 1);
  const repeated = await f.run("migrate", plan);
  assert.equal(repeated.status, 1);
  assert.match(repeated.error, /not_pristine_no_retry/);
  assert.equal(f.state.ddl, 1);
});
for (const changed of ["rows", "sql"])
  test("changed " + changed + " refuses before DDL", async () => {
    const f = fixture();
    const before = (await f.run("probe")).out;
    const plan = { before, sql, sql_sha256: hash(sql) };
    if (changed === "rows") f.state.rows[0].id = "drift";
    else plan.sql += "\nDROP TABLE forbidden;";
    const result = await f.run("migrate", plan);
    assert.equal(result.status, 1);
    assert.equal(f.state.ddl, 0);
  });
test("post-DDL preservation mismatch remains failed, never reported as migrated", async () => {
  const f = fixture();
  const before = (await f.run("probe")).out;
  const plan = { before, sql, sql_sha256: hash(sql) };
  assert.equal((await f.run("migrate", plan)).status, 0);
  f.state.rows[0].is_enabled = 1;
  const result = await f.run("verify", plan);
  assert.equal(result.status, 1);
  assert.match(result.error, /preservation_failed/);
});
