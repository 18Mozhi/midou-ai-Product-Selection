"use strict";
import nodeTest from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
const observing = process.argv.includes("--observe");
const test = observing ? () => {} : nodeTest;
const files = [
  "collection-task-provenance-plan.mjs",
  "sourcing-task-context-plan.mjs",
  "browser-evidence-preservation.mjs",
  "task-definition-projection.mjs",
];
const root = resolve(process.env.SCOUTOPS_POSTCHECK_SOURCE_ROOT || "scripts/lib");
const urls = new Map();
async function sourceUrl(name) {
  assert.ok(files.includes(name));
  if (urls.has(name)) return urls.get(name);
  let text = await readFile(resolve(root, name), "utf8");
  for (const match of [...text.matchAll(/from "\.\/([a-z-]+\.mjs)"/g)]) {
    text = text.replaceAll(match[0], "from " + JSON.stringify(await sourceUrl(match[1])));
  }
  const url = "data:text/javascript;base64," + Buffer.from(text).toString("base64");
  urls.set(name, url);
  return url;
}
const planModule = await import(await sourceUrl(files[0]));
const { projectTaskCompleteDefinitions } = await import(await sourceUrl(files[3]));
const schema = JSON.parse(
  await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
);
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const plan = planModule.buildTaskProvenancePlan(schema);
function fixture() {
  const definitions = [...new Set(planModule.retainedTaskLinks.map(([table]) => table))]
    .sort()
    .map((table) => {
      const columns = [
        "  `id` char(36) CHARACTER SET ascii NOT NULL",
        ...schema.columns
          .filter((c) => c.table_name === table && c.column_name !== "id")
          .map(
            (c) =>
              "  `" +
              c.column_name +
              "` " +
              c.column_type +
              (c.collation_name?.startsWith("ascii")
                ? " CHARACTER SET ascii" +
                  (c.collation_name === "ascii_bin" ? " COLLATE ascii_bin" : "")
                : "") +
              (c.is_nullable === "YES" ? " DEFAULT NULL" : " NOT NULL"),
          ),
      ];
      if (table === "automatic_source_schedules")
        columns.push("  `historical_last_task_id` char(36) CHARACTER SET ascii DEFAULT NULL");
      const keys = ["  PRIMARY KEY (`id`)"];
      if (table === "raw_evidence")
        keys.push(
          "  KEY `idx_single` (`collection_subquery_id`)",
          "  KEY `idx_composite` (`collection_subquery_id`,`collection_task_id`)",
          "  KEY `idx_after` (`id`)",
        );
      if (table === "provider_parser_samples")
        keys.push(
          "  UNIQUE KEY `uq_job` (`browser_job_id`)",
          "  UNIQUE KEY `uq_other` (`id`)",
          "  KEY `idx_plain` (`id`)",
        );
      const fks = schema.fks
        .filter((f) => f.table_name === table)
        .sort((a, b) => a.constraint_name.localeCompare(b.constraint_name))
        .map(
          (f) =>
            "  CONSTRAINT `" +
            f.constraint_name +
            "` FOREIGN KEY (`" +
            f.column_name +
            "`) REFERENCES `" +
            f.parent_table +
            "` (`" +
            f.parent_column +
            "`)" +
            (f.delete_rule === "RESTRICT" ? "" : " ON DELETE " + f.delete_rule),
        );
      return {
        table,
        create_sql:
          "CREATE TABLE `" +
          table +
          "` (\n" +
          [...columns, ...keys, ...fks].join(",\n") +
          "\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='keep exact bytes'",
      };
    });
  definitions.push({ table: "zz_unrelated", create_sql: "untouched bytes and index ordering" });
  const before = { format: "mysql57-show-create-v1", database: "product_scout", definitions };
  return {
    before,
    expectedBeforeSha256: hash(before),
    pristineSchema: structuredClone(schema),
    expectedSchemaSha256: plan.schema_sha256,
  };
}
const specifications = [
  ["raw_evidence", "e"],
  ["collection_task_evidence_links", "l"],
  ["sourcing_searches", "s"],
  ["browser_evidence_artifacts", "a"],
];
function observations() {
  const p = projectTaskCompleteDefinitions(fixture());
  const raw = p.after.snapshot.definitions.find((d) => d.table === "raw_evidence").create_sql;
  const parser = p.after.snapshot.definitions.find(
    (d) => d.table === "provider_parser_samples",
  ).create_sql;
  const outer = plan.post_backfill_lineage_assertions.filter((sql, i) => {
    const body = sql.slice(sql.indexOf("NOT EXISTS (") + 12).split(/\bWHERE\b/)[0];
    return new RegExp("\\b" + specifications[i][1] + "\\.").test(body);
  }).length;
  return {
    scope: "offline_sql_scope_and_definition_emission",
    outer_join_reference_queries: outer,
    single_key_reemitted: raw.indexOf("KEY `idx_single`") > raw.indexOf("KEY `idx_after`"),
    unique_key_reemitted: parser.indexOf("KEY `uq_job`") > parser.indexOf("KEY `uq_other`"),
    composite_key_before_unaffected_key:
      raw.indexOf("KEY `idx_composite`") < raw.indexOf("KEY `idx_after`"),
    unrelated_bytes_preserved:
      p.after.snapshot.definitions.at(-1).create_sql === "untouched bytes and index ordering",
    forward_sha256: hash(plan.forward_statements),
    can_resume: p.can_resume,
    can_purge: p.can_purge,
    database_or_service_actions: false,
  };
}
test("all four lineage proofs correlate only in WHERE while retaining every ownership guard", () => {
  assert.equal(observations().outer_join_reference_queries, 0);
  plan.post_backfill_lineage_assertions.forEach((sql, i) => {
    const [table, alias] = specifications[i];
    assert.match(sql, new RegExp("FROM " + table + " proof_" + alias));
    assert.match(sql, new RegExp("WHERE proof_" + alias + "\\.id=" + alias + "\\.id AND"));
    for (const token of [
      "account_owned_records",
      "exclusive_owner",
      "shared",
      "unassigned",
      "contract_version=25",
    ])
      assert.ok(sql.includes(token), token);
    assert.equal(/ON 1=1|OR 1=1/.test(sql), false);
  });
  const retained = plan.browser_evidence_preservation.after_purge_assertion;
  assert.ok(retained.includes("WHERE proof_a.id=a.id AND"));
  assert.ok(
    retained.includes(
      "LEFT JOIN browser_collection_jobs j ON j.id=proof_a.historical_browser_job_id",
    ),
  );
});
test("MySQL57 single-column index emission preserves group order, composites, and unrelated raw bytes", () => {
  const value = observations();
  assert.equal(value.single_key_reemitted, true);
  assert.equal(value.unique_key_reemitted, true);
  assert.equal(value.composite_key_before_unaffected_key, true);
  assert.equal(value.unrelated_bytes_preserved, true);
  assert.equal(value.can_resume, false);
  assert.equal(value.can_purge, false);
  const input = fixture(),
    original = structuredClone(input);
  const projected = projectTaskCompleteDefinitions(input);
  assert.deepEqual(input, original);
  const raw = projected.after.snapshot.definitions.find(
    (d) => d.table === "raw_evidence",
  ).create_sql;
  assert.deepEqual(
    raw
      .split("\n")
      .filter((line) => /PRIMARY KEY| KEY /.test(line) && !line.includes("CONSTRAINT")),
    [
      "  PRIMARY KEY (`id`),",
      "  KEY `idx_composite` (`collection_subquery_id`,`collection_task_id`),",
      "  KEY `idx_after` (`id`),",
      "  KEY `idx_single` (`collection_subquery_id`),",
    ],
  );
});
// Golden captured from immutable pre-fix 1a7f0c717: no completed DDL may change.
test("all 96 original forward statements remain byte-identical", () => {
  assert.equal(
    hash(plan.forward_statements),
    "7d3406832f73ca6ddb395f846c295f15c39c8eb8b13bbb5ae6d12600b7c6409c",
  );
});
if (observing) console.log(JSON.stringify(observations()));
