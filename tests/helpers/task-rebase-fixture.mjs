import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  buildTaskProvenancePlan,
  taskExecutionTables,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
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
export function taskRebaseFixture() {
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
