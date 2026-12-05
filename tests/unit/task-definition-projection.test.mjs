import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import {
  buildTaskProvenancePlan,
  retainedTaskLinks,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
const entry = resolve(
  process.env.SCOUTOPS_DEFINITION_PROJECTION_SOURCE ?? "scripts/lib/task-definition-projection.mjs",
);
if (process.argv.includes("--observe") && !existsSync(entry)) {
  console.log(
    JSON.stringify({ scope: "offline_projection", capability: "unavailable", can_resume: false }),
  );
  process.exit(0);
}
const { projectTaskCompleteDefinitions } = await import(pathToFileURL(entry).href);
const hash = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const schema = JSON.parse(
  await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
);
function fixture() {
  const tables = [...new Set(retainedTaskLinks.map((x) => x[0]))].sort();
  const definitions = tables.map((table) => {
    const columns = schema.columns
      .filter((c) => c.table_name === table)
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
      );
    columns.unshift("  `id` char(36) CHARACTER SET ascii NOT NULL");
    columns.push("  `notes` varchar(100) DEFAULT 'comma,(value)' COMMENT 'keep exact bytes'");
    if (table === "automatic_source_schedules")
      columns.push("  `historical_last_task_id` char(36) CHARACTER SET ascii DEFAULT NULL");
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
        [...columns, "  PRIMARY KEY (`id`)", ...fks].join(",\n") +
        "\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='retain table option'",
    };
  });
  definitions.push({
    table: "zz_unrelated",
    create_sql: "arbitrary unrelated bytes retained verbatim",
  });
  const before = { format: "mysql57-show-create-v1", database: "product_scout", definitions };
  return {
    before,
    expectedBeforeSha256: hash(before),
    pristineSchema: structuredClone(schema),
    expectedSchemaSha256: buildTaskProvenancePlan(schema).schema_sha256,
  };
}
function observe() {
  const p = projectTaskCompleteDefinitions(fixture());
  return {
    scope: "offline_projection",
    capability: "complete_definition_projection",
    changed_tables: p.changed_tables.length,
    can_resume: p.can_resume,
    can_purge: p.can_purge,
  };
}
if (process.argv.includes("--observe")) {
  console.log(JSON.stringify(observe()));
  process.exit(0);
}
test("fixed compiler projection preserves unrelated bytes/options and original input", () => {
  const f = fixture(),
    original = structuredClone(f);
  const p = projectTaskCompleteDefinitions(f);
  assert.deepEqual(f, original);
  assert.equal(p.changed_tables.length, 12);
  assert.equal(p.can_resume, false);
  assert.equal(p.can_purge, false);
  assert.equal(p.after.sha256, hash(p.after.snapshot));
  assert.equal(
    p.after.snapshot.definitions.at(-1).create_sql,
    f.before.definitions.at(-1).create_sql,
  );
  for (const d of p.after.snapshot.definitions.slice(0, -1)) {
    assert.ok(d.create_sql.endsWith("COMMENT='retain table option'"));
    assert.ok(d.create_sql.includes("DEFAULT 'comma,(value)' COMMENT 'keep exact bytes'"));
  }
  const evidence = p.after.snapshot.definitions.find(
    (d) => d.table === "collection_task_evidence_links",
  ).create_sql;
  assert.match(evidence, /`historical_subquery_target_json` json DEFAULT NULL/);
  assert.match(evidence, /`historical_subquery_ordinal` smallint\(5\) unsigned DEFAULT NULL/);
  assert.match(
    evidence,
    /KEY `idx_collection_evidence_historical_query` \(`historical_collection_subquery_id`,`provider_id`\)/,
  );
  const raw = p.after.snapshot.definitions.find((d) => d.table === "raw_evidence").create_sql;
  assert.match(raw, /`collection_task_id` char\(36\) CHARACTER SET ascii DEFAULT NULL/);
  assert.match(raw, /FOREIGN KEY \(`collection_task_id`\).*ON DELETE SET NULL/);
});
for (const [name, change] of [
  [
    "original column default",
    (f) => {
      const d = f.before.definitions.find((d) => d.table === "raw_evidence");
      d.create_sql = d.create_sql.replace(
        "`collection_task_id` char(36) CHARACTER SET ascii NOT NULL",
        "`collection_task_id` char(36) CHARACTER SET ascii DEFAULT 'other'",
      );
    },
  ],
  [
    "original column comment",
    (f) => {
      const d = f.before.definitions.find((d) => d.table === "raw_evidence");
      d.create_sql = d.create_sql.replace(
        "`collection_task_id` char(36) CHARACTER SET ascii NOT NULL",
        "`collection_task_id` char(36) CHARACTER SET ascii NOT NULL COMMENT 'not silently dropped'",
      );
    },
  ],
  [
    "FK update rule",
    (f) => {
      const d = f.before.definitions.find((d) => d.table === "raw_evidence");
      d.create_sql = d.create_sql.replace(
        "REFERENCES `collection_tasks` (`id`)",
        "REFERENCES `collection_tasks` (`id`) ON UPDATE CASCADE",
      );
    },
  ],
  [
    "adopted column missing",
    (f) => {
      const d = f.before.definitions.find((d) => d.table === "automatic_source_schedules");
      d.create_sql = d.create_sql.replace(
        "  `historical_last_task_id` char(36) CHARACTER SET ascii DEFAULT NULL,\n",
        "",
      );
    },
  ],
  [
    "partial extra column",
    (f) => {
      const d = f.before.definitions.find((d) => d.table === "raw_evidence");
      d.create_sql = d.create_sql.replace(
        "  PRIMARY KEY",
        "  `historical_collection_task_id` char(36) CHARACTER SET ascii DEFAULT NULL,\n  PRIMARY KEY",
      );
    },
  ],
  [
    "index collision",
    (f) => {
      const d = f.before.definitions.find((d) => d.table === "sourcing_searches");
      d.create_sql = d.create_sql.replace(
        "  PRIMARY KEY",
        "  KEY `idx_sourcing_historical_task` (`id`),\n  PRIMARY KEY",
      );
    },
  ],
  [
    "unsupported default charset",
    (f) => {
      const d = f.before.definitions.find((d) => d.table === "raw_evidence");
      d.create_sql = d.create_sql.replace("DEFAULT CHARSET=utf8mb4", "DEFAULT CHARSET=ascii");
    },
  ],
  ["duplicate table", (f) => f.before.definitions.push(f.before.definitions[0])],
])
  test("reject " + name + " before executing anything", () => {
    const f = fixture();
    change(f);
    f.expectedBeforeSha256 = hash(f.before);
    assert.throws(() => projectTaskCompleteDefinitions(f));
  });
test("independent source digests cannot be replaced by loaded definitions", () => {
  const f = fixture();
  f.expectedBeforeSha256 = "0".repeat(64);
  assert.throws(() => projectTaskCompleteDefinitions(f));
  const g = fixture();
  g.expectedSchemaSha256 = "0".repeat(64);
  assert.throws(() => projectTaskCompleteDefinitions(g));
});
