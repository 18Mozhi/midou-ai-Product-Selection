import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  buildTaskProvenancePlan,
  taskExecutionTables,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
const schema = JSON.parse(
  await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
);

export function taskCompatibilityFixture(fault = {}) {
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
