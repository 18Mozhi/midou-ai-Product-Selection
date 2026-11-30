import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { competitorDetailEvidenceSql, selectionCompetitionGateSql } from "@scoutops/database";
import { selectionHistoryFixture } from "../helpers/selection-history-query-fixture.mjs";
import { competitorQueryFixture } from "../helpers/competitor-query-lineage-fixture.mjs";
import { ids, id } from "../helpers/evidence-lineage-query-fixture.mjs";
const entry = resolve("apps/api/src/mysql-opportunity-repository.ts");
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
      name: "expose-actual-native-proof-for-local-test",
      setup(b) {
        b.onLoad({ filter: /mysql-opportunity-repository\.ts$/ }, async ({ path }) => ({
          contents:
            (await readFile(process.env.SCOUTOPS_OWNED_OPPORTUNITY_REPOSITORY || path, "utf8")) +
            "\nexport {nativeOpportunityProof,bindNativeOwner};",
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
const { nativeOpportunityProof, bindNativeOwner, MySqlOpportunityRepository } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const helper = await build({
  entryPoints: [resolve("apps/api/src/historical-business-reads.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
  plugins: [
    {
      name: "owned-history-proof-source",
      setup(b) {
        b.onLoad({ filter: /historical-business-reads\.ts$/ }, async ({ path }) => ({
          contents: await readFile(process.env.SCOUTOPS_OWNED_HISTORY_READS || path, "utf8"),
          loader: "ts",
          resolveDir: dirname(path),
        }));
      },
    },
  ],
});
const {
  lowerHistoricalBusinessRead: lower,
  historicalBusinessReadDb: wrap,
  readInstalledQueryHistory,
  historicalRawReadProof,
} = await import(
  "data:text/javascript;base64," + Buffer.from(helper.outputFiles[0].text).toString("base64")
);
test("raw proof cannot shadow outer e and accept another evidence row", async () => {
  const f = competitorQueryFixture(),
    bad = id(995);
  try {
    const original = f.sql.prepare("SELECT * FROM raw_evidence WHERE id=?").get(ids.evidence);
    f.insert("raw_evidence", {
      ...original,
      id: bad,
      collection_task_id: null,
      collection_subquery_id: null,
      historical_collection_task_id: id(996),
      historical_collection_subquery_id: id(997),
    });
    f.insert("account_owned_records", {
      source_table: "raw_evidence",
      source_id: bad,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
    const [[row]] = await f.db.query(
      `SELECT ${historicalRawReadProof("e")} ready FROM raw_evidence e WHERE e.id=?`,
      [bad],
    );
    assert.equal(row.ready, 0);
    assert.throws(() => historicalRawReadProof("lineage_raw"), /alias_invalid/);
    assert.throws(() => historicalRawReadProof("et"), /alias_invalid/);
  } finally {
    f.close();
  }
});
const detail = () =>
  bindNativeOwner(
    "SELECT " +
      nativeOpportunityProof(competitorDetailEvidenceSql("s"), "oo.account_id") +
      " ready FROM competitor_snapshots s",
    [],
    ids.account,
  );
const competition = () =>
  bindNativeOwner(
    "SELECT " +
      nativeOpportunityProof(selectionCompetitionGateSql(5, "materialized"), "oo.account_id") +
      " ready FROM opportunities o JOIN account_ownership_cutover receipt ON receipt.slot='current'",
    [],
    ids.account,
  );
test("actual five-independent-competitor gate preserves classification proof after task deletion", async () => {
  const f = selectionHistoryFixture();
  try {
    const [sql, args] = competition();
    assert.equal((await f.db.query(sql, args))[0][0].ready, 1);
    assert.equal((await f.db.query(lower(sql), args))[0][0].ready, 1);
    f.removeAllTasks();
    assert.equal((await f.db.query(sql, args))[0][0].ready, 0);
    assert.equal((await f.db.query(lower(sql), args))[0][0].ready, 1);
  } finally {
    f.close();
  }
});
for (const [label, mutate] of [
  ["wrong main ASIN", (p) => (p.input.primary.asin = "B099999999")],
  ["event task", (p) => (p.task_id = id(999))],
  ["event query", (p) => (p.subquery_id = id(999))],
  ["scope account", (p) => (p.scope.accountId = ids.other)],
  ["fingerprint", (p) => (p.input_fingerprint = "invalid")],
  ["non-substitute", (p) => (p.classifications[0].relation = "unrelated")],
  ["title mismatch", (p) => (p.input.candidates[0].title = "different")],
])
  test("five-competitor historical gate refuses " + label, async () => {
    const f = selectionHistoryFixture();
    try {
      f.removeAllTasks();
      mutate(f.payload);
      f.sql
        .prepare("UPDATE opportunity_events SET payload_json=? WHERE id=?")
        .run(JSON.stringify(f.payload), f.event);
      const [sql, args] = competition();
      assert.equal((await f.db.query(lower(sql), args))[0][0].ready, 0);
    } finally {
      f.close();
    }
  });
test("latest same-main-ASIN classification revokes an older valid receipt", async () => {
  const f = selectionHistoryFixture();
  try {
    f.removeAllTasks();
    const newer = id(900),
      payload = structuredClone(f.payload);
    payload.classifications = [];
    f.insert("opportunity_events", {
      id: newer,
      resource_id: f.op,
      resource_type: "opportunity",
      event_type: "opportunity.competitors_classified",
      payload_json: JSON.stringify(payload),
      occurred_at: "2026-11-30T13:00:00",
    });
    f.insert("account_owned_records", {
      source_table: "opportunity_events",
      source_id: newer,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
    const [sql, args] = competition();
    assert.equal((await f.db.query(lower(sql), args))[0][0].ready, 0);
  } finally {
    f.close();
  }
});
test("four independent competitors cannot satisfy the unchanged minimum of five", async () => {
  const f = selectionHistoryFixture();
  try {
    f.removeAllTasks();
    f.sql.prepare("DELETE FROM competitors WHERE id=?").run(id(604));
    const [sql, args] = competition();
    assert.equal((await f.db.query(lower(sql), args))[0][0].ready, 0);
  } finally {
    f.close();
  }
});
test("real lineage reader retains source and evidence, not deleted execution nodes", async () => {
  const f = competitorQueryFixture(),
    op = id(910),
    link = id(911);
  try {
    f.sql
      .exec(`ALTER TABLE collection_tasks ADD COLUMN status TEXT;ALTER TABLE collection_tasks ADD COLUMN last_error_code TEXT;
   ALTER TABLE collection_tasks ADD COLUMN created_at TEXT;ALTER TABLE collection_tasks ADD COLUMN request_id TEXT;ALTER TABLE collection_tasks ADD COLUMN trace_id TEXT;
   CREATE TABLE opportunities(id TEXT PRIMARY KEY);CREATE TABLE opportunity_evidence_links(id TEXT PRIMARY KEY,opportunity_id TEXT,raw_evidence_id TEXT,provider_id TEXT);
   CREATE TABLE provider_adapter_health(provider_id TEXT,health_status TEXT,last_error_code TEXT,last_checked_at TEXT);
   UPDATE collection_tasks SET status='succeeded',created_at='2026-11-30T12:00:00',request_id='fixture-request',trace_id='fixture-trace';`);
    f.insert("opportunities", { id: op });
    f.insert("opportunity_evidence_links", {
      id: link,
      opportunity_id: op,
      raw_evidence_id: ids.evidence,
      provider_id: ids.provider,
    });
    for (const [table, key] of [
      ["opportunities", op],
      ["opportunity_evidence_links", link],
    ])
      f.insert("account_owned_records", {
        source_table: table,
        source_id: key,
        account_id: ids.account,
        reason: "exclusive_owner",
      });
    const query = f.db.query.bind(f.db);
    f.db.query = (sql, args) =>
      sql.includes("SELECT DISTINCT p.id source_id") ? query(sql, args) : Promise.resolve([[]]);
    const repo = new MySqlOpportunityRepository(f.db, true),
      input = {
        opportunityId: op,
        accountId: ids.account,
        nativeOpportunity: true,
        organizationId: "",
        workspaceId: "",
      };
    const before = await repo.lineage(input);
    assert.deepEqual(
      before.nodes.map((n) => n.kind),
      ["source", "collection_task", "evidence"],
    );
    f.removeAllTasks();
    const after = await repo.lineage(input);
    assert.deepEqual(
      after.nodes,
      before.nodes.filter((n) => n.kind !== "collection_task"),
    );
    assert.deepEqual((await repo.lineage({ ...input, accountId: ids.other })).nodes, []);
  } finally {
    f.close();
  }
});
for (const deduplicated of [false, true])
  test("actual shared detail proof survives removed tasks; reused=" + deduplicated, async () => {
    const f = competitorQueryFixture({ deduplicated });
    try {
      const [original, args] = detail();
      const sql = lower(original);
      assert.equal((await f.db.query(original, args))[0][0].ready, 1);
      assert.equal((await f.db.query(sql, args))[0][0].ready, 1);
      f.removeAllTasks();
      assert.equal((await f.db.query(original, args))[0][0].ready, 0);
      assert.equal((await f.db.query(sql, args))[0][0].ready, 1);
    } finally {
      f.close();
    }
  });
for (const [label, mutation] of [
  ["normalized chain", "UPDATE normalized_records SET history_chain=zeroblob(32)"],
  ["link provider", "UPDATE collection_task_evidence_links SET provider_id='foreign'"],
  [
    "link owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_task_evidence_links'`,
  ],
  [
    "missing context",
    "UPDATE collection_task_evidence_links SET historical_subquery_target_json=NULL",
  ],
  ["live target drift", "UPDATE collection_subqueries SET target_json='{}'"],
])
  test("shared detail refuses " + label, async () => {
    const f = competitorQueryFixture();
    try {
      if (label !== "live target drift") f.removeAllTasks();
      f.sql.exec(mutation);
      const [sql, args] = detail();
      assert.equal((await f.db.query(lower(sql), args))[0][0].ready, 0);
    } finally {
      f.close();
    }
  });
test("repository-local adapter preserves producer writes, binding, connection and disabled mode", async () => {
  const seen = [];
  const db = {
    query(...args) {
      assert.equal(this, db);
      seen.push(args);
      return args;
    },
    execute(...args) {
      assert.equal(this, db);
      seen.push(args);
      return args;
    },
    async getConnection() {
      return db;
    },
    release() {
      assert.equal(this, db);
    },
  };
  assert.equal(wrap(db, false), db);
  const proxy = wrap(db, true),
    [sql, args] = detail();
  proxy.execute(sql, args);
  assert.deepEqual(seen.at(-1), [lower(sql), args]);
  proxy.query({ sql, timeout: 123 }, args);
  assert.deepEqual(seen.at(-1), [{ sql: lower(sql), timeout: 123 }, args]);
  const insert = "INSERT INTO collection_tasks SELECT * FROM collection_tasks";
  proxy.execute(insert, []);
  assert.equal(seen.at(-1)[0], insert);
  const conn = await proxy.getConnection();
  conn.query(sql, args);
  assert.equal(seen.at(-1)[0], lower(sql));
  conn.release();
  assert.equal(
    lower("SELECT 'q_detail.task_id' literal FROM collection_tasks task_api"),
    "SELECT 'q_detail.task_id' literal FROM collection_tasks task_api",
  );
  assert.throws(
    () => lower("SELECT t_detail.status FROM collection_tasks t_detail"),
    /requires_explicit_mapping/,
  );
});
test("all actual account-native catalogue views lower through prepared execute without changing bindings", async () => {
  for (const selectionView of [
    undefined,
    "all",
    "recommended",
    "rule_candidates",
    "evidence_pending",
    "completed",
  ]) {
    const reads = [];
    const repo = new MySqlOpportunityRepository(
      {
        async query(sql) {
          if (sql.startsWith("SHOW COLUMNS")) return [[{ Field: "account_id" }]];
          if (sql.startsWith("SELECT slot")) return [[{ slot: "current" }]];
          assert.fail(sql);
        },
        async execute(sql, args) {
          reads.push(sql);
          assert.doesNotMatch(sql, /\b\w+\.(organization_id|workspace_id)\b/);
          assert.equal(
            (sql.replace(/'(?:[^']|'')*'/g, "''").match(/\?/g) || []).length,
            args.length,
          );
          assert.ok(args.includes(ids.account));
          return [sql.startsWith("SELECT COUNT(*) total") ? [{ total: 0 }] : []];
        },
      },
      true,
    );
    assert.deepEqual(
      await repo.list({ accountId: ids.account, selectionView, page: 1, pageSize: 2 }),
      { items: [], total: 0 },
    );
    assert.equal(reads.length, 2);
    assert.match(reads[1], /historical_subquery_target_json/);
  }
});
test("startup capability accepts complete native metadata, rejects partial schema and retains old path", async () => {
  const f = competitorQueryFixture();
  try {
    assert.equal(await readInstalledQueryHistory(f.db), true);
    f.setMetadata(f.metadata.filter((r) => r.COLUMN_NAME !== "historical_subquery_ordinal"));
    await assert.rejects(readInstalledQueryHistory(f.db));
    f.setMetadata(f.metadata.filter((r) => !r.COLUMN_NAME.startsWith("historical_")));
    assert.equal(await readInstalledQueryHistory(f.db), false);
  } finally {
    f.close();
  }
});
