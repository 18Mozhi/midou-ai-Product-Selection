import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  evidenceQueryFixture,
  ids,
  id,
  digest,
  content,
} from "../helpers/evidence-lineage-query-fixture.mjs";
import {
  browserEvidencePrePurgeAssertion as pre,
  browserEvidenceRetainedAssertion as post,
  browserEvidenceFileSchemaPrecondition as metadata,
} from "../../scripts/lib/browser-evidence-preservation.mjs";

const entry = resolve("scripts/lib/collection-task-provenance-plan.mjs");
const code = (
  await readFile(process.env.SCOUTOPS_BROWSER_LINEAGE_PLAN || entry, "utf8")
).replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, rel) =>
    "from " + JSON.stringify(new URL(rel, pathToFileURL(entry)).href),
);
const { buildTaskProvenancePlan } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
test("offline candidate requires browser account/schema/reference gates before and after purge", async () => {
  const schema = JSON.parse(
    await readFile(
      "tests/fixtures/collection-task-provenance-schema.json",
      "utf8",
    ),
  );
  const plan = buildTaskProvenancePlan(schema);
  assert.ok(plan.post_backfill_lineage_assertions.includes(pre));
  assert.equal(plan.browser_evidence_preservation.after_purge_assertion, post);
  assert.deepEqual(
    plan.browser_evidence_preservation.required_readonly_preconditions,
    [metadata],
  );
  assert.equal(plan.browser_evidence_preservation.expected_mismatches, 0);
  assert.equal(plan.production_executable, false);
  assert.deepEqual(plan.deletion_statements, []);
});

function fixture() {
  const f = evidenceQueryFixture();
  f.sql.exec(`CREATE TABLE browser_collection_jobs(id TEXT PRIMARY KEY,
    collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE,
    collection_subquery_id TEXT REFERENCES collection_subqueries(id) ON DELETE CASCADE,provider_id TEXT);
    CREATE TABLE browser_evidence_artifacts(id TEXT PRIMARY KEY,
      collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,
      collection_subquery_id TEXT REFERENCES collection_subqueries(id) ON DELETE SET NULL,
      browser_job_id TEXT REFERENCES browser_collection_jobs(id) ON DELETE SET NULL,
      historical_collection_task_id TEXT,historical_collection_subquery_id TEXT,historical_browser_job_id TEXT,
      provider_id TEXT,file_asset_id TEXT,size_bytes INTEGER,content_sha256 TEXT);`);
  f.insert("browser_collection_jobs", {
    id: id(20),
    collection_task_id: ids.task,
    collection_subquery_id: ids.subquery,
    provider_id: ids.provider,
  });
  f.insert("browser_evidence_artifacts", {
    id: id(21),
    collection_task_id: ids.task,
    collection_subquery_id: ids.subquery,
    browser_job_id: id(20),
    historical_collection_task_id: ids.task,
    historical_collection_subquery_id: ids.subquery,
    historical_browser_job_id: id(20),
    provider_id: ids.provider,
    file_asset_id: ids.asset,
    size_bytes: content.length,
    content_sha256: digest,
  });
  f.insert("account_owned_records", {
    source_table: "browser_evidence_artifacts",
    source_id: id(21),
    account_id: ids.account,
    reason: "exclusive_owner",
  });
  return {
    ...f,
    count: (sql) => f.sql.prepare(sql.replaceAll("<=>", "IS")).get().mismatches,
  };
}
test("actual browser reference predicates survive candidate nulling while original ledger/files remain", () => {
  const f = fixture();
  try {
    assert.equal(f.count(pre), 0);
    assert.equal(f.count(post), 0);
    const files = JSON.stringify(
      f.sql.prepare("SELECT * FROM file_assets").all(),
    );
    f.removeTasks();
    assert.equal(f.count(pre), 1);
    assert.equal(f.count(post), 0);
    assert.equal(
      JSON.stringify(f.sql.prepare("SELECT * FROM file_assets").all()),
      files,
    );
    const a = f.sql.prepare("SELECT * FROM browser_evidence_artifacts").get();
    assert.deepEqual(
      [
        a.historical_collection_task_id,
        a.historical_collection_subquery_id,
        a.historical_browser_job_id,
      ],
      [ids.task, ids.subquery, id(20)],
    );
  } finally {
    f.close();
  }
});
for (const [name, sql] of [
  [
    "task history",
    "UPDATE browser_evidence_artifacts SET historical_collection_task_id=NULL",
  ],
  [
    "query history",
    "UPDATE browser_evidence_artifacts SET historical_collection_subquery_id=NULL",
  ],
  [
    "job history",
    "UPDATE browser_evidence_artifacts SET historical_browser_job_id=NULL",
  ],
  [
    "job pairing",
    `UPDATE browser_collection_jobs SET collection_subquery_id=NULL`,
  ],
  [
    "job provider",
    `UPDATE browser_collection_jobs SET provider_id='${id(99)}'`,
  ],
  [
    "query provider",
    `UPDATE collection_subqueries SET provider_id='${id(99)}'`,
  ],
  ["task account", `UPDATE collection_tasks SET account_id='${ids.other}'`],
  ["file native account", `UPDATE file_assets SET account_id='${ids.other}'`],
  ["file size", "UPDATE file_assets SET size_bytes=size_bytes+1"],
  ["file hash", `UPDATE file_assets SET content_sha256='${"a".repeat(64)}'`],
  ["file category", "UPDATE file_assets SET category='export'"],
  ["cutover", "UPDATE account_ownership_cutover SET contract_version=24"],
  ...[
    "browser_evidence_artifacts",
    "file_assets",
    "collection_tasks",
    "collection_subqueries",
  ].map((t) => [
    "missing " + t + " owner",
    `DELETE FROM account_owned_records WHERE source_table='${t}'`,
  ]),
  ...[
    "browser_evidence_artifacts",
    "file_assets",
    "collection_tasks",
    "collection_subqueries",
  ].map((t) => [
    "foreign " + t + " owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='${t}'`,
  ]),
  [
    "invalid shared owner",
    `UPDATE account_owned_records SET reason='shared' WHERE source_table='browser_evidence_artifacts'; UPDATE account_ownership_cutover SET primary_account_id='${ids.other}'`,
  ],
])
  test(`browser lineage gate counts, rather than hides, invalid ${name}`, () => {
    const f = fixture();
    try {
      f.sql.exec(sql);
      assert.equal(f.count(pre), 1);
      assert.equal(f.count(post), 1);
    } finally {
      f.close();
    }
  });

test("retained gate refuses conflicting live parents or missing ledger after deletion", () => {
  for (const mode of ["task", "query", "job", "missing_owner"]) {
    const f = fixture();
    try {
      f.removeTasks();
      assert.equal(f.count(post), 0);
      if (mode === "task")
        f.insert("collection_tasks", { id: ids.task, account_id: ids.other });
      if (mode === "query") {
        f.insert("collection_tasks", { id: id(99), account_id: ids.account });
        f.insert("collection_subqueries", {
          id: ids.subquery,
          task_id: id(99),
          provider_id: ids.provider,
        });
      }
      if (mode === "job")
        f.insert("browser_collection_jobs", {
          id: id(20),
          collection_task_id: null,
          collection_subquery_id: null,
          provider_id: ids.provider,
        });
      if (mode === "missing_owner")
        f.sql.exec(
          "DELETE FROM account_owned_records WHERE source_table='collection_tasks'",
        );
      assert.equal(f.count(post), 1, mode);
    } finally {
      f.close();
    }
  }
});

for (const mode of [
  "valid",
  "absent",
  "partial",
  "wrong_type",
  "nullable",
  "wrong_collation",
  "no_context",
])
  test(`native file schema gate fails closed: ${mode}`, () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.function("DATABASE", () => "product_scout");
      db.exec(`ATTACH DATABASE ':memory:' AS information_schema;
      CREATE TABLE information_schema.COLUMNS(TABLE_SCHEMA TEXT,TABLE_NAME TEXT,COLUMN_NAME TEXT,COLUMN_TYPE TEXT,IS_NULLABLE TEXT,COLLATION_NAME TEXT);`);
      const put = (
        name,
        type,
        nullable = "NO",
        collation = "ascii_general_ci",
      ) =>
        db
          .prepare(
            "INSERT INTO information_schema.COLUMNS VALUES('product_scout','file_assets',?,?,?,?)",
          )
          .run(name, type, nullable, collation);
      if (mode !== "absent") {
        put(
          "account_id",
          mode === "wrong_type" ? "varchar(36)" : "char(36)",
          mode === "nullable" ? "YES" : "NO",
          mode === "wrong_collation"
            ? "utf8mb4_general_ci"
            : "ascii_general_ci",
        );
        if (mode !== "no_context") put("historical_context", "json");
        if (mode === "partial") put("organization_id", "char(36)");
      }
      assert.equal(
        db.prepare(metadata.sql).get().mismatches,
        mode === "valid" ? 0 : 1,
      );
    } finally {
      db.close();
    }
  });
