import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
  evidenceQueryFixture,
  ids,
  id,
  content,
  relativePath,
} from "../helpers/evidence-lineage-query-fixture.mjs";
import {
  taskExecutionTables,
  retainedTaskLinks,
  buildTaskProvenancePlan,
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
import { writeAccountEvidenceFile } from "@scoutops/storage";
import {
  originalBusinessTables,
  captureOriginalBusinessRows,
  compareOriginalBusinessRows,
} from "../../scripts/lib/account-original-business-rows.mjs";

import { runCollectionTaskHistoryPurge } from "../../scripts/lib/collection-task-history-purge.mjs";
import { sourcingContextColumns } from "../../scripts/lib/sourcing-task-context-plan.mjs";

const entry = resolve("scripts/lib/task-cleanup-preservation.mjs");
const code = (
  await readFile(process.env.SCOUTOPS_CLEANUP_PRESERVATION_SOURCE || entry, "utf8")
).replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, rel) => "from " + JSON.stringify(new URL(rel, pathToFileURL(entry)).href),
);
const {
  captureTaskCleanupPreservation: capture,
  captureTaskRebasePreservation: captureRebase,
  compareTaskCleanupPreservation: compare,
  verifyTaskCleanupResult: verifyResult,
  captureTaskCompatibilityPreservation: captureCompatibility,
  compareTaskCompatibilityPreservation: compareCompatibility,
  taskCompatibilityAddedColumns: addedColumns,
  withTaskCleanupPreservationTransaction: preservingTransaction,
  capturePurgedTaskOriginalPreservation: capturePurgedOriginal,
  comparePurgedTaskOriginalPreservation: comparePurgedOriginal,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(code + "\n//# sourceURL=scoutops-cleanup-preservation-fixture.mjs\n").toString(
      "base64",
    )
);

function beforeCompatibility(f) {
  for (const [table, names] of Object.entries(addedColumns)) {
    const fields = f.sql
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((x) => x.name);
    for (const name of names)
      if (fields.includes(name)) f.sql.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
  }
}
function installCompatibility(f) {
  for (const [table, names] of Object.entries(addedColumns))
    for (const name of names) f.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
  for (const [table, field] of retainedTaskLinks)
    f.sql.exec(`UPDATE ${table} SET historical_${field}=${field}`);
}

async function fixture(run) {
  const f = evidenceQueryFixture();
  const root = await mkdtemp(join(tmpdir(), "scoutops-cleanup-fingerprint-"));
  const calls = [];
  let inTransaction = false,
    fences = 0;
  try {
    // The shared reader fixture omits this key; match the real 0077 staging DDL.
    f.sql.exec(`ALTER TABLE account_retirement_records RENAME TO old_retirement_records;
      CREATE TABLE account_retirement_records(run_id TEXT,source_table TEXT,source_id TEXT,legacy_org_id TEXT,legacy_workspace_id TEXT,
        PRIMARY KEY(run_id,source_table,source_id));
      INSERT INTO account_retirement_records SELECT * FROM old_retirement_records;
      DROP TABLE old_retirement_records;`);
    for (const name of [
      ...originalBusinessTables,
      ...taskExecutionTables,
      ...new Set(retainedTaskLinks.map((x) => x[0])),
    ])
      f.sql.exec(`CREATE TABLE IF NOT EXISTS ${name}(id TEXT PRIMARY KEY)`);
    for (const [table, field] of retainedTaskLinks) {
      const fields = f.sql
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((x) => x.name);
      for (const name of [field, "historical_" + field])
        if (!fields.includes(name)) f.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
    }
    f.sql.exec(`ALTER TABLE file_assets ADD COLUMN historical_context TEXT;
      ALTER TABLE normalized_records ADD COLUMN payload_json TEXT;
      UPDATE normalized_records SET payload_json='{"title":"secret synthetic original"}';
      CREATE TABLE business_results(id TEXT PRIMARY KEY,account_id TEXT,provider_id TEXT,payload_json TEXT);
      CREATE TABLE business_audit(id TEXT PRIMARY KEY,message TEXT);
      INSERT INTO business_results VALUES('result-1','${ids.account}','${ids.provider}','original result');
      INSERT INTO business_audit VALUES('audit-1','original audit');
      INSERT INTO tasks(id,collection_task_id,historical_collection_task_id) VALUES('business-task','${ids.task}','${ids.task}');`);
    f.sql.function("SHA2", (v, bits) => {
      assert.equal(bits, 256);
      return createHash("sha256").update(v).digest("hex");
    });
    f.sql.function("HEX", (v) =>
      v === null ? null : Buffer.from(v).toString("hex").toUpperCase(),
    );
    f.sql.function("JSON_UNQUOTE", (v) => v);
    const db = {
      async query(sql, args = []) {
        calls.push(sql);
        if (sql.startsWith("SELECT DATABASE()"))
          return [
            [
              {
                db: "product_scout",
                version: "5.7.44-log",
                time_zone: "+08:00",
                charset: "utf8mb4",
                collation: "utf8mb4_unicode_ci",
                sql_mode: "STRICT_TRANS_TABLES",
                authenticated_as: "product_scout@localhost",
              },
            ],
          ];
        if (sql.startsWith("SET TRANSACTION")) return [[]];
        if (sql.startsWith("START TRANSACTION")) {
          assert.equal(inTransaction, false);
          f.sql.exec("BEGIN");
          inTransaction = true;
          return [[]];
        }
        if (sql.includes("FROM information_schema.TABLES"))
          return [
            f.sql
              .prepare(
                "SELECT name table_name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
              )
              .all(),
          ];
        // The SQL metadata gate itself is exercised by browser-evidence-preservation.test;
        // here adapt actual SQLite fixture columns to its declared native MySQL shape.
        if (sql.includes("information_schema.COLUMNS")) {
          const fields = f.sql
            .prepare("PRAGMA table_info(file_assets)")
            .all()
            .map((x) => x.name);
          return [
            [
              {
                mismatches:
                  fields.includes("account_id") && fields.includes("historical_context") ? 0 : 1,
              },
            ],
          ];
        }
        const full = /^SHOW (?:FULL )?COLUMNS FROM `([a-z_]+)`$/.exec(sql);
        if (full)
          return [
            f.sql
              .prepare(`PRAGMA table_info(${full[1]})`)
              .all()
              .map((x) => ({
                Field: x.name,
                Type: x.type,
                Null: x.notnull ? "NO" : "YES",
                Key: x.pk ? "PRI" : "",
                Default: x.dflt_value,
                Extra: "",
                Collation: null,
              })),
          ];
        const index = /^SHOW INDEX FROM `([a-z_]+)`/.exec(sql);
        if (index)
          return [
            f.sql
              .prepare(`PRAGMA table_info(${index[1]})`)
              .all()
              .filter((x) => x.pk)
              .map((x) => ({
                Column_name: x.name,
                Seq_in_index: x.pk,
                Non_unique: 0,
                Sub_part: null,
              })),
          ];
        const translated = sql.replaceAll("<=>", "IS").replace(/ AS BINARY\)/g, " AS BLOB)");
        return [f.sql.prepare(translated).all(...args)];
      },
      async commit() {
        calls.push("COMMIT");
        f.sql.exec("COMMIT");
        inTransaction = false;
      },
      async rollback() {
        calls.push("ROLLBACK");
        f.sql.exec("ROLLBACK");
        inTransaction = false;
      },
    };
    const options = {
      evidenceRoot: root,
      async assertFence() {
        assert.equal(inTransaction, false);
        fences++;
      },
    };
    await writeAccountEvidenceFile(root, relativePath, content);
    await run({
      ...f,
      root,
      db,
      calls,
      options,
      files: () => fences,
      assertTransactionFence: async () => {
        fences++;
      },
      snapshot: () => capture(db, options),
    });
  } finally {
    if (inTransaction) f.sql.exec("ROLLBACK");
    f.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("full retained database/file hashes match after only execution rows and detached FKs change", async () => {
  await fixture(async (f) => {
    const before = await f.snapshot();
    f.removeTasks();
    const after = await f.snapshot();
    const result = compare(before, after);
    assert.equal(result.status, "matched");
    assert.equal(result.verified_files, 1);
    assert.equal(verifyResult(before, after).execution_tables_empty, 9);
    for (const name of taskExecutionTables) assert.equal(before.tables[name], undefined);
    for (const name of [
      "tasks",
      "business_results",
      "business_audit",
      "account_owned_records",
      "file_assets",
      "raw_evidence",
      "normalized_records",
    ])
      assert.ok(before.tables[name]);
    assert.equal(f.files(), 4);
    const output = JSON.stringify(after);
    for (const secret of [
      ids.account,
      ids.evidence,
      "secret synthetic original",
      relativePath,
      "original audit",
    ])
      assert.equal(output.includes(secret), false);
    assert.ok(
      f.calls.every((s) => /^(SELECT|SHOW|SET TRANSACTION|START TRANSACTION|ROLLBACK)/.test(s)),
    );
  });
});

test("old account-migration fingerprint is intentionally not a task-cleanup contract", async () => {
  await fixture(async (f) => {
    const oldBefore = await captureOriginalBusinessRows(f.db);
    const before = await f.snapshot();
    f.sql.exec(
      `UPDATE raw_evidence SET account_id='${ids.other}',history_chain=X'${"02".repeat(32)}'`,
    );
    const oldAfter = await captureOriginalBusinessRows(f.db);
    assert.equal(
      Object.values(compareOriginalBusinessRows(oldBefore, oldAfter)).some(
        (x) => x.status === "mismatch",
      ),
      false,
    );
    const after = await f.snapshot();
    assert.throws(() => compare(before, after), /preservation_mismatch/);
    f.removeTasks();
    const cleared = await captureOriginalBusinessRows(f.db);
    assert.equal(
      compareOriginalBusinessRows(oldBefore, cleared).collection_tasks.status,
      "mismatch",
    );
  });
});

for (const [name, sql] of [
  ["original account", `UPDATE raw_evidence SET account_id='${ids.other}'`],
  ["original provider", `UPDATE raw_evidence SET provider_id='${id(99)}'`],
  ["history chain", `UPDATE raw_evidence SET history_chain=X'${"02".repeat(32)}'`],
  ["payload", `UPDATE normalized_records SET payload_json='{"title":"changed"}'`],
  [
    "ownership ledger",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='raw_evidence'`,
  ],
  ["audit update", "UPDATE business_audit SET message='changed'"],
  ["audit removal", "DELETE FROM business_audit"],
  ["business task removal", "DELETE FROM tasks"],
  ["result addition", "INSERT INTO business_results VALUES('result-2','a','p','new')"],
  ["schema addition", "ALTER TABLE business_results ADD COLUMN extra TEXT"],
  ["table addition", "CREATE TABLE another_result(id TEXT PRIMARY KEY)"],
])
  test(`full preservation rejects ${name}`, async () => {
    await fixture(async (f) => {
      const before = await f.snapshot();
      f.sql.exec(sql);
      const after = await f.snapshot();
      assert.throws(() => compare(before, after), /cleanup_preservation_mismatch/);
    });
  });

test("composite primary-key pagination hashes every retained row beyond one batch", async () => {
  await fixture(async (f) => {
    for (let i = 0; i < 260; i++)
      f.insert("account_owned_records", {
        source_table: "z_extra",
        source_id: id(1000 + i),
        account_id: ids.account,
        reason: "exclusive_owner",
      });
    const before = await f.snapshot();
    assert.equal(before.tables.account_owned_records.rows, 266);
    assert.ok(
      f.calls.some((s) => s.includes("FROM `account_owned_records` t WHERE") && s.includes(" OR ")),
    );
    f.sql.exec(`UPDATE account_owned_records SET reason='changed' WHERE source_id='${id(1259)}'`);
    const after = await f.snapshot();
    assert.throws(() => compare(before, after), /preservation_mismatch/);
  });
});

for (const [name, sql, pattern] of [
  [
    "not backfilled",
    "ALTER TABLE raw_evidence DROP COLUMN historical_collection_task_id",
    /backfill_required/,
  ],
  [
    "history conflict",
    `UPDATE raw_evidence SET historical_collection_task_id='${id(99)}'`,
    /history_conflict/,
  ],
  ["missing execution table", "DROP TABLE collection_task_outbox", /table_set_invalid/],
  ["missing primary key", "CREATE TABLE no_primary_key(value TEXT)", /primary_key_invalid/],
  [
    "file owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='file_assets'`,
    /file_owner_or_cursor_invalid/,
  ],
])
  test(`capture fails closed on ${name}`, async () => {
    await fixture(async (f) => {
      f.sql.exec(sql);
      await assert.rejects(f.snapshot(), pattern);
      assert.equal(f.calls.at(-1), "ROLLBACK");
    });
  });

test("actual file tampering or active-file disappearance cannot pass a row-only hash", async () => {
  await fixture(async (f) => {
    await writeFile(join(f.root, relativePath), Buffer.alloc(content.length, 65));
    await assert.rejects(f.snapshot(), /file_hash_mismatch/);
    await rm(join(f.root, relativePath));
    await assert.rejects(f.snapshot(), /file_missing/);
  });
});
test("preexisting logically deleted missing file is recorded, not called verified or recovered", async () => {
  await fixture(async (f) => {
    f.sql.exec("UPDATE file_assets SET status='deleted'");
    const before = await f.snapshot();
    await rm(join(f.root, relativePath));
    const missing = await f.snapshot();
    assert.throws(() => compare(before, missing), /preservation_mismatch/);
    assert.deepEqual(compare(missing, await f.snapshot()), {
      status: "matched",
      tables: Object.keys(missing.tables).length,
      files: 1,
      verified_files: 0,
      preexisting_deleted_missing: 1,
    });
  });
});
test("fence required before start and checked freshly after rollback", async () => {
  await fixture(async (f) => {
    await assert.rejects(capture(f.db, { evidenceRoot: f.root }), /fence_and_root_required/);
    let checks = 0;
    await assert.rejects(
      capture(f.db, {
        evidenceRoot: f.root,
        async assertFence() {
          checks++;
          if (checks === 2) {
            assert.equal(f.calls.at(-1), "ROLLBACK");
            throw Error("fence_lost");
          }
        },
      }),
      /fence_lost/,
    );
    assert.equal(checks, 2);
  });
});
test("matched preservation cannot be substituted for an actually empty execution queue", async () => {
  await fixture(async (f) => {
    const before = await f.snapshot();
    const after = await f.snapshot();
    assert.equal(compare(before, after).status, "matched");
    assert.throws(() => verifyResult(before, after), /cleanup_execution_rows_remain/);
    for (const table of taskExecutionTables) {
      const changed = structuredClone(after);
      changed.execution_rows[table] = 1;
      assert.throws(() => verifyResult(before, changed), /cleanup_execution_rows_remain/);
    }
  });
});
test("missing table hashes, malformed file counts and identity drift fail closed", async () => {
  await fixture(async (f) => {
    const before = await f.snapshot();
    for (const change of [
      (s) => delete s.tables.raw_evidence,
      (s) => (s.tables.raw_evidence = null),
      (s) => (s.files.verified = -1),
      (s) => delete s.execution_rows.collection_task_events,
    ]) {
      const altered = structuredClone(before);
      change(altered);
      assert.throws(() => compare(before, altered), /cleanup_preservation_snapshot_invalid/);
    }
    const altered = structuredClone(before);
    altered.identity_sha256 = "a".repeat(64);
    assert.throws(() => compare(before, altered), /cleanup_preservation_mismatch/);
  });
});
test("compatibility snapshots preserve every original table including execution rows across approved additions", async () => {
  await fixture(async (f) => {
    beforeCompatibility(f);
    const before = await captureCompatibility(f.db, {
      ...f.options,
      stage: "before",
    });
    for (const name of taskExecutionTables) assert.ok(before.tables[name]);
    installCompatibility(f);
    const after = await captureCompatibility(f.db, {
      ...f.options,
      stage: "after",
    });
    assert.equal(compareCompatibility(before, after).status, "matched");
    assert.throws(() => compareCompatibility(before, before), /phase_invalid/);
    assert.throws(() => compareCompatibility(after, after), /phase_invalid/);
    assert.throws(() => verifyResult(before, after), /snapshot_invalid/);
  });
});

for (const [name, sql] of [
  ["task account", `UPDATE collection_tasks SET account_id='${ids.other}'`],
  ["query provider", `UPDATE collection_subqueries SET provider_id='${id(99)}'`],
  ["original history chain", `UPDATE raw_evidence SET history_chain=X'${"02".repeat(32)}'`],
  ["original payload", `UPDATE normalized_records SET payload_json='{"title":"changed"}'`],
  ["audit", `UPDATE business_audit SET message='changed'`],
  ["unexpected new field", `ALTER TABLE business_results ADD COLUMN unexpected TEXT`],
  ["execution history removal", `DELETE FROM collection_task_events`],
])
  test(`compatibility fingerprint refuses ${name}`, async () => {
    await fixture(async (f) => {
      beforeCompatibility(f);
      f.sql.exec("INSERT INTO collection_task_events(id) VALUES('original-event')");
      const before = await captureCompatibility(f.db, {
        ...f.options,
        stage: "before",
      });
      installCompatibility(f);
      f.sql.exec(sql);
      const after = await captureCompatibility(f.db, {
        ...f.options,
        stage: "after",
      });
      assert.throws(() => compareCompatibility(before, after), /preservation_mismatch/);
    });
  });

test("compatibility field-presence, phase and original-pointer checks fail closed", async () => {
  await fixture(async (f) => {
    await assert.rejects(captureCompatibility(f.db, f.options), /stage_required/);
    await assert.rejects(
      captureCompatibility(f.db, { ...f.options, stage: "before" }),
      /column_stage_invalid/,
    );
    beforeCompatibility(f);
    await assert.rejects(
      captureCompatibility(f.db, { ...f.options, stage: "after" }),
      /column_stage_invalid/,
    );
    installCompatibility(f);
    f.sql.exec("UPDATE raw_evidence SET collection_task_id=NULL");
    await assert.rejects(
      captureCompatibility(f.db, { ...f.options, stage: "after" }),
      /history_conflict/,
    );
  });
});

test("only approved nullable-FK schema changes are normalized; unrelated schema drift is retained", async () => {
  await fixture(async (f) => {
    beforeCompatibility(f);
    const query = f.db.query.bind(f.db);
    let phase = "before",
      unrelated = false;
    f.db.query = async (sql, args) => {
      const result = await query(sql, args);
      if (sql === "SHOW FULL COLUMNS FROM `raw_evidence`")
        return [
          result[0].map((c) =>
            c.Field === "collection_task_id"
              ? { ...c, Null: phase === "before" ? "NO" : "YES" }
              : c,
          ),
        ];
      if (sql === "SHOW FULL COLUMNS FROM `business_results`")
        return [
          result[0].map((c) =>
            c.Field === "account_id" ? { ...c, Null: unrelated ? "YES" : "NO" } : c,
          ),
        ];
      return result;
    };
    const before = await captureCompatibility(f.db, {
      ...f.options,
      stage: "before",
    });
    installCompatibility(f);
    phase = "after";
    const after = await captureCompatibility(f.db, {
      ...f.options,
      stage: "after",
    });
    assert.equal(compareCompatibility(before, after).status, "matched");
    unrelated = true;
    const drift = await captureCompatibility(f.db, {
      ...f.options,
      stage: "after",
    });
    assert.throws(() => compareCompatibility(before, drift), /preservation_mismatch/);
  });
});

for (const identity of [
  { db: "other", version: "5.7.44" },
  { db: "product_scout", version: "8.0.0" },
])
  test(`capture refuses wrong database identity ${identity.db}/${identity.version}`, async () => {
    await fixture(async (f) => {
      const query = f.db.query.bind(f.db);
      f.db.query = (sql, args) =>
        sql.startsWith("SELECT DATABASE()") ? [[identity]] : query(sql, args);
      await assert.rejects(f.snapshot(), /cleanup_preservation_database_invalid/);
      assert.equal(
        f.calls.some((sql) => sql.startsWith("START TRANSACTION")),
        false,
      );
    });
  });

// Transaction-level tests execute the real full retained-row and physical-file
// fingerprint code, not a fabricated preservation success response.
test("purge transaction verifies retained rows before COMMIT and never starts a nested snapshot", async () => {
  await fixture(async (f) => {
    const options = { ...f.options, assertFence: f.assertTransactionFence };
    const result = await preservingTransaction(f.db, options, async () => {
      f.removeTasks();
      return { changed: 1 };
    });
    assert.equal(result.verification.execution_tables_empty, 9);
    assert.equal(result.verification.verified_files, 1);
    assert.equal(f.sql.prepare("SELECT count(*) n FROM raw_evidence").get().n, 1);
    assert.equal(f.sql.prepare("SELECT collection_task_id id FROM raw_evidence").get().id, null);
    assert.equal(f.calls.filter((x) => x.startsWith("START TRANSACTION")).length, 1);
    assert.equal(f.calls.filter((x) => x === "COMMIT").length, 1);
    assert.equal(f.calls.filter((x) => x === "ROLLBACK").length, 0);
  });
});

test("purge transaction rolls back deleted tasks if any retained business byte changes", async () => {
  await fixture(async (f) => {
    await assert.rejects(
      preservingTransaction(
        f.db,
        { ...f.options, assertFence: f.assertTransactionFence },
        async () => {
          f.removeTasks();
          f.sql.exec("UPDATE business_audit SET message='tampered'");
        },
      ),
      /preservation_mismatch/,
    );
    assert.equal(f.sql.prepare("SELECT count(*) n FROM collection_tasks").get().n, 1);
    assert.equal(
      f.sql.prepare("SELECT message FROM business_audit").get().message,
      "original audit",
    );
    assert.equal(f.calls.includes("COMMIT"), false);
    assert.equal(f.calls.filter((x) => x === "ROLLBACK").length, 1);
  });
});

test("purge transaction lost COMMIT acknowledgement stays unknown and is never rolled back or retried automatically", async () => {
  await fixture(async (f) => {
    const commit = f.db.commit.bind(f.db);
    f.db.commit = async () => {
      await commit();
      throw Error("synthetic ack lost");
    };
    await assert.rejects(
      preservingTransaction(
        f.db,
        { ...f.options, assertFence: f.assertTransactionFence },
        async () => f.removeTasks(),
      ),
      /commit_outcome_unknown_do_not_retry/,
    );
    assert.equal(f.sql.prepare("SELECT count(*) n FROM collection_tasks").get().n, 0);
    assert.equal(f.calls.filter((x) => x === "COMMIT").length, 1);
    assert.equal(f.calls.includes("ROLLBACK"), false);
  });
});

async function installedPurgeFixture(f, fault = {}) {
  const pristine = JSON.parse(
    await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
  );
  const plan = buildTaskProvenancePlan(pristine);
  const columns = structuredClone(pristine.columns);
  for (const [table, field] of retainedTaskLinks) {
    columns.find((x) => x.table_name === table && x.column_name === field).is_nullable = "YES";
    columns.push({
      ...columns.find((x) => x.table_name === table && x.column_name === field),
      column_name: "historical_" + field,
    });
  }
  for (const [table, name, type, collation] of [
    ["collection_task_evidence_links", "historical_subquery_target_json", "json", null],
    ["collection_task_evidence_links", "historical_subquery_ordinal", "smallint(5) unsigned", null],
    ...Object.entries(sourcingContextColumns).map(([name, type]) => [
      "sourcing_searches",
      name,
      type.startsWith("VARCHAR")
        ? "varchar(128)"
        : type.startsWith("CHAR")
          ? "char(36)"
          : type.startsWith("JSON")
            ? "json"
            : "smallint(5) unsigned",
      /^(?:VAR)?CHAR/.test(type) ? "ascii_general_ci" : null,
    ]),
  ])
    columns.push({
      table_name: table,
      column_name: name,
      column_type: type,
      is_nullable: "YES",
      collation_name: collation,
    });
  const fks = structuredClone(pristine.fks);
  for (const x of fks)
    if (retainedTaskLinks.some(([t, c]) => t === x.table_name && c === x.column_name))
      x.delete_rule = "SET NULL";
  if (fault.fk)
    fks.find(
      (x) => x.table_name === "raw_evidence" && x.column_name === "collection_task_id",
    ).delete_rule = "CASCADE";
  if (fault.column)
    columns.find(
      (x) => x.table_name === "raw_evidence" && x.column_name === "historical_collection_task_id",
    ).collation_name = "utf8mb4_general_ci";
  const triggers = plan.forward_statements
    .filter((x) => x.startsWith("CREATE TRIGGER "))
    .map((x) => {
      const m =
        /^CREATE TRIGGER `([^`]+)` BEFORE (INSERT|UPDATE) ON `([^`]+)` FOR EACH ROW ([\s\S]+)$/.exec(
          x,
        );
      return { name: m[1], event: m[2], table_name: m[3], timing: "BEFORE", body: m[4] };
    });
  if (fault.triggerBody) triggers[0].body += " SET NEW.id=OLD.id;";
  if (fault.trigger)
    triggers.push({
      table_name: "collection_tasks",
      name: "unexpected",
      event: "DELETE",
      timing: "AFTER",
      body: "DELETE FROM raw_evidence",
    });
  // Real local FK graph exercises child-first DELETE and the RESTRICT replay
  // self-link. MySQL metadata/complex lineage SQL below is a named adapter,
  // not a claim that SQLite validates MySQL5.7 DDL or native metadata visibility.
  f.sql
    .exec(`ALTER TABLE collection_tasks ADD COLUMN replay_of_task_id TEXT REFERENCES collection_tasks(id) ON DELETE RESTRICT;
    INSERT INTO collection_tasks(id,account_id,replay_of_task_id) VALUES('replay','${ids.account}','${ids.task}');
    ALTER TABLE collection_task_attempts ADD COLUMN task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE;
    INSERT INTO collection_task_attempts VALUES('attempt','${ids.task}');
    ALTER TABLE collection_dead_letters ADD COLUMN task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE;
    ALTER TABLE collection_dead_letters ADD COLUMN attempt_id TEXT REFERENCES collection_task_attempts(id) ON DELETE RESTRICT;
    INSERT INTO collection_dead_letters VALUES('dead','${ids.task}','attempt');
    ALTER TABLE browser_collection_jobs ADD COLUMN collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE;
    ALTER TABLE browser_collection_jobs ADD COLUMN collection_subquery_id TEXT REFERENCES collection_subqueries(id) ON DELETE CASCADE;
    INSERT INTO browser_collection_jobs VALUES('job','${ids.task}','${ids.subquery}');`);
  for (const table of [
    "collection_task_outbox",
    "collection_task_events",
    "collection_task_operations",
    "crawler_scheduler_leases",
  ]) {
    f.sql.exec(
      `ALTER TABLE ${table} ADD COLUMN task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE;INSERT INTO ${table} VALUES('${table}','${ids.task}');`,
    );
  }
  f.sql.exec(
    "ALTER TABLE collection_task_operations ADD COLUMN result_task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE;",
  );
  // SQLite ALTER ADD COLUMN cannot retrofit this fixture-only task FK.
  // Model its existing MySQL ON DELETE SET NULL action inside the same transaction.
  f.sql.exec(`CREATE TRIGGER fixture_tasks_detach AFTER DELETE ON collection_tasks
    BEGIN UPDATE tasks SET collection_task_id=NULL WHERE collection_task_id=OLD.id; END;`);
  // Match the completed migration backfill, not only its mocked catalog.
  for (const [table, field] of retainedTaskLinks)
    f.sql.exec(`UPDATE ${table} SET historical_${field}=${field} WHERE ${field} IS NOT NULL`);
  const query = f.db.query.bind(f.db);
  const assertions = new Set([
    ...plan.backfill_assertions,
    ...plan.post_backfill_lineage_assertions,
    plan.browser_evidence_preservation.after_purge_assertion,
  ]);
  let deletes = 0,
    writerChecks = 0;
  f.db.query = async (sql, args = []) => {
    if (fault.cutover && sql.startsWith("SELECT primary_account_id FROM account_ownership_cutover"))
      return [[]];
    if (sql.includes("IS_USED_LOCK("))
      return [[{ locked: fault.lock ? 0 : 1, other_sessions: fault.session ? 1 : 0 }]];
    if (sql === "SELECT @@session.foreign_key_checks fk_checks")
      return [[{ fk_checks: fault.fkChecks ? 0 : 1 }]];
    if (sql.includes("TABLE_NAME table_name,ENGINE engine"))
      return [
        taskExecutionTables.map((table_name) => ({
          table_name,
          engine: fault.engine ? "MyISAM" : "InnoDB",
        })),
      ];
    if (sql.includes("FROM information_schema.KEY_COLUMN_USAGE k")) return [fks];
    if (sql.startsWith("SELECT TABLE_NAME table_name,COLUMN_NAME")) return [columns];
    if (sql.includes("FROM information_schema.TRIGGERS")) return [triggers];
    if (sql.includes("FROM information_schema.STATISTICS")) {
      const index = plan.index_requirements.find((x) => x.table === args[0] && x.name === args[1]);
      return [
        index.columns.map((column_name, i) => ({
          column_name,
          ordinal: i + 1,
          non_unique: 1,
          sub_part: fault.index ? 4 : null,
          index_type: "BTREE",
        })),
      ];
    }
    if (sql.includes(") active_leases"))
      return [
        [
          {
            schedules: 0,
            rules: 0,
            active_tasks: fault.active ? 1 : 0,
            active_browser: 0,
            active_leases: 0,
          },
        ],
      ];
    if (assertions.has(sql)) return [[{ mismatches: fault.lineage ? 1 : 0 }]];
    if (/^(DELETE FROM `|UPDATE collection_tasks SET replay_of_task_id)/.test(sql)) {
      f.calls.push(sql);
      const result = f.sql.prepare(sql).run();
      if (sql.startsWith("DELETE")) deletes++;
      if (fault.business && deletes === 1)
        f.sql.exec("UPDATE business_results SET payload_json='tampered'");
      return [{ affectedRows: Number(result.changes) + (fault.count && deletes === 1 ? 1 : 0) }];
    }
    const result = await query(sql, args);
    if (sql.startsWith("SELECT COUNT(*) mismatches FROM `") && result[0][0]?.mismatches)
      throw Error("fixture postcheck failed: " + sql);
    return result;
  };
  const options = {
    pristineSchema: pristine,
    expectedSchemaSha256: plan.schema_sha256,
    evidenceRoot: f.root,
    assertWritersStopped: async () => {
      writerChecks++;
      if (fault.lostFence && deletes) throw Error("coordinator lost writer fence");
    },
  };
  return { options, deletes: () => deletes, checks: () => writerChecks };
}

test("purge executor defaults to verification only and performs no DELETE", async () =>
  fixture(async (f) => {
    const x = await installedPurgeFixture(f);
    const result = await runCollectionTaskHistoryPurge(f.db, x.options);
    assert.equal(result.status, "verified_only");
    assert.equal(x.deletes(), 0);
    assert.equal(f.sql.prepare("SELECT count(*) n FROM collection_tasks").get().n, 2);
    assert.equal(f.calls.includes("COMMIT"), false);
  }));

test("purge executor clears all9 execution tables with real FK checks, retains business rows/files and commits once", async () =>
  fixture(async (f) => {
    const x = await installedPurgeFixture(f);
    const result = await runCollectionTaskHistoryPurge(f.db, { ...x.options, mode: "purge" });
    assert.equal(result.verification.execution_tables_empty, 9);
    assert.equal(result.verification.verified_files, 1);
    assert.equal(x.deletes(), 9);
    for (const table of taskExecutionTables)
      assert.equal(f.sql.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
    assert.equal(
      f.sql.prepare("SELECT payload_json FROM business_results").get().payload_json,
      "original result",
    );
    assert.equal(
      f.sql.prepare("SELECT historical_collection_task_id id FROM raw_evidence").get().id,
      ids.task,
    );
    assert.equal(f.calls.filter((x) => x === "COMMIT").length, 1);
  }));

for (const fault of [
  "cutover",
  "lock",
  "session",
  "fkChecks",
  "engine",
  "fk",
  "column",
  "trigger",
  "triggerBody",
  "index",
  "active",
  "lineage",
  "count",
  "business",
  "lostFence",
])
  test(`purge executor refuses or rolls back ${fault} without losing a task`, async () =>
    fixture(async (f) => {
      const x = await installedPurgeFixture(f, { [fault]: true });
      await assert.rejects(runCollectionTaskHistoryPurge(f.db, { ...x.options, mode: "purge" }));
      assert.equal(f.sql.prepare("SELECT count(*) n FROM collection_tasks").get().n, 2);
      assert.equal(f.calls.includes("COMMIT"), false);
      if (["count", "business", "lostFence"].includes(fault))
        assert.equal(f.calls.filter((x) => x === "ROLLBACK").length, 1);
      else assert.equal(x.deletes(), 0);
    }));

for (const invalid of ["mode", "digest", "coordinator"])
  test(`purge executor rejects invalid ${invalid} before touching a connection`, async () =>
    fixture(async (f) => {
      const x = await installedPurgeFixture(f);
      const options = { ...x.options, mode: "purge" };
      if (invalid === "mode") options.mode = "force";
      if (invalid === "digest") options.expectedSchemaSha256 = "0".repeat(64);
      if (invalid === "coordinator") delete options.assertWritersStopped;
      const before = f.calls.length;
      await assert.rejects(runCollectionTaskHistoryPurge(f.db, options));
      assert.equal(f.calls.length, before);
      assert.equal(x.deletes(), 0);
    }));

test("rebase fingerprints accept only the fixed adopted column and compare original rows/files after completion", async () =>
  fixture(async (f) => {
    beforeCompatibility(f);
    f.sql.exec(
      `ALTER TABLE automatic_source_schedules ADD COLUMN historical_last_task_id TEXT;INSERT INTO automatic_source_schedules(id,last_task_id,historical_last_task_id) VALUES('rebase-schedule','${ids.task}','${ids.task}');`,
    );
    await assert.rejects(
      captureCompatibility(f.db, { ...f.options, stage: "before" }),
      /column_stage_invalid/,
    );
    const before = await captureRebase(f.db, f.options);
    assert.equal(before.compatibility_phase, "before");
    for (const [table, names] of Object.entries(addedColumns))
      for (const name of names)
        if (!(table === "automatic_source_schedules" && name === "historical_last_task_id"))
          f.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
    for (const [table, field] of retainedTaskLinks)
      f.sql.exec(`UPDATE ${table} SET historical_${field}=${field}`);
    const after = await captureCompatibility(f.db, { ...f.options, stage: "after" });
    assert.equal(compareCompatibility(before, after).status, "matched");
    assert.ok(f.calls.some((sql) => sql.includes("CAST(`last_task_id` AS BINARY)")));
  }));
for (const failure of ["missing_adopted_column", "extra_partial_column", "history_case_mismatch"])
  test(`rebase actual-row fingerprint rejects ${failure}`, async () =>
    fixture(async (f) => {
      beforeCompatibility(f);
      if (failure !== "missing_adopted_column")
        f.sql.exec(
          "ALTER TABLE automatic_source_schedules ADD COLUMN historical_last_task_id TEXT",
        );
      if (failure === "extra_partial_column")
        f.sql.exec("ALTER TABLE raw_evidence ADD COLUMN historical_collection_task_id TEXT");
      if (failure === "history_case_mismatch")
        f.sql.exec(
          "INSERT INTO automatic_source_schedules(id,last_task_id,historical_last_task_id) VALUES('rebase-case','CaseSensitiveId','casesensitiveid')",
        );
      await assert.rejects(
        captureRebase(f.db, { ...f.options, stage: "after", adoptedColumns: ["anything"] }),
        failure === "history_case_mismatch" ? /history_conflict/ : /column_stage_invalid/,
      );
    }));

test("post-purge readback accepts deleted parents only with all active links detached and full retained hashes unchanged", async () =>
  fixture(async (f) => {
    const x = await installedPurgeFixture(f);
    const before = await runCollectionTaskHistoryPurge(f.db, x.options);
    await runCollectionTaskHistoryPurge(f.db, { ...x.options, mode: "purge" });
    const after = await runCollectionTaskHistoryPurge(f.db, {
      ...x.options,
      mode: "verify_after_purge",
    });
    assert.equal(verifyResult(before.snapshot, after.snapshot).execution_tables_empty, 9);
    assert.equal(x.deletes(), 9);
    assert.equal(f.calls.filter((s) => s === "COMMIT").length, 1);
  }));

for (const [name, sql] of [
  ["remaining execution", "INSERT INTO collection_tasks(id) VALUES('unexpected')"],
  [
    "remaining active link",
    "INSERT INTO collection_tasks(id) VALUES('unexpected'); UPDATE tasks SET collection_task_id='unexpected'",
  ],
  ["lost required history", "UPDATE raw_evidence SET historical_collection_task_id=NULL"],
])
  test("post-purge verification rejects " + name + " without mutation", async () =>
    fixture(async (f) => {
      const x = await installedPurgeFixture(f);
      await runCollectionTaskHistoryPurge(f.db, { ...x.options, mode: "purge" });
      f.sql.exec(sql);
      const deletes = x.deletes();
      await assert.rejects(
        runCollectionTaskHistoryPurge(f.db, { ...x.options, mode: "verify_after_purge" }),
      );
      assert.equal(x.deletes(), deletes);
    }),
  );

for (const fault of [null, "historical ID", "retained bytes", "file bytes", "execution returned"])
  test(
    "post-purge original-field reconstruction " +
      (fault ?? "matches without inventing execution rows"),
    async () =>
      fixture(async (f) => {
        beforeCompatibility(f);
        const before = await captureCompatibility(f.db, { ...f.options, stage: "before" });
        installCompatibility(f);
        f.removeTasks();
        for (const [table, field] of retainedTaskLinks)
          f.sql.exec(`UPDATE ${table} SET ${field}=NULL`);
        if (fault === "historical ID")
          f.sql.exec("UPDATE raw_evidence SET historical_collection_task_id='wrong'");
        if (fault === "retained bytes") f.sql.exec("UPDATE business_audit SET message='changed'");
        if (fault === "execution returned")
          f.sql.exec("INSERT INTO collection_tasks(id) VALUES('unexpected')");
        const after = await capturePurgedOriginal(f.db, f.options);
        if (fault === "file bytes") after.files.sha256 = "0".repeat(64);
        if (fault)
          assert.throws(() => comparePurgedOriginal(before, after), /cleanup_purged_original_/);
        else {
          const proof = comparePurgedOriginal(before, after);
          assert.equal(proof.execution_tables_empty, 9);
          assert.equal(proof.can_purge, false);
          assert.equal(after.tables.collection_tasks.rows, 0);
          assert.equal(before.tables.collection_tasks.rows, 1);
          assert.equal(proof.verified_files, 1);
        }
      }),
  );
