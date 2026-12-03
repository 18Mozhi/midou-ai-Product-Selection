import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  buildTaskProvenancePlan,
  taskExecutionTables,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
const entry = new URL("../../scripts/lib/task-compatibility-runner.mjs", import.meta.url);
let source = await readFile(process.env.SCOUTOPS_TASK_REBASE_SOURCE || entry, "utf8");
source = source.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, s) => "from " + JSON.stringify(new URL(s, entry).href),
);
const { proposeTaskCompatibilityRebase } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);
const schema = JSON.parse(
  await readFile(
    new URL("../fixtures/collection-task-provenance-schema.json", import.meta.url),
    "utf8",
  ),
);
const hash = (v) =>
  createHash("sha256")
    .update(typeof v === "string" || Buffer.isBuffer(v) ? v : JSON.stringify(v))
    .digest("hex");
const digest = (state) =>
  hash(
    Object.fromEntries(
      Object.entries(state).map(([k, rows]) => [
        k,
        rows
          .map((row) =>
            JSON.stringify(
              Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))),
            ),
          )
          .sort(),
      ]),
    ),
  );
function fixture() {
  const plan = buildTaskProvenancePlan(schema),
    replacementStatements = plan.forward_statements,
    originalStatements = [];
  // Reconstruct the original interleaved FK grouping from the unchanged fixture.
  for (let i = 0; i < replacementStatements.length; i++) {
    const m = /^ALTER TABLE `([^`]+)` (DROP FOREIGN KEY [\s\S]+);$/.exec(replacementStatements[i]);
    if (!m) {
      originalStatements.push(replacementStatements[i]);
      continue;
    }
    const tail = replacementStatements
      .slice(i, i + 3)
      .map((sql) => sql.match(/^ALTER TABLE `([^`]+)` ([\s\S]+);$/));
    assert.ok(tail.every((x) => x && x[1] === m[1]));
    const groups = tail.map((x) =>
      x[2].split(/,\s*(?=(?:DROP FOREIGN KEY|MODIFY COLUMN|ADD CONSTRAINT) )/),
    );
    assert.equal(groups[0].length, groups[1].length);
    assert.equal(groups[1].length, groups[2].length);
    originalStatements.push(
      `ALTER TABLE \`${m[1]}\` ${groups[0].flatMap((_, j) => groups.map((g) => g[j])).join(", ")};`,
    );
    i += 2;
  }
  assert.equal(
    hash(originalStatements),
    "6a8c020fd0fb2a87d829bc2c3b9dc9a8b36f2e26644b2d8da44acced911d7b30",
    "legacy fixture remains pinned to original073 compiler output",
  );
  assert.equal(originalStatements.length, 70);
  assert.equal(replacementStatements.length, 96);
  const tables = [...new Set([...taskExecutionTables, ...plan.retained_tables])];
  const initialCatalog = {
    columns: schema.columns.map((x) => ({
      table: x.table_name,
      name: x.column_name,
      type: x.column_type,
      nullable: x.is_nullable,
      collation: x.collation_name ?? null,
      extra: "",
      generation: "",
    })),
    fks: schema.fks.map((x) => ({
      table: x.table_name,
      column: x.column_name,
      parent: x.parent_table,
      parent_column: x.parent_column,
      name: x.constraint_name,
      rule: x.delete_rule,
    })),
    triggers: [],
    indexes: [],
    engines: tables.map((table) => ({ table, engine: "InnoDB" })),
  };
  const observedCatalog = structuredClone(initialCatalog);
  observedCatalog.columns.push({
    table: "automatic_source_schedules",
    name: "historical_last_task_id",
    type: "char(36)",
    nullable: "YES",
    collation: "ascii_general_ci",
    extra: "",
    generation: "",
  });
  const records = [
    {
      kind: "begin",
      schema_sha256: plan.schema_sha256,
      forward_sha256: hash(originalStatements),
      before: { scope: "synthetic_preservation_digests" },
    },
    { kind: "started", index: 0, sha256: hash(originalStatements[0]) },
    {
      kind: "verified",
      index: 0,
      sha256: hash(originalStatements[0]),
      metadata_sha256: digest(observedCatalog),
    },
    { kind: "started", index: 1, sha256: hash(originalStatements[1]) },
    {
      kind: "verified",
      index: 1,
      sha256: hash(originalStatements[1]),
      metadata_sha256: digest(observedCatalog),
    },
    { kind: "started", index: 2, sha256: hash(originalStatements[2]) },
  ];
  const journalBytes = Buffer.from(records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return {
    reconciliationInput: {
      journalBytes,
      expectedJournalSha256: hash(journalBytes),
      originalStatements,
      expectedSchemaSha256: plan.schema_sha256,
      expectedForwardSha256: hash(originalStatements),
      initialCatalog,
      expectedInitialCatalogSha256: digest(initialCatalog),
      observedCatalog,
    },
    replacementStatements,
    expectedReplacementForwardSha256: hash(replacementStatements),
  };
}
function observe() {
  if (typeof proposeTaskCompatibilityRebase !== "function")
    return {
      scope: "offline_rebase_proposal_no_execution",
      capability: "unavailable",
      execution_enabled: false,
    };
  const p = proposeTaskCompatibilityRebase(fixture());
  return {
    scope: "offline_rebase_proposal_no_execution",
    capability: "proposal_only",
    adoption_candidate_indices: p.adoption_candidate_indices,
    remaining_statement_count: p.remaining_statement_count,
    original_uncertain_execution: p.original_uncertain_execution,
    execution_enabled: p.execution_enabled,
    can_resume: p.can_resume,
    can_purge: p.can_purge,
  };
}
if (process.argv.includes("--observe")) console.log(JSON.stringify(observe()));
else {
  test("proposal skips no operation as executed and preserves original unknown outcome", () => {
    const p = proposeTaskCompatibilityRebase(fixture());
    assert.deepEqual(p.adoption_candidate_indices, [0, 1, 2, 3, 4]);
    assert.equal(p.remaining_statement_count, 91);
    assert.equal(p.original_uncertain_execution, "unknown");
    assert.equal(p.adoption_mode, "observed_state_candidate_not_execution_receipt");
    assert.equal(p.requires_new_approval, true);
    assert.equal(p.execution_enabled, false);
    assert.equal(p.can_resume, false);
    assert.equal(p.can_purge, false);
    assert.equal(p.current_data_match_verified, false);
    assert.equal(p.current_table_definition_verified, false);
    assert.equal(p.catalog_equivalence_scope, "tracked_columns_fks_triggers_indexes_engines_only");
    assert.equal(p.preservation_verified, false);
  });
  test("candidate requires fresh writer, ownership, preservation, byte-exact lineage and new audit gates", () => {
    const p = proposeTaskCompatibilityRebase(fixture());
    for (const gate of [
      "new_specific_authorization",
      "same_connection_stopped_writer_fence",
      "current_full_ownership",
      "current_full_table_definition",
      "current_full_data_and_file_preservation",
      "current_byte_exact_history_match",
      "new_append_only_audit_link",
    ])
      assert.ok(p.required_gates.includes(gate));
    assert.equal(p.remaining_start_index, 5);
    assert.equal(p.replacement_statement_count, 96);
    assert.equal(p.final_catalog_equivalent, true);
  });
  for (const [name, mutate, rebind] of [
    ["replacement digest", (f) => (f.expectedReplacementForwardSha256 = "0".repeat(64)), false],
    ["changed backfill", (f) => (f.replacementStatements[1] += " -- altered"), true],
    [
      "changed trigger",
      (f) =>
        (f.replacementStatements[5] = f.replacementStatements[5].replace(
          "BEGIN",
          "BEGIN SET @bad=1;",
        )),
      true,
    ],
    [
      "different history column",
      (f) =>
        (f.replacementStatements[0] = f.replacementStatements[0].replace(
          "historical_last_task_id",
          "historical_other",
        )),
      true,
    ],
    [
      "different FK rule",
      (f) =>
        (f.replacementStatements[4] = f.replacementStatements[4].replace("SET NULL", "CASCADE")),
      true,
    ],
    ["removed tail step", (f) => f.replacementStatements.pop(), true],
    [
      "reordered drop and add",
      (f) =>
        ([f.replacementStatements[2], f.replacementStatements[4]] = [
          f.replacementStatements[4],
          f.replacementStatements[2],
        ]),
      true,
    ],
    [
      "new arbitrary DML",
      (f) => (f.replacementStatements[8] = "UPDATE users SET status='disabled';"),
      true,
    ],
  ])
    test(`proposal rejects ${name}`, () => {
      const f = fixture();
      mutate(f);
      if (rebind) f.expectedReplacementForwardSha256 = hash(f.replacementStatements);
      assert.throws(() => proposeTaskCompatibilityRebase(f));
    });
  test("a data-changing unknown tail cannot be adopted from metadata", () => {
    const f = fixture(),
      r = f.reconciliationInput;
    const records = JSON.parse(
      JSON.stringify(r.journalBytes.toString().trim().split("\n").map(JSON.parse)),
    );
    r.journalBytes = Buffer.from(
      records
        .slice(0, 4)
        .map((v) => JSON.stringify(v))
        .join("\n") + "\n",
    );
    r.expectedJournalSha256 = hash(r.journalBytes);
    assert.throws(() => proposeTaskCompatibilityRebase(f));
  });
  test("caller claims of freshness, preservation or authorization cannot enable execution", () => {
    const f = fixture();
    f.fresh = true;
    f.authorized = true;
    f.preservation_verified = true;
    const p = proposeTaskCompatibilityRebase(f);
    assert.equal(p.execution_enabled, false);
    assert.equal(p.can_resume, false);
    assert.equal(p.preservation_verified, false);
  });
  test("proposal never mutates input, emits SQL or returns the old preservation payload", () => {
    const f = fixture(),
      before = JSON.stringify(f);
    const p = proposeTaskCompatibilityRebase(f);
    assert.equal(JSON.stringify(f), before);
    assert.ok(!JSON.stringify(p).includes("ALTER TABLE"));
    assert.ok(!JSON.stringify(p).includes("synthetic_preservation_digests"));
  });
}
