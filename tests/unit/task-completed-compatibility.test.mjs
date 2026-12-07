import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  buildTaskProvenancePlan,
  taskExecutionTables,
  retainedTaskLinks,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
import {
  inspectCompletedTaskCompatibilityJournal,
  createCompletedTaskCompatibilityVerifier,
} from "../../scripts/lib/task-completed-compatibility.mjs";
const sha = (v) => createHash("sha256").update(v).digest("hex"),
  hash = (v) => sha(JSON.stringify(v));
const schema = JSON.parse(
  await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
);
function fixture(change = () => {}) {
  const plan = buildTaskProvenancePlan(schema);
  const names = [
    ...new Set([
      ...taskExecutionTables,
      ...retainedTaskLinks.map((x) => x[0]),
      "file_assets",
      "account_owned_records",
      "account_ownership_cutover",
    ]),
  ].sort();
  const before = {
    protocol: "task-compatibility-preservation-v1",
    identity_sha256: "a".repeat(64),
    all_tables: names,
    tables: Object.fromEntries(
      names.map((n) => [
        n,
        { rows: 1, sha256: "b".repeat(64), schema_sha256: "c".repeat(64), primary_key: ["id"] },
      ]),
    ),
    files: { rows: 1, sha256: "d".repeat(64), verified: 1, preexisting_deleted_missing: 0 },
    execution_rows: Object.fromEntries(taskExecutionTables.map((n) => [n, 1])),
    compatibility_phase: "before",
  };
  const rows = [
    {
      kind: "rebase_begin",
      protocol: "task_compatibility_rebase_v1",
      binding_sha256: "e".repeat(64),
      original_journal_sha256: "f".repeat(64),
      original_uncertain_step: 2,
      original_uncertain_execution: "unknown",
      before,
    },
    {
      kind: "state_adopted",
      indices: [0, 1, 2, 3, 4],
      semantics: "observed_state_not_execution_claim",
      original_uncertain_execution: "unknown",
    },
  ];
  for (let index = 5; index < 96; index++)
    for (const kind of ["started", "verified"])
      rows.push({ kind, index, sha256: sha(plan.forward_statements[index]) });
  rows.push({ kind: "interrupted", completed_steps: 91, uncertain_step: null });
  change(rows);
  let prev = "0".repeat(64);
  const lines = rows.map((r, sequence) => {
    const line = JSON.stringify({ sequence, previous_sha256: prev, ...r });
    prev = sha(line);
    return line;
  });
  const bytes = Buffer.from(lines.join("\n") + "\n");
  const options = {
    journalSha256: sha(bytes),
    beforePreservationSha256: hash(before),
    pristineSchema: schema,
    forwardSha256: hash(plan.forward_statements),
    schemaSha256: plan.schema_sha256,
  };
  return {
    bytes,
    options,
    before,
    after: { ...structuredClone(before), compatibility_phase: "after" },
  };
}
test("exact185 immutable receipts retain interrupted semantics and grant no DDL or purge", () => {
  const f = fixture();
  const result = inspectCompletedTaskCompatibilityJournal(f.bytes, f.options);
  assert.equal(result.completed_statements, 91);
  assert.equal(result.executed_statements, 0);
  assert.equal(result.original_terminal_kind, "interrupted");
  assert.equal(result.can_purge, false);
});
for (const [name, change] of [
  ["uncertain last statement", (r) => (r.at(-1).uncertain_step = 95)],
  ["missing verified receipt", (r) => r.splice(4, 1)],
  ["wrong SQL digest", (r) => (r[3].sha256 = "0".repeat(64))],
  ["rewritten complete", (r) => (r.at(-1).kind = "complete")],
  ["invented old success", (r) => (r[0].original_uncertain_execution = "verified")],
  ["adoption expansion", (r) => r[1].indices.push(5)],
])
  test("rejects " + name + " even with recomputed outer SHA/chain", () => {
    const f = fixture(change);
    assert.throws(
      () => inspectCompletedTaskCompatibilityJournal(f.bytes, f.options),
      /task_completed_/,
    );
  });
test("full readback uses captured independent policy on same connection once, cannot replay", async () => {
  const f = fixture(),
    db = {},
    calls = [];
  const policy = {
    authorize: async () => calls.push("approval"),
    readOriginalJournal: async () => f.bytes,
  };
  for (const name of [
    "assertWritersStopped",
    "verifyDefinitions",
    "verifyOwnership",
    "verifyHistory",
  ])
    policy[name] = async (actual) => {
      assert.equal(actual, db);
      calls.push(name);
    };
  policy.captureAfter = async (actual) => {
    assert.equal(actual, db);
    return f.after;
  };
  const verifier = createCompletedTaskCompatibilityVerifier(policy, f.options);
  policy.verifyHistory = async () => {
    throw Error("mutable policy injected");
  };
  const result = await verifier.verify(db);
  assert.equal(result.preservation.status, "matched");
  assert.equal(result.executed_statements, 0);
  assert.equal(result.can_purge, false);
  assert.equal(calls.filter((x) => x === "verifyHistory").length, 2);
  await assert.rejects(verifier.verify(db), /no_automatic_replay/);
});
for (const fault of [
  "row",
  "file",
  "journal",
  "fence",
  "definition",
  "ownership",
  "history",
  "approval",
])
  test("completed verifier stops on " + fault + " before returning a receipt", async () => {
    const f = fixture();
    const fail = () => {
      throw Error("synthetic " + fault);
    };
    const p = {
      authorize: async () => {},
      readOriginalJournal: async () => f.bytes,
      assertWritersStopped: async () => {},
      verifyDefinitions: async () => {},
      verifyOwnership: async () => {},
      verifyHistory: async () => {},
      captureAfter: async () => f.after,
    };
    if (fault === "row") f.after.tables.file_assets.sha256 = "0".repeat(64);
    else if (fault === "file") f.after.files.sha256 = "0".repeat(64);
    else if (fault === "journal") p.readOriginalJournal = async () => Buffer.from("{}\n");
    else
      p[
        {
          fence: "assertWritersStopped",
          definition: "verifyDefinitions",
          ownership: "verifyOwnership",
          history: "verifyHistory",
          approval: "authorize",
        }[fault]
      ] = fail;
    await assert.rejects(createCompletedTaskCompatibilityVerifier(p, f.options).verify({}));
  });

import { validateCompletedTaskProvenance } from "../../scripts/lib/task-completed-approved-session.mjs";
import { projectTaskCompleteDefinitions } from "../../scripts/lib/task-definition-projection.mjs";
import { stableTaskCleanupJson } from "../../scripts/lib/task-cleanup-approved-policy.mjs";
function definitionsFixture() {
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

function authorizationFixture() {
  const f = fixture(),
    old = "1".repeat(40),
    current = "2".repeat(40),
    owner = "00000000-0000-4000-8000-000000000001";
  const chain = (records, stable = false) => {
    let previous = "0".repeat(64);
    return Buffer.from(
      records
        .map((r, sequence) => {
          const payload = { sequence, previous_sha256: previous, ...r };
          if (stable) {
            previous = sha(stableTaskCleanupJson(payload));
            return stableTaskCleanupJson({ ...payload, sha256: previous });
          }
          const raw = JSON.stringify(payload);
          previous = sha(raw);
          return raw;
        })
        .join("\n") + "\n",
    );
  };
  const projected = projectTaskCompleteDefinitions(definitionsFixture());
  const json = (v) => Buffer.from(JSON.stringify(v));
  const files = {
    completed_journal: f.bytes,
    cleanup_audit: chain(
      [{ phase: "approved", build_sha: old, pause_owner: owner }, { phase: "interrupted" }],
      true,
    ),
    dba_audit: chain(
      buildTaskProvenancePlan(schema).forward_statements.flatMap((sql, index) =>
        sql.startsWith("CREATE TRIGGER ") ? [{ phase: "verified", index }] : [],
      ),
    ),
    closed_audit: chain([
      { phase: "closed_verified", status: "locked_usage_verified", account_safe: true },
    ]),
    core_approval: json({
      build_sha: old,
      action: "task_compatibility_rebase",
      binding_sha256: "e".repeat(64),
    }),
    definitions: json({ before: projected.before, after: projected.after }),
    runtime_journal: json({ original: "unchanged" }),
  };
  files.dba_approval = json({
    core_approval_sha256: sha(files.core_approval),
    prior_journals: [{ sha256: "f".repeat(64) }],
  });
  files.maintenance_approval = json({ dba_approval_sha256: sha(files.dba_approval) });
  const boundary = {
    pristineSchema: schema,
    expectedSchemaSha256: f.options.schemaSha256,
    identity: { pause_owner: owner },
  };
  const approval = {
    protocol: "task-completed-postcheck-approval-v1",
    action: "completed_compatibility_postcheck_then_cleanup",
    production_root: "/www/wwwroot/ai选品",
    original_build_sha: old,
    build_sha: current,
    boundary_sha256: hash(boundary),
    cleanup_approval_sha256: "a".repeat(64),
    approval_event_sha256: "b".repeat(64),
    approved_by: "synthetic local test",
    window_start: new Date(Date.now() - 60000).toISOString(),
    window_end: new Date(Date.now() + 3600000).toISOString(),
    provenance: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, { sha256: sha(v) }])),
    before_preservation_sha256: f.options.beforePreservationSha256,
    forward_sha256: f.options.forwardSha256,
    after_definitions_sha256: projected.after.sha256,
  };
  return { approval, boundary, files, chain };
}
test("independent post approval validates original audit links without granting mutation", () => {
  const f = authorizationFixture(),
    r = validateCompletedTaskProvenance(f.approval, f.boundary, f.files);
  assert.equal(r.proof.executed_statements, 0);
  assert.equal(r.proof.can_purge, false);
});
for (const fault of [
  "action",
  "window",
  "boundary",
  "pause",
  "DBA receipts",
  "account closure",
  "old binding",
  "definitions",
])
  test("post approval refuses " + fault, () => {
    const f = authorizationFixture();
    if (fault === "action") f.approval.action = "task_compatibility_rebase";
    if (fault === "window") f.approval.window_end = new Date(Date.now() - 120000).toISOString();
    if (fault === "boundary") f.boundary.identity.pause_owner = "different";
    if (fault === "pause")
      f.files.cleanup_audit = f.chain(
        [
          { phase: "approved", build_sha: f.approval.original_build_sha, pause_owner: "different" },
          { phase: "interrupted" },
        ],
        true,
      );
    if (fault === "DBA receipts") f.files.dba_audit = f.chain([{ phase: "verified", index: 5 }]);
    if (fault === "account closure") f.files.closed_audit = f.chain([{ phase: "active_verified" }]);
    if (fault === "old binding")
      f.files.core_approval = Buffer.from(
        JSON.stringify({
          build_sha: f.approval.original_build_sha,
          action: "task_compatibility_rebase",
          binding_sha256: "0".repeat(64),
        }),
      );
    if (fault === "definitions") f.approval.after_definitions_sha256 = "0".repeat(64);
    assert.throws(
      () => validateCompletedTaskProvenance(f.approval, f.boundary, f.files),
      /task_completed_/,
    );
  });
