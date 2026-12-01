import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import {
  evidenceQueryFixture,
  ids,
  id,
  content,
  relativePath,
  digest,
} from "../helpers/evidence-lineage-query-fixture.mjs";
import { DataQualityService } from "../../apps/api/dist/data-quality-service.js";
const entry = resolve("apps/api/src/mysql-data-quality-repository.ts");
const built = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
  plugins: [
    {
      name: "owned-lineage-source",
      setup(b) {
        b.onLoad({ filter: /mysql-data-quality-repository\.ts$/ }, async ({ path }) => ({
          contents: await readFile(process.env.SCOUTOPS_OWNED_EVIDENCE_REPOSITORY || path, "utf8"),
          loader: "ts",
          resolveDir: dirname(path),
        }));
      },
    },
  ],
});
const code = built.outputFiles[0].text.replace(
  /from "(@scoutops\/[^\"]+)"/g,
  (_, s) => "from " + JSON.stringify(import.meta.resolve(s)),
);
const { MySqlDataQualityRepository } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
test("preserved evidence remains readable after task and subquery removal through actual repository queries", async () => {
  const f = evidenceQueryFixture(),
    repo = new MySqlDataQualityRepository(f.db, true);
  try {
    const before = await repo.evidenceDetail(ids.evidence);
    assert.equal(before.evidence.collection_task_id, ids.task);
    const original = JSON.stringify(f.sql.prepare("SELECT * FROM raw_evidence").all());
    f.removeTasks();
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM collection_subqueries").get().n, 0);
    const after = await repo.evidenceDetail(ids.evidence);
    assert.ok(after, "retained evidence must not disappear with its task");
    assert.deepEqual(after, before);
    const row = f.sql.prepare("SELECT * FROM raw_evidence").get();
    assert.equal(row.collection_task_id, null);
    assert.equal(row.collection_subquery_id, null);
    assert.equal(row.historical_collection_task_id, ids.task);
    const view = await repo.dashboard({ page: 1, pageSize: 10 });
    assert.equal(view.totalEvidence, 1);
    assert.equal(view.evidence[0].collection_task_id, ids.task);
    assert.equal((await repo.fileInfo(ids.evidence)).asset_id, ids.asset);
    assert.equal(await repo.accountEvidenceOwner(ids.evidence, ids.asset), ids.account);
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM evidence_data_events").get().n, 0);
    assert.ok(original.includes(ids.task));
    console.log(
      "observed_retained_evidence=1 original_task_id=" + after.evidence.collection_task_id,
    );
  } finally {
    f.close();
  }
});
for (const [name, mutation] of [
  [
    "foreign task owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_tasks'`,
  ],
  ["missing task owner", "DELETE FROM account_owned_records WHERE source_table='collection_tasks'"],
  [
    "foreign subquery owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_subqueries'`,
  ],
  ["missing evidence owner", "DELETE FROM account_owned_records WHERE source_table='raw_evidence'"],
  [
    "invalid ownership reason",
    "UPDATE account_owned_records SET reason='unknown' WHERE source_table='raw_evidence'",
  ],
  [
    "nonprimary shared evidence",
    `UPDATE account_ownership_cutover SET primary_account_id='${ids.other}';UPDATE account_owned_records SET reason='shared' WHERE source_table='raw_evidence'`,
  ],
  ["missing historical task", "UPDATE raw_evidence SET historical_collection_task_id=NULL"],
  ["missing historical subquery", "UPDATE raw_evidence SET historical_collection_subquery_id=NULL"],
])
  test("removed-task reads refuse " + name, async () => {
    const f = evidenceQueryFixture(),
      repo = new MySqlDataQualityRepository(f.db, true);
    try {
      f.removeTasks();
      f.sql.exec(mutation);
      assert.equal(await repo.evidenceDetail(ids.evidence), null);
      assert.equal(await repo.fileInfo(ids.evidence), null);
      assert.equal(await repo.accountEvidenceOwner(ids.evidence, ids.asset), null);
    } finally {
      f.close();
    }
  });
for (const [name, mutation] of [
  ["live task account mismatch", `UPDATE collection_tasks SET account_id='${ids.other}'`],
  ["live subquery provider mismatch", `UPDATE collection_subqueries SET provider_id='${id(66)}'`],
  [
    "live versus historical task mismatch",
    `UPDATE raw_evidence SET historical_collection_task_id='${id(44)}'`,
  ],
  [
    "live versus historical subquery mismatch",
    `UPDATE raw_evidence SET historical_collection_subquery_id='${id(55)}'`,
  ],
])
  test("live inconsistent parent cannot fall through to historical access: " + name, async () => {
    const f = evidenceQueryFixture(),
      repo = new MySqlDataQualityRepository(f.db, true);
    try {
      f.sql.exec(mutation);
      assert.equal(await repo.evidenceDetail(ids.evidence), null);
    } finally {
      f.close();
    }
  });
test("normalized and field provenance stay on the exact provider, account and independent history chain", async () => {
  for (const mutation of [
    "UPDATE normalized_records SET history_chain=zeroblob(32)",
    `UPDATE normalized_records SET account_id='${ids.other}'`,
    `UPDATE normalized_records SET provider_id='${id(66)}'`,
  ]) {
    const f = evidenceQueryFixture(),
      repo = new MySqlDataQualityRepository(f.db, true);
    try {
      f.removeTasks();
      f.sql.exec(mutation);
      const r = await repo.evidenceDetail(ids.evidence);
      assert.ok(r);
      assert.equal(r.normalized_records.length, 0);
      assert.equal(r.field_provenance.length, 0);
    } finally {
      f.close();
    }
  }
});
test("same-account same-product independent historical chains remain separate after both tasks are removed", async () => {
  const f = evidenceQueryFixture(),
    repo = new MySqlDataQualityRepository(f.db, true);
  try {
    const task = id(104),
      subquery = id(105),
      evidence = id(103),
      normalized = id(108),
      asset = id(107);
    f.insert("collection_tasks", { id: task, account_id: ids.account });
    f.insert("collection_subqueries", { id: subquery, task_id: task, provider_id: ids.provider });
    f.insert("file_assets", {
      ...f.sql.prepare("SELECT * FROM file_assets").get(),
      id: asset,
      relative_path: `accounts/${ids.account}/evidence/${asset}/content.bin`,
    });
    f.insert("raw_evidence", {
      ...f.sql.prepare("SELECT * FROM raw_evidence").get(),
      id: evidence,
      file_asset_id: asset,
      collection_task_id: task,
      collection_subquery_id: subquery,
      historical_collection_task_id: task,
      historical_collection_subquery_id: subquery,
      history_chain: Buffer.alloc(32, 2),
    });
    f.insert("normalized_records", {
      ...f.sql.prepare("SELECT * FROM normalized_records").get(),
      id: normalized,
      raw_evidence_id: evidence,
      history_chain: Buffer.alloc(32, 2),
    });
    for (const [table, key] of [
      ["collection_tasks", task],
      ["collection_subqueries", subquery],
      ["raw_evidence", evidence],
      ["file_assets", asset],
      ["normalized_records", normalized],
    ])
      f.insert("account_owned_records", {
        source_table: table,
        source_id: key,
        account_id: ids.account,
        reason: "exclusive_owner",
      });
    f.removeTasks();
    f.sql.prepare("DELETE FROM collection_tasks WHERE id=?").run(task);
    const first = await repo.evidenceDetail(ids.evidence),
      second = await repo.evidenceDetail(evidence);
    assert.deepEqual(
      first.normalized_records.map((r) => r.id),
      [ids.normalized],
    );
    assert.deepEqual(
      second.normalized_records.map((r) => r.id),
      [normalized],
    );
    const list = await repo.dashboard({ page: 1, pageSize: 10 });
    assert.equal(list.totalEvidence, 2);
    assert.equal(list.evidence.length, 2);
    assert.deepEqual(
      new Set(list.evidence.map((e) => e.collection_task_id)),
      new Set([ids.task, task]),
    );
  } finally {
    f.close();
  }
});
test("paired schema detection refuses partial or invalid metadata without reading retained evidence", async () => {
  for (const fields of [
    [{ Field: "historical_collection_task_id", Type: "char(36)", Null: "YES" }],
    [
      { Field: "historical_collection_task_id", Type: "varchar(36)", Null: "YES" },
      { Field: "historical_collection_subquery_id", Type: "char(36)", Null: "YES" },
    ],
  ]) {
    const f = evidenceQueryFixture(),
      repo = new MySqlDataQualityRepository(f.db, true);
    try {
      f.setHistoryFields(fields);
      await assert.rejects(repo.fileInfo(ids.evidence), /evidence_task_history_schema_incomplete/);
      assert.equal(f.calls.filter((c) => c.sql.includes("FROM raw_evidence e")).length, 0);
    } finally {
      f.close();
    }
  }
});
test("pre-migration schema retains its original active-task path and does not guess history", async () => {
  const f = evidenceQueryFixture({ history: false }),
    repo = new MySqlDataQualityRepository(f.db, true);
  try {
    assert.ok(await repo.evidenceDetail(ids.evidence));
    assert.ok(
      f.calls
        .filter((c) => c.sql.includes("FROM raw_evidence e"))
        .every((c) => !c.sql.includes("historical_collection_task_id")),
    );
    f.removeTasks();
    assert.equal(await repo.evidenceDetail(ids.evidence), null);
    f.setHistoryFields([
      { Field: "historical_collection_task_id", Type: "char(36)", Null: "YES" },
      { Field: "historical_collection_subquery_id", Type: "char(36)", Null: "YES" },
    ]);
    assert.ok(await repo.evidenceDetail(ids.evidence));
  } finally {
    f.close();
  }
});
test("real download service retains byte/hash/account binding and separate audits after parent removal", async () => {
  const f = evidenceQueryFixture(),
    repo = new MySqlDataQualityRepository(f.db, true),
    root = await mkdtemp(join(tmpdir(), "scoutops-evidence-lineage-"));
  try {
    const path = join(root, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    f.removeTasks();
    const now = new Date("2026-11-30T12:00:00.000Z"),
      service = new DataQualityService(
        repo,
        {
          evidenceRoot: root,
          downloadSigningKey: "owned-test-signing-key-32bytes-not-real",
          downloadGrantSeconds: 60,
          accountReadRehearsal: true,
        },
        () => now,
      );
    const context = {
      actorId: ids.account,
      idempotencyKey: "owned-grant",
      requestId: "r",
      traceId: "t",
    };
    const g = await service.issueDownload(ids.evidence, context),
      result = await service.download(ids.evidence, g.grant, context);
    assert.deepEqual(result.content, content);
    assert.equal(result.sha256, digest);
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM evidence_data_events").get().n, 2);
    await writeFile(path, Buffer.alloc(content.length, 120));
    await assert.rejects(service.download(ids.evidence, g.grant, context), {
      code: "evidence_integrity_failed",
    });
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM evidence_data_events").get().n, 2);
    await writeFile(path, content);
    f.sql.exec(`UPDATE file_assets SET account_id='${ids.other}'`);
    await assert.rejects(service.download(ids.evidence, g.grant, context), {
      code: "evidence_not_found",
    });
  } finally {
    f.close();
    assert.equal(resolve(root, ".."), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
    console.log("temporary_root_deleted=" + root);
  }
});
