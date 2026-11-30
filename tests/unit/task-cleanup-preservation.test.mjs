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
} from "../../scripts/lib/collection-task-provenance-plan.mjs";
import { writeAccountEvidenceFile } from "@scoutops/storage";
import {
  originalBusinessTables,
  captureOriginalBusinessRows,
  compareOriginalBusinessRows,
} from "../../scripts/lib/account-original-business-rows.mjs";

const entry = resolve("scripts/lib/task-cleanup-preservation.mjs");
const code = (
  await readFile(
    process.env.SCOUTOPS_CLEANUP_PRESERVATION_SOURCE || entry,
    "utf8",
  )
).replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, rel) =>
    "from " + JSON.stringify(new URL(rel, pathToFileURL(entry)).href),
);
const {
  captureTaskCleanupPreservation: capture,
  compareTaskCleanupPreservation: compare,
  verifyTaskCleanupResult: verifyResult,
  captureTaskCompatibilityPreservation: captureCompatibility,
  compareTaskCompatibilityPreservation: compareCompatibility,
  taskCompatibilityAddedColumns: addedColumns,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      code + "\n//# sourceURL=scoutops-cleanup-preservation-fixture.mjs\n",
    ).toString("base64")
);

function beforeCompatibility(f) {
  for (const [table, names] of Object.entries(addedColumns)) {
    const fields = f.sql
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((x) => x.name);
    for (const name of names)
      if (fields.includes(name))
        f.sql.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
  }
}
function installCompatibility(f) {
  for (const [table, names] of Object.entries(addedColumns))
    for (const name of names)
      f.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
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
    f.sql
      .exec(`ALTER TABLE account_retirement_records RENAME TO old_retirement_records;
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
        if (!fields.includes(name))
          f.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`);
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
                  fields.includes("account_id") &&
                  fields.includes("historical_context")
                    ? 0
                    : 1,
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
        const translated = sql
          .replaceAll("<=>", "IS")
          .replace(/ AS BINARY\)/g, " AS BLOB)");
        return [f.sql.prepare(translated).all(...args)];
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
    for (const name of taskExecutionTables)
      assert.equal(before.tables[name], undefined);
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
      f.calls.every((s) =>
        /^(SELECT|SHOW|SET TRANSACTION|START TRANSACTION|ROLLBACK)/.test(s),
      ),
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
  [
    "history chain",
    `UPDATE raw_evidence SET history_chain=X'${"02".repeat(32)}'`,
  ],
  [
    "payload",
    `UPDATE normalized_records SET payload_json='{"title":"changed"}'`,
  ],
  [
    "ownership ledger",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='raw_evidence'`,
  ],
  ["audit update", "UPDATE business_audit SET message='changed'"],
  ["audit removal", "DELETE FROM business_audit"],
  ["business task removal", "DELETE FROM tasks"],
  [
    "result addition",
    "INSERT INTO business_results VALUES('result-2','a','p','new')",
  ],
  ["schema addition", "ALTER TABLE business_results ADD COLUMN extra TEXT"],
  ["table addition", "CREATE TABLE another_result(id TEXT PRIMARY KEY)"],
])
  test(`full preservation rejects ${name}`, async () => {
    await fixture(async (f) => {
      const before = await f.snapshot();
      f.sql.exec(sql);
      const after = await f.snapshot();
      assert.throws(
        () => compare(before, after),
        /cleanup_preservation_mismatch/,
      );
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
      f.calls.some(
        (s) =>
          s.includes("FROM `account_owned_records` t WHERE") &&
          s.includes(" OR "),
      ),
    );
    f.sql.exec(
      `UPDATE account_owned_records SET reason='changed' WHERE source_id='${id(1259)}'`,
    );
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
  [
    "missing execution table",
    "DROP TABLE collection_task_outbox",
    /table_set_invalid/,
  ],
  [
    "missing primary key",
    "CREATE TABLE no_primary_key(value TEXT)",
    /primary_key_invalid/,
  ],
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
    await writeFile(
      join(f.root, relativePath),
      Buffer.alloc(content.length, 65),
    );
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
    await assert.rejects(
      capture(f.db, { evidenceRoot: f.root }),
      /fence_and_root_required/,
    );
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
    assert.throws(
      () => verifyResult(before, after),
      /cleanup_execution_rows_remain/,
    );
    for (const table of taskExecutionTables) {
      const changed = structuredClone(after);
      changed.execution_rows[table] = 1;
      assert.throws(
        () => verifyResult(before, changed),
        /cleanup_execution_rows_remain/,
      );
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
      assert.throws(
        () => compare(before, altered),
        /cleanup_preservation_snapshot_invalid/,
      );
    }
    const altered = structuredClone(before);
    altered.identity_sha256 = "a".repeat(64);
    assert.throws(
      () => compare(before, altered),
      /cleanup_preservation_mismatch/,
    );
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
  [
    "query provider",
    `UPDATE collection_subqueries SET provider_id='${id(99)}'`,
  ],
  [
    "original history chain",
    `UPDATE raw_evidence SET history_chain=X'${"02".repeat(32)}'`,
  ],
  [
    "original payload",
    `UPDATE normalized_records SET payload_json='{"title":"changed"}'`,
  ],
  ["audit", `UPDATE business_audit SET message='changed'`],
  [
    "unexpected new field",
    `ALTER TABLE business_results ADD COLUMN unexpected TEXT`,
  ],
  ["execution history removal", `DELETE FROM collection_task_events`],
])
  test(`compatibility fingerprint refuses ${name}`, async () => {
    await fixture(async (f) => {
      beforeCompatibility(f);
      f.sql.exec(
        "INSERT INTO collection_task_events(id) VALUES('original-event')",
      );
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
      assert.throws(
        () => compareCompatibility(before, after),
        /preservation_mismatch/,
      );
    });
  });

test("compatibility field-presence, phase and original-pointer checks fail closed", async () => {
  await fixture(async (f) => {
    await assert.rejects(
      captureCompatibility(f.db, f.options),
      /stage_required/,
    );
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
            c.Field === "account_id"
              ? { ...c, Null: unrelated ? "YES" : "NO" }
              : c,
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
    assert.throws(
      () => compareCompatibility(before, drift),
      /preservation_mismatch/,
    );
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
      await assert.rejects(
        f.snapshot(),
        /cleanup_preservation_database_invalid/,
      );
      assert.equal(
        f.calls.some((sql) => sql.startsWith("START TRANSACTION")),
        false,
      );
    });
  });
