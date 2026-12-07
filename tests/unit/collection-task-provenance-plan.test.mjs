import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  buildTaskProvenancePlan,
  retainedTaskLinks,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
const source = new URL("../fixtures/collection-task-provenance-schema.json", import.meta.url);
const schema = JSON.parse(await readFile(source, "utf8"));
const clone = () => structuredClone(schema);
test("sourcing context uses original audit/image query and explicit index/producer gates", () => {
  const p = buildTaskProvenancePlan(schema),
    sql = p.forward_statements.join("\n");
  for (const field of [
    "historical_task_request_id",
    "historical_task_trace_id",
    "historical_image_subquery_id",
    "historical_image_provider_id",
    "historical_image_target_json",
    "historical_image_ordinal",
  ]) {
    assert.ok(sql.includes("ADD COLUMN " + field));
    assert.ok(sql.includes("SET NEW." + field + "=OLD." + field));
    assert.ok(p.sourcing_query_context.fields.includes(field));
  }
  assert.match(sql, /SELECT st\.request_id FROM collection_tasks st/);
  assert.match(sql, /ORDER BY sq\.ordinal LIMIT 1/);
  assert.match(sql, /sq_owner\.source_id=sq\.id/);
  assert.equal(p.index_requirements.length, 3);
  assert.equal(p.index_preconditions.length, 3);
  assert.ok(
    p.index_preconditions.every(
      (x) => x.expected_count === 0 && x.on_mismatch.startsWith("refuse"),
    ),
  );
  assert.ok(p.pre_purge_inverse.statements[0].includes("DROP INDEX"));
  assert.ok(p.blocked_by.some((x) => x.includes("producer ordering")));
  assert.equal(p.production_executable, false);
  const missing = clone();
  missing.columns = missing.columns.filter(
    (c) => !(c.table_name === "collection_tasks" && c.column_name === "trace_id"),
  );
  assert.throws(() => buildTaskProvenancePlan(missing), /sourcing_audit_source_shape_drift/);
  const partial = clone();
  partial.columns.push({
    table_name: "sourcing_searches",
    column_name: "historical_image_ordinal",
  });
  assert.throws(
    () => buildTaskProvenancePlan(partial),
    /sourcing_context_already_prepared_or_partial/,
  );
});

test("candidate covers every retained live FK, including the second browser-job cascade", () => {
  const before = JSON.stringify(schema),
    p = buildTaskProvenancePlan(schema);
  assert.equal(JSON.stringify(schema), before);
  assert.equal(p.links.length, retainedTaskLinks.length);
  assert.equal(p.production_executable, false);
  assert.deepEqual(p.retained_ownership_indexes, [
    "raw_evidence",
    "collection_tasks",
    "collection_subqueries",
  ]);
  assert.equal(p.post_backfill_lineage_assertions.length, 4);
  const proof = p.post_backfill_lineage_assertions.find((sql) =>
    sql.includes("FROM raw_evidence e"),
  );
  for (const contract of [
    "eq.task_id=et.id",
    "eq.provider_id=proof_e.provider_id",
    "et.account_id=proof_e.account_id",
    "proof_e.id=e.id",
    "historical_collection_subquery_id",
    "cut.contract_version=25",
    "source_table='collection_subqueries'",
  ])
    assert.ok(proof.includes(contract));
  assert.deepEqual(p.deletion_statements, []);
  assert.ok(p.blocked_by.some((s) => s.includes("readers")));
  assert.equal(p.links.filter((x) => x.table === "browser_evidence_artifacts").length, 3);
  assert.ok(
    p.links.some(
      (x) => x.table === "provider_parser_samples" && x.parent === "browser_collection_jobs",
    ),
  );
  const sql = p.forward_statements.join("\n");
  assert.equal(p.query_provenance_snapshot.table, "collection_task_evidence_links");
  assert.match(
    sql,
    /SET e.historical_subquery_target_json=q.target_json,e.historical_subquery_ordinal=q.ordinal/,
  );
  assert.match(
    sql,
    /q.id=NEW.collection_subquery_id AND q.task_id=NEW.collection_task_id AND q.provider_id=NEW.provider_id/,
  );
  assert.match(sql, /SET NEW.historical_subquery_target_json=OLD.historical_subquery_target_json/);
  assert.match(p.backfill_assertions.at(-1), /CAST\(e.historical_subquery_target_json AS BINARY\)/);
  assert.match(p.post_backfill_lineage_assertions[1], /e.history_chain=n.history_chain/);
  assert.doesNotMatch(
    sql,
    /DELETE\s+FROM|TRUNCATE|FOREIGN_KEY_CHECKS|DROP\s+TABLE|REPLACE\s+INTO|INSERT\s+INTO/i,
  );
  for (const { table, column, historical_column, constraint } of p.links) {
    assert.ok(sql.includes(`ADD COLUMN \`${historical_column}\` CHAR(36) CHARACTER SET ascii`));
    assert.ok(sql.includes(`\`${historical_column}\`=\`${column}\``));
    assert.ok(sql.includes(`ADD CONSTRAINT \`${constraint}\` FOREIGN KEY (\`${column}\`)`));
    assert.ok(sql.includes(`SET NEW.\`${historical_column}\`=NEW.\`${column}\``));
    assert.ok(
      sql.includes(`IF(NEW.\`${column}\` IS NULL,OLD.\`${historical_column}\`,NEW.\`${column}\`)`),
    );
    assert.ok(
      p.backfill_assertions.some(
        (s) => s.includes(`FROM \`${table}\``) && s.includes(`<=> \`${historical_column}\``),
      ),
    );
  }
  assert.equal((sql.match(/ON DELETE SET NULL/g) || []).length, 17);
  assert.doesNotMatch(
    sql,
    /SET\s+`?(account_id|history_chain|payload_json|status|content_sha256|file_asset_id)`?=/i,
  );
});
test("pre-purge inverse restores original nullability/delete rules, but never reconstructs deleted tasks", () => {
  const p = buildTaskProvenancePlan(schema),
    inverse = p.pre_purge_inverse;
  assert.equal(inverse.requires_all_detached_counts_zero.length, 19);
  assert.ok(inverse.after_purge.startsWith("refuse:"));
  const sql = inverse.statements.join("\n");
  assert.match(
    sql,
    /`collection_task_id` CHAR\(36\) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL/,
  );
  assert.match(sql, /`last_task_id` CHAR\(36\) CHARACTER SET ascii COLLATE ascii_general_ci NULL/);
  assert.ok(sql.includes("ON DELETE CASCADE"));
  assert.ok(sql.includes("ON DELETE RESTRICT"));
  assert.doesNotMatch(sql, /INSERT|UPDATE|DELETE FROM|CREATE TABLE/i);
});
for (const [name, mutate, code] of [
  [
    "missing original query JSON",
    (s) =>
      (s.columns = s.columns.filter(
        (c) => !(c.table_name === "collection_subqueries" && c.column_name === "target_json"),
      )),
    "query_source_shape_drift",
  ],
  [
    "partial link query snapshot",
    (s) =>
      s.columns.push({
        table_name: "collection_task_evidence_links",
        column_name: "historical_subquery_target_json",
      }),
    "query_snapshot_already_prepared",
  ],
  ["missing column effects", (s) => delete s.column_effects, "metadata_incomplete"],
  [
    "automatic timestamp",
    (s) =>
      s.column_effects.push({
        table_name: "raw_evidence",
        column_name: "updated_at",
        extra: "on update CURRENT_TIMESTAMP",
      }),
    "automatic_column_effect",
  ],
  ["wrong database", (s) => (s.identity.db = "other"), "schema_identity"],
  ["MySQL8", (s) => (s.identity.version = "8.0.40"), "schema_identity"],
  ["not a read-only inventory", (s) => (s.read_only = false), "schema_identity"],
  [
    "no trigger inventory privilege",
    (s) => (s.trigger_metadata_visible = false),
    "metadata_incomplete",
  ],
  ["missing trigger list", (s) => delete s.triggers, "metadata_incomplete"],
  [
    "unknown dependent",
    (s) =>
      s.fks.push({
        ...s.fks.find((f) => f.parent_table === "collection_tasks"),
        table_name: "unknown_business",
      }),
    "fk_graph_drift",
  ],
  [
    "missing preserved dependency",
    (s) => (s.fks = s.fks.filter((f) => f.constraint_name !== "fk_browser_evidence_job")),
    "fk_graph_drift",
  ],
  [
    "new execution dependency",
    (s) =>
      s.fks.push({
        table_name: "collection_task_events",
        column_name: "new_ref",
        parent_table: "collection_task_attempts",
        parent_column: "id",
      }),
    "execution_graph_drift",
  ],
  [
    "changed parent key",
    (s) => (s.fks.find((f) => f.parent_table === "collection_tasks").parent_column = "other"),
    "parent_key_drift",
  ],
  [
    "existing trigger",
    (s) => s.triggers.push({ table_name: "raw_evidence", trigger_name: "do_not_overwrite" }),
    "existing_trigger",
  ],
  [
    "wrong type",
    (s) =>
      (s.columns.find(
        (c) => c.table_name === "raw_evidence" && c.column_name === "collection_task_id",
      ).column_type = "varchar(36)"),
    "column_shape_drift",
  ],
  [
    "wrong collation",
    (s) =>
      (s.columns.find(
        (c) => c.table_name === "raw_evidence" && c.column_name === "collection_task_id",
      ).collation_name = "utf8mb4_unicode_ci"),
    "column_shape_drift",
  ],
  [
    "partial previous preparation",
    (s) =>
      s.columns.push({ table_name: "raw_evidence", column_name: "historical_collection_task_id" }),
    "already_prepared",
  ],
])
  test("refuses " + name + " before emitting any migration", () => {
    const s = clone();
    mutate(s);
    assert.throws(() => buildTaskProvenancePlan(s), new RegExp(code));
  });
test("offline CLI reopens exact output and refuses collisions without overwriting", async () => {
  const root = await mkdtemp(join(tmpdir(), "scoutops-task-lineage-test-"));
  try {
    const output = join(root, "candidate.json"),
      command = [
        "scripts/prepare-collection-task-provenance.mjs",
        source.pathname.replace(/^\/([A-Za-z]:)/, "$1"),
        output,
      ];
    // fileURLToPath handles Windows drive and Chinese path escaping, never shell interpolation.
    const { fileURLToPath } = await import("node:url");
    command[1] = fileURLToPath(source);
    const r = spawnSync(process.execPath, command, { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const b = await readFile(output),
      meta = JSON.parse(r.stdout);
    assert.equal(meta.sha256, createHash("sha256").update(b).digest("hex"));
    assert.equal(meta.bytes, b.length);
    assert.equal(meta.production_executable, false);
    const again = spawnSync(process.execPath, command, { encoding: "utf8" });
    assert.notEqual(again.status, 0);
    assert.ok((await readFile(output)).equals(b));
    const invalid = join(root, "invalid.json");
    await writeFile(invalid, JSON.stringify({ ...schema, read_only: false }));
    const failed = spawnSync(
      process.execPath,
      [command[0], invalid, join(root, "must-not-exist.json")],
      { encoding: "utf8" },
    );
    assert.notEqual(failed.status, 0);
    await assert.rejects(readFile(join(root, "must-not-exist.json")), { code: "ENOENT" });
  } finally {
    assert.equal(resolve(root, ".."), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
    console.log("temporary_root_deleted=" + root);
  }
});
