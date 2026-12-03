import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const entry = new URL("../../scripts/lib/task-compatibility-runner.mjs", import.meta.url);
let code = await readFile(process.env.SCOUTOPS_TASK_RECONCILIATION_SOURCE || entry, "utf8");
code = code.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, s) => "from " + JSON.stringify(new URL(s, entry).href),
);
const { reconcileTaskCompatibilityJournal } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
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
  const col = (name) => ({
    table: "fixture",
    name,
    type: "char(36)",
    nullable: "YES",
    collation: "ascii_general_ci",
    extra: "",
    generation: "",
  });
  const initial = {
    columns: [col("task_id")],
    fks: [
      {
        table: "fixture",
        column: "task_id",
        parent: "collection_tasks",
        parent_column: "id",
        name: "fk_fixture",
        rule: "SET NULL",
      },
    ],
    triggers: [],
    indexes: [],
    engines: [{ table: "fixture", engine: "InnoDB" }],
  };
  const added = structuredClone(initial);
  added.columns.push(col("historical_task_id"));
  const statements = [
    "ALTER TABLE `fixture` ADD COLUMN `historical_task_id` CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NULL;",
    "UPDATE `fixture` SET `historical_task_id`=`task_id`;",
    "ALTER TABLE `fixture` DROP FOREIGN KEY `fk_fixture`, MODIFY COLUMN `task_id` CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NULL, ADD CONSTRAINT `fk_fixture` FOREIGN KEY (`task_id`) REFERENCES `collection_tasks` (`id`) ON DELETE SET NULL;",
  ];
  const records = [
    {
      kind: "begin",
      schema_sha256: "1".repeat(64),
      forward_sha256: hash(statements),
      before: { retained: "synthetic-digests-only" },
    },
    { kind: "started", index: 0, sha256: hash(statements[0]) },
    { kind: "verified", index: 0, sha256: hash(statements[0]), metadata_sha256: digest(added) },
    { kind: "started", index: 1, sha256: hash(statements[1]) },
    { kind: "verified", index: 1, sha256: hash(statements[1]), metadata_sha256: digest(added) },
    { kind: "started", index: 2, sha256: hash(statements[2]) },
  ];
  const options = {
    originalStatements: statements,
    expectedSchemaSha256: "1".repeat(64),
    expectedForwardSha256: hash(statements),
    initialCatalog: initial,
    expectedInitialCatalogSha256: digest(initial),
    observedCatalog: added,
  };
  return { records, options, added, initial };
}
function bind(f) {
  const journalBytes = Buffer.from(f.records.map((v) => JSON.stringify(v)).join("\n") + "\n");
  return { ...f.options, journalBytes, expectedJournalSha256: hash(journalBytes) };
}
function observe() {
  if (typeof reconcileTaskCompatibilityJournal !== "function")
    return {
      scope: "offline_journal_and_catalog_no_database",
      capability: "unavailable",
      can_resume: false,
    };
  const r = reconcileTaskCompatibilityJournal(bind(fixture()));
  return {
    scope: "offline_journal_and_catalog_no_database",
    capability: "read_only_reconciliation",
    verified_steps: r.verified_steps,
    uncertain_step: r.uncertain_step,
    metadata_matches: r.metadata_matches,
    uncertain_execution: r.uncertain_execution,
    can_resume: r.can_resume,
    can_purge: r.can_purge,
  };
}
if (process.argv.includes("--observe")) console.log(JSON.stringify(observe()));
else {
  test("equivalent metadata before/after uncertain DDL never proves execution or permits resume", () => {
    const r = reconcileTaskCompatibilityJournal(bind(fixture()));
    assert.equal(r.verified_steps, 2);
    assert.equal(r.uncertain_step, 2);
    assert.deepEqual(r.metadata_matches, ["after_verified_prefix", "after_uncertain_statement"]);
    assert.equal(r.uncertain_execution, "unknown");
    assert.equal(r.can_resume, false);
    assert.equal(r.can_purge, false);
    assert.equal(r.preservation_verified, false);
  });
  test("uncertain metadata-only change may match after, but remains unknown and not authorized", () => {
    const f = fixture();
    f.records = f.records.slice(0, 2);
    const r = reconcileTaskCompatibilityJournal(bind(f));
    assert.deepEqual(r.metadata_matches, ["after_uncertain_statement"]);
    assert.equal(r.uncertain_step, 0);
    assert.equal(r.uncertain_execution, "unknown");
    assert.equal(r.can_resume, false);
  });
  test("before-only unknown step is not automatically replayed", () => {
    const f = fixture();
    f.records = f.records.slice(0, 2);
    f.options.observedCatalog = f.initial;
    const r = reconcileTaskCompatibilityJournal(bind(f));
    assert.deepEqual(r.metadata_matches, ["after_verified_prefix"]);
    assert.equal(r.uncertain_execution, "unknown");
    assert.equal(r.can_resume, false);
  });
  test("verified prefix without pending step remains a read-only report", () => {
    const f = fixture();
    f.records.pop();
    const r = reconcileTaskCompatibilityJournal(bind(f));
    assert.equal(r.uncertain_step, null);
    assert.equal(r.verified_steps, 2);
    assert.equal(r.can_resume, false);
  });
  test("a pending data backfill cannot be verified by unchanged metadata", () => {
    const f = fixture();
    f.records = f.records.slice(0, 4);
    const r = reconcileTaskCompatibilityJournal(bind(f));
    assert.equal(r.uncertain_step, 1);
    assert.deepEqual(r.metadata_matches, ["after_verified_prefix", "after_uncertain_statement"]);
    assert.equal(r.uncertain_execution, "unknown");
    assert.equal(r.preservation_verified, false);
  });
  test("an uncertain FK drop never authorizes starting old code or continuing deletion", () => {
    const f = fixture();
    f.options.originalStatements = ["ALTER TABLE `fixture` DROP FOREIGN KEY `fk_fixture`; ".trim()];
    f.options.expectedForwardSha256 = hash(f.options.originalStatements);
    f.records = [
      { ...f.records[0], forward_sha256: f.options.expectedForwardSha256 },
      { kind: "started", index: 0, sha256: hash(f.options.originalStatements[0]) },
    ];
    f.options.observedCatalog = structuredClone(f.initial);
    f.options.observedCatalog.fks = [];
    const r = reconcileTaskCompatibilityJournal(bind(f));
    assert.deepEqual(r.metadata_matches, ["after_uncertain_statement"]);
    assert.equal(r.can_resume, false);
    assert.equal(r.can_purge, false);
  });
  for (const [name, mutate] of [
    ["wrong statement hash", (f) => (f.records[1].sha256 = "2".repeat(64))],
    ["wrong metadata receipt", (f) => (f.records[2].metadata_sha256 = "2".repeat(64))],
    ["index gap", (f) => (f.records[1].index = 1)],
    ["verified without started", (f) => f.records.splice(1, 1)],
    ["duplicate started", (f) => f.records.splice(2, 0, structuredClone(f.records[1]))],
    ["unexpected complete", (f) => f.records.push({ kind: "complete" })],
    ["unknown record field", (f) => (f.records[1].resume = true)],
    ["new plan digest", (f) => (f.options.expectedForwardSha256 = "2".repeat(64))],
    ["schema mismatch", (f) => (f.options.expectedSchemaSha256 = "2".repeat(64))],
    ["initial catalog drift", (f) => (f.options.initialCatalog.engines[0].engine = "MyISAM")],
    ["observed foreign key drift", (f) => (f.options.observedCatalog.fks[0].rule = "CASCADE")],
    ["unknown catalogue field", (f) => (f.options.observedCatalog.secret = [])],
  ])
    test(`reconciliation rejects ${name}`, () => {
      const f = fixture();
      mutate(f);
      assert.throws(() => reconcileTaskCompatibilityJournal(bind(f)));
    });
  test("raw journal digest, UTF8, line completeness and size limits are fail-closed", () => {
    const options = bind(fixture());
    assert.throws(() =>
      reconcileTaskCompatibilityJournal({ ...options, expectedJournalSha256: "0".repeat(64) }),
    );
    for (const journalBytes of [
      Buffer.from('{"kind":"begin"}'),
      Buffer.from([255, 10]),
      Buffer.alloc(8 * 1024 * 1024 + 1, 32),
    ])
      assert.throws(() =>
        reconcileTaskCompatibilityJournal({
          ...options,
          journalBytes,
          expectedJournalSha256: hash(journalBytes),
        }),
      );
  });
  test("input catalog, raw journal and caller data remain unchanged; report contains no SQL or preservation payload", () => {
    const options = bind(fixture());
    const before = JSON.stringify(options),
      bytes = Buffer.from(options.journalBytes);
    const r = reconcileTaskCompatibilityJournal(options);
    assert.equal(JSON.stringify(options), before);
    assert.deepEqual(options.journalBytes, bytes);
    assert.ok(!JSON.stringify(r).includes("ALTER TABLE"));
    assert.ok(!JSON.stringify(r).includes("synthetic-digests-only"));
  });
}
