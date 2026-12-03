import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  buildTaskProvenancePlan,
  taskExecutionTables,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";

const entry = resolve("scripts/lib/task-compatibility-runner.mjs");
// Explicit orchestration adapter: MySQL metadata/DDL is modeled, not run in
// SQLite or called production evidence. The real DB/file fingerprint engine
// has its own actual-row/transaction/file tests, retained in the full gate.
const preservation = pathToFileURL(resolve("scripts/lib/task-cleanup-preservation.mjs")).href;
const adapter =
  "data:text/javascript;base64," +
  Buffer.from(
    `export {taskCompatibilityAddedColumns} from ${JSON.stringify(preservation)};
export const captureTaskCompatibilityPreservation=(db,options)=>db.capture(options);
export const compareTaskCompatibilityPreservation=(a,b)=>{if(a.business!==b.business)throw Error('fixture original bytes changed');return {status:'matched'};};`,
  ).toString("base64");
let code = await readFile(process.env.SCOUTOPS_TASK_COMPATIBILITY_RUNNER_SOURCE || entry, "utf8");
code = code.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, rel) =>
    "from " +
    JSON.stringify(
      rel === "./task-cleanup-preservation.mjs" ? adapter : new URL(rel, pathToFileURL(entry)).href,
    ),
);
const {
  runTaskCompatibility,
  createTaskCompatibilityJournal,
  assertTaskCompatibilityMysql57Statement,
} = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
const schema = JSON.parse(
  await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
);

function fixture(fault = {}) {
  const pristine = structuredClone(schema),
    plan = buildTaskProvenancePlan(pristine);
  const tables = [...new Set([...taskExecutionTables, ...plan.retained_tables])];
  const data = {
    columns: structuredClone(pristine.columns).map((x) => ({
      ...x,
      extra: "",
      generation_expression: "",
    })),
    fks: structuredClone(pristine.fks),
    triggers: [],
    indexes: [],
    engines: tables.map((table_name) => ({ table_name, engine: "InnoDB" })),
  };
  if (fault.partial)
    data.columns.push({
      table_name: "raw_evidence",
      column_name: "historical_collection_task_id",
      column_type: "char(36)",
      is_nullable: "YES",
      collation_name: "ascii_general_ci",
    });
  if (fault.collision)
    data.indexes.push({
      table_name: plan.index_requirements[0].table,
      name: plan.index_requirements[0].name,
      column_name: "id",
      ordinal: 1,
      non_unique: 1,
      sub_part: null,
      index_type: "BTREE",
    });
  if (fault.graph) data.fks.find((x) => x.table_name === "raw_evidence").delete_rule = "CASCADE";
  const writes = [],
    captures = [];
  let business = "original synthetic retained bytes",
    checks = 0;
  function apply(sql) {
    const alter = /^ALTER TABLE `([^`]+)` ([\s\S]+);$/.exec(sql);
    if (alter) {
      const table = alter[1];
      for (const clause of alter[2].split(/,\s*(?=(?:ADD|DROP|MODIFY) )/)) {
        let x = /^(ADD|MODIFY) COLUMN `?([a-z_]+)`? (.+)$/.exec(clause);
        if (x) {
          const name = x[2],
            spec = x[3];
          let type = spec
            .match(/^(CHAR\(36\)|VARCHAR\(128\)|JSON|SMALLINT UNSIGNED)/i)[1]
            .toLowerCase();
          if (type === "smallint unsigned") type = "smallint(5) unsigned";
          const row = {
            table_name: table,
            column_name: name,
            column_type: type,
            is_nullable: "YES",
            collation_name: /^(?:var)?char/.test(type)
              ? (spec.match(/COLLATE ([a-z_]+)/)?.[1] ?? "ascii_general_ci")
              : null,
            extra: "",
            generation_expression: "",
          };
          if (x[1] === "ADD") data.columns.push(row);
          else
            data.columns[
              data.columns.findIndex((r) => r.table_name === table && r.column_name === name)
            ] = row;
          continue;
        }
        x = /^DROP FOREIGN KEY `([^`]+)`$/.exec(clause);
        if (x) {
          data.fks = data.fks.filter(
            (r) => !(r.table_name === table && r.constraint_name === x[1]),
          );
          continue;
        }
        x =
          /^ADD CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)` \(`([^`]+)`\) ON DELETE (.+)$/.exec(
            clause,
          );
        if (x) {
          data.fks.push({
            table_name: table,
            constraint_name: x[1],
            column_name: x[2],
            parent_table: x[3],
            parent_column: x[4],
            delete_rule: x[5],
          });
          continue;
        }
        x = /^ADD INDEX `([^`]+)` \((.+)\)$/.exec(clause);
        assert.ok(x, clause);
        x[2].split(",").forEach((column, i) =>
          data.indexes.push({
            table_name: table,
            name: x[1],
            column_name: column.replaceAll("`", "").trim(),
            ordinal: i + 1,
            non_unique: 1,
            sub_part: null,
            index_type: "BTREE",
          }),
        );
      }
    } else if (sql.startsWith("CREATE TRIGGER")) {
      const x =
        /^CREATE TRIGGER `([^`]+)` BEFORE (INSERT|UPDATE) ON `([^`]+)` FOR EACH ROW ([\s\S]+)$/.exec(
          sql,
        );
      data.triggers.push({
        name: x[1],
        event: x[2],
        table_name: x[3],
        timing: "BEFORE",
        body: x[4],
      });
    } else assert.ok(sql.startsWith("UPDATE "), sql);
  }
  const db = {
    async capture(options) {
      await options.assertFence();
      captures.push(options.stage);
      return { business, phase: options.stage };
    },
    async query(sql, args = []) {
      if (sql.startsWith("SELECT DATABASE()"))
        return [
          [
            {
              db: "product_scout",
              version: "5.7.44-log",
              authenticated_as: "product_scout@localhost",
            },
          ],
        ];
      if (sql.includes("IS_USED_LOCK("))
        return [[{ locked: fault.lock ? 0 : 1, other_sessions: 0 }]];
      if (sql === "SHOW GRANTS FOR CURRENT_USER")
        return [
          [
            {
              grant: fault.visibility
                ? "GRANT SELECT ON `product_scout`.* TO 'synthetic'@'localhost'"
                : "GRANT SELECT, ALTER, TRIGGER ON `product_scout`.* TO 'synthetic'@'localhost'",
            },
          ],
        ];
      if (sql.startsWith("SELECT primary_account_id"))
        return [[{ primary_account_id: "00000000-0000-4000-8000-000000000001" }]];
      if (sql.includes(") active_leases"))
        return [
          [
            {
              schedules: fault.active ? 1 : 0,
              rules: 0,
              active_tasks: 0,
              active_browser: 0,
              active_leases: 0,
            },
          ],
        ];
      if (sql.includes("@@session.autocommit"))
        return [[{ autocommit: fault.autocommit ? 0 : 1, fk_checks: 1 }]];
      if (sql.includes("@@session.foreign_key_checks")) return [[{ fk_checks: 1 }]];
      if (sql.includes("information_schema.COLUMNS")) return [structuredClone(data.columns)];
      if (sql.includes("information_schema.KEY_COLUMN_USAGE")) return [structuredClone(data.fks)];
      if (sql.includes("information_schema.TRIGGERS")) return [structuredClone(data.triggers)];
      if (sql.includes("information_schema.TABLES"))
        return [structuredClone(data.engines.filter((x) => args.includes(x.table_name)))];
      if (sql.includes("information_schema.STATISTICS"))
        return [
          structuredClone(
            sql.includes("INDEX_NAME=?")
              ? data.indexes
                  .filter((x) => x.table_name === args[0] && x.name === args[1])
                  .sort((a, b) => a.ordinal - b.ordinal)
              : data.indexes,
          ),
        ];
      if (/^(ALTER|CREATE TRIGGER|UPDATE)/.test(sql)) {
        writes.push(sql);
        if (fault.noApply && writes.length === 1) return [[]];
        apply(sql);
        if (fault.business) business = "changed synthetic retained bytes";
        if (fault.ackLost && writes.length === 1) {
          const error = Error("synthetic DDL ack lost");
          error.code = "ER_LOCK_WAIT_TIMEOUT";
          throw error;
        }
        return [[]];
      }
      if (
        plan.backfill_assertions.includes(sql) ||
        plan.post_backfill_lineage_assertions.includes(sql)
      )
        return [[{ mismatches: fault.lineage ? 1 : 0 }]];
      throw Error("unexpected modeled query: " + sql);
    },
  };
  const options = {
    pristineSchema: pristine,
    expectedSchemaSha256: plan.schema_sha256,
    evidenceRoot: resolve("."),
    assertWritersStopped: async () => {
      checks++;
      if (fault.lostFence && writes.length) throw Error("writer fence lost");
    },
  };
  return { db, data, plan, writes, captures, options, checks: () => checks };
}
async function journalFixture(run) {
  const root = await mkdtemp(join(tmpdir(), "scoutops-compatibility-journal-"));
  let journal;
  try {
    journal = await createTaskCompatibilityJournal(join(root, "journal.jsonl"));
    await run(journal, root);
  } finally {
    await journal?.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("compatibility default verification checks pristine metadata and never executes DDL", async () => {
  const f = fixture();
  const result = await runTaskCompatibility(f.db, f.options);
  assert.equal(result.status, "verified_pristine_only");
  assert.equal(result.statements, f.plan.forward_statements.length);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.captures, ["before"]);
});
test("compatibility applies every exact compiled statement once with real durable journal and fresh step readbacks", async () =>
  journalFixture(async (journal) => {
    const f = fixture();
    const result = await runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal });
    assert.equal(result.status, "compatibility_verified");
    assert.deepEqual(f.writes, f.plan.forward_statements);
    assert.deepEqual(f.captures, ["before", "after"]);
    const records = await journal.read();
    assert.equal(records.length, f.plan.forward_statements.length * 2 + 2);
    assert.equal(records[0].kind, "begin");
    assert.equal(records.at(-1).kind, "complete");
    assert.equal(
      records.filter((x) => x.kind === "verified").length,
      f.plan.forward_statements.length,
    );
    const writes = f.writes.length;
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
      /refuse_replay/,
    );
    assert.equal(f.writes.length, writes);
  }));
for (const fault of ["partial", "collision", "graph", "lock", "active", "autocommit", "visibility"])
  test(`compatibility rejects ${fault} before the first DDL`, async () =>
    journalFixture(async (journal) => {
      const f = fixture({ [fault]: true });
      await assert.rejects(runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }));
      assert.equal(f.writes.length, 0);
      assert.equal((await journal.read()).length, 0);
    }));
for (const fault of ["noApply", "ackLost", "lostFence", "business", "lineage"])
  test(`compatibility stops on ${fault} without rollback claims or automatic retry`, async () =>
    journalFixture(async (journal) => {
      const f = fixture({ [fault]: true });
      await assert.rejects(
        runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
        (e) =>
          e.message === "task_compatibility_stopped_no_automatic_replay" &&
          Number.isInteger(e.completed_steps),
      );
      assert.equal(
        f.writes.length,
        ["business", "lineage"].includes(fault) ? f.plan.forward_statements.length : 1,
      );
      const records = await journal.read();
      assert.equal(records.at(-1).kind === "complete", false);
      await assert.rejects(
        runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
        /refuse_replay/,
      );
    }));
test("compatibility loss of DDL acknowledgement also refuses a new empty journal on the now-partial schema", async () =>
  journalFixture(async (journal) => {
    const f = fixture({ ackLost: true });
    await assert.rejects(runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }));
    await journalFixture(async (other) => {
      await assert.rejects(
        runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal: other }),
        /already_or_partially_installed/,
      );
      assert.equal(f.writes.length, 1);
    });
  }));
test("compatibility requires journal write/readback before DDL and does not overwrite existing files", async () =>
  journalFixture(async (journal, root) => {
    await assert.rejects(
      createTaskCompatibilityJournal(join(root, "journal.jsonl")),
      (e) => e.code === "EEXIST",
    );
    const f = fixture();
    const bad = { read: () => journal.read(), append: async () => {} };
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal: bad }),
      /stopped_no_automatic_replay/,
    );
    assert.equal(f.writes.length, 0);
  }));

test("compatibility refuses malformed real journal without truncating it or executing DDL", async () =>
  journalFixture(async (journal, root) => {
    const path = join(root, "journal.jsonl");
    await writeFile(path, "{incomplete\n", "utf8");
    const f = fixture();
    await assert.rejects(runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }));
    assert.equal(f.writes.length, 0);
    assert.equal(await readFile(path, "utf8"), "{incomplete\n");
  }));
test("compatibility failed verified receipt retains an uncertain started step and never re-executes it", async () =>
  journalFixture(async (journal) => {
    const f = fixture();
    const broken = {
      read: () => journal.read(),
      append: async (record) => {
        if (record.kind === "verified") throw Error("synthetic fsync failure");
        await journal.append(record);
      },
    };
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal: broken }),
      (e) => e.uncertain_step === 0 && e.completed_steps === 0,
    );
    assert.equal(f.writes.length, 1);
    assert.equal((await journal.read()).at(-1).kind, "started");
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
      /refuse_replay/,
    );
    assert.equal(f.writes.length, 1);
  }));

test("MySQL57 statement guard rejects mixed FK ALTER without executing SQL", () => {
  assert.throws(
    () =>
      assertTaskCompatibilityMysql57Statement(
        "ALTER TABLE `fixture` DROP FOREIGN KEY `fk`, ADD CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `parent` (`id`);",
      ),
    /mysql57_mixed_fk_alter_unsupported/,
  );
  assert.doesNotThrow(() =>
    assertTaskCompatibilityMysql57Statement("ALTER TABLE `fixture` DROP FOREIGN KEY `fk`;"),
  );
  assert.doesNotThrow(() =>
    assertTaskCompatibilityMysql57Statement(
      "ALTER TABLE `fixture` ADD CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `parent` (`id`);",
    ),
  );
});
