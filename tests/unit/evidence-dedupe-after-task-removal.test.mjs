import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { build } from "esbuild";
import {
  evidenceQueryFixture,
  ids,
  id,
  digest,
} from "../helpers/evidence-lineage-query-fixture.mjs";

// Exercise the actual internal SQL/link seam, not a lease, filesystem or MySQL lock simulation.
const built = await build({
  entryPoints: [resolve("apps/worker/src/evidence-persistence.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  plugins: [
    {
      name: "dedupe-source",
      setup(b) {
        b.onLoad({ filter: /evidence-persistence\.ts$/ }, async ({ path }) => ({
          contents: await readFile(
            process.env.SCOUTOPS_DEDUPE_SOURCE || path,
            "utf8",
          ),
          loader: "ts",
          resolveDir: dirname(path),
        }));
      },
    },
  ],
});
const code = built.outputFiles[0].text.replace(
  /from "(@scoutops\/[^\"]+)"/g,
  (_, name) => "from " + JSON.stringify(import.meta.resolve(name)),
);
const { MySqlEvidencePersistence } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);

function fixture() {
  const f = evidenceQueryFixture();
  f.sql.exec(`ALTER TABLE raw_evidence ADD COLUMN dedupe_key TEXT;
    ALTER TABLE normalized_records ADD COLUMN payload_json TEXT;
    UPDATE raw_evidence SET dedupe_key='same-capture',history_chain=zeroblob(32);
    UPDATE normalized_records SET history_chain=zeroblob(32),payload_json='{"title":"original"}';
    CREATE TABLE collection_task_evidence_links(id TEXT PRIMARY KEY,
      collection_task_id TEXT REFERENCES collection_tasks(id),
      collection_subquery_id TEXT REFERENCES collection_subqueries(id),provider_id TEXT,
      raw_evidence_id TEXT,normalized_record_id TEXT,link_type TEXT,request_id TEXT,trace_id TEXT,
      created_by TEXT,created_at TEXT,UNIQUE(collection_task_id,raw_evidence_id));
    CREATE TABLE evidence_data_outbox(id TEXT PRIMARY KEY,event_type TEXT,resource_type TEXT,
      resource_id TEXT,payload_json TEXT,status TEXT,attempt_count INTEGER,available_at TEXT,
      request_id TEXT,trace_id TEXT,created_at TEXT,updated_at TEXT);`);
  const calls = [];
  const db = {
    async query(statement, args = []) {
      calls.push(statement);
      if (statement.startsWith("SHOW COLUMNS")) return [[]];
      // MySQL hex binary literal and tuple-array expansion; predicates are otherwise unchanged.
      let sql = statement
        .replace(/0x([0-9a-f]{64})/gi, "X'$1'")
        .replace(/\s+(FOR UPDATE|LOCK IN SHARE MODE)\s*$/i, "");
      let values = args;
      if (/\(source_table,source_id\) IN \(\?\)/.test(sql)) {
        sql = sql.replace(
          "IN (?)",
          "IN (" + args[0].map(() => "(?,?)").join(",") + ")",
        );
        values = args[0].flat();
      } else if (/INSERT INTO account_owned_records/.test(sql)) {
        sql = sql.replace(
          "VALUES ?",
          "VALUES " + args[0].map(() => "(?,?,?,?)").join(","),
        );
        values = args[0].flat();
      }
      values = values.map((v) => (v instanceof Date ? v.toISOString() : v));
      const q = f.sql.prepare(sql);
      if (/^SELECT/.test(sql)) return [q.all(...values)];
      return [{ affectedRows: q.run(...values).changes }];
    },
  };
  const value = {
    taskId: id(104),
    subqueryId: id(105),
    providerId: ids.provider,
    dedupeKey: "same-capture",
    recordKey: "same-product",
    contentHash: digest,
    canonicalUrl: "https://example.invalid/owned",
    parserVersion: "fixture1",
    adapterVersion: "fixture1",
    recordSchemaVersion: "1",
    normalizedPayload: { title: "original" },
    requestId: "new-request",
    traceId: "new-trace",
    actorId: id(106),
  };
  const service = new MySqlEvidencePersistence(
    {},
    "unused-no-files-written",
    1024,
  );
  f.removeTasks();
  f.insert("collection_tasks", { id: value.taskId, account_id: ids.account });
  f.insert("collection_subqueries", {
    id: value.subqueryId,
    task_id: value.taskId,
    provider_id: ids.provider,
  });
  return {
    ...f,
    db,
    calls,
    value,
    service,
    find: () => service.findExisting(db, value, true, ids.account),
    version: () => service.findExistingRecord(db, value, true, ids.account),
    link: (existing) =>
      service.linkExisting(
        db,
        value,
        existing,
        new Date("2026-11-30T12:00:00Z"),
        { owner: { account_id: ids.account, reason: "exclusive_owner" } },
        true,
      ),
  };
}

test("native dedupe/version SQL survives deleted capture task and creates the new task/query link", async () => {
  const f = fixture();
  try {
    assert.equal(
      f.sql.prepare("SELECT collection_task_id FROM raw_evidence").get()
        .collection_task_id,
      null,
    );
    const before = JSON.stringify(
      f.sql.prepare("SELECT * FROM raw_evidence").all(),
    );
    const asset = JSON.stringify(
      f.sql.prepare("SELECT * FROM file_assets").all(),
    );
    const existing = await f.find();
    assert.equal(existing.evidence_id, ids.evidence);
    assert.equal((await f.version()).record_id, ids.normalized);
    assert.deepEqual(await f.link(existing), {
      evidence_id: ids.evidence,
      normalized_record_id: ids.normalized,
      deduplicated: true,
      content_changed: false,
    });
    const link = f.sql
      .prepare("SELECT * FROM collection_task_evidence_links")
      .get();
    assert.equal(link.collection_task_id, f.value.taskId);
    assert.equal(link.collection_subquery_id, f.value.subqueryId);
    assert.equal(link.raw_evidence_id, ids.evidence);
    assert.equal(link.normalized_record_id, ids.normalized);
    assert.equal(link.request_id, "new-request");
    assert.equal(
      f.sql
        .prepare(
          "SELECT account_id FROM account_owned_records WHERE source_id=?",
        )
        .get(link.id).account_id,
      ids.account,
    );
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) n FROM evidence_data_events").get().n,
      1,
    );
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) n FROM evidence_data_outbox").get().n,
      1,
    );
    assert.equal(
      JSON.stringify(f.sql.prepare("SELECT * FROM raw_evidence").all()),
      before,
    );
    assert.equal(
      JSON.stringify(f.sql.prepare("SELECT * FROM file_assets").all()),
      asset,
    );
    assert.equal(
      f.calls.some((s) => s.includes("JOIN collection_tasks")),
      false,
    );
  } finally {
    f.close();
  }
});

for (const [name, sql] of [
  [
    "historical chain",
    `UPDATE raw_evidence SET history_chain=X'${"01".repeat(32)}'; UPDATE normalized_records SET history_chain=X'${"01".repeat(32)}'`,
  ],
  [
    "normalized foreign chain",
    `UPDATE normalized_records SET history_chain=X'${"01".repeat(32)}'`,
  ],
  ["raw foreign account", `UPDATE raw_evidence SET account_id='${ids.other}'`],
  [
    "normalized foreign account",
    `UPDATE normalized_records SET account_id='${ids.other}'`,
  ],
  ["raw foreign provider", `UPDATE raw_evidence SET provider_id='${id(99)}'`],
  [
    "normalized foreign provider",
    `UPDATE normalized_records SET provider_id='${id(99)}'`,
  ],
])
  test(`native current-chain lookup refuses ${name} after task removal`, async () => {
    const f = fixture();
    try {
      f.sql.exec(sql);
      assert.equal(await f.find(), null);
      assert.equal(await f.version(), null);
    } finally {
      f.close();
    }
  });

for (const [name, sql] of [
  [
    "raw ownership",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='raw_evidence'`,
  ],
  [
    "record ownership",
    `DELETE FROM account_owned_records WHERE source_table='normalized_records'`,
  ],
  [
    "asset ledger",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='file_assets'`,
  ],
  ["asset native account", `UPDATE file_assets SET account_id='${ids.other}'`],
])
  test(`dedupe refuses ${name} without creating a link or audit`, async () => {
    const f = fixture();
    try {
      const existing = await f.find();
      f.sql.exec(sql);
      await assert.rejects(f.link(existing), {
        code: "evidence_reference_owner_mismatch",
      });
      for (const table of [
        "collection_task_evidence_links",
        "evidence_data_events",
        "evidence_data_outbox",
      ])
        assert.equal(
          f.sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,
          0,
        );
    } finally {
      f.close();
    }
  });

test("different wrapper bytes retain original evidence and audit both hashes; changed facts refuse reuse", async () => {
  const f = fixture();
  try {
    const existing = await f.find();
    f.value.contentHash = "a".repeat(64);
    f.value.normalizedPayload = { title: "changed" };
    await assert.rejects(f.link(existing), {
      code: "evidence_dedupe_conflict",
    });
    f.value.normalizedPayload = { title: "original" };
    assert.equal((await f.link(existing)).content_changed, true);
    const payload = JSON.parse(
      f.sql.prepare("SELECT payload_json FROM evidence_data_events").get()
        .payload_json,
    );
    assert.equal(payload.existing_content_sha256, digest);
    assert.equal(payload.observed_content_sha256, f.value.contentHash);
    assert.equal(
      f.sql.prepare("SELECT content_sha256 FROM raw_evidence").get()
        .content_sha256,
      digest,
    );
    assert.equal(
      f.sql.prepare("SELECT content_sha256 FROM file_assets").get()
        .content_sha256,
      digest,
    );
  } finally {
    f.close();
  }
});
