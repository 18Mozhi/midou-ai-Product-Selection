import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { sourcingHistoryFixture } from "../helpers/sourcing-history-query-fixture.mjs";
import { ids, id } from "../helpers/evidence-lineage-query-fixture.mjs";
import {
  taskHistoryIndexes,
  sourcingContextPlan,
  sourcingContextColumns,
} from "../../scripts/lib/sourcing-task-context-plan.mjs";
const entry = resolve("apps/api/src/mysql-sourcing-repository.ts");
const b = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
  plugins: [
    {
      name: "owned-sourcing-source",
      setup(b) {
        b.onLoad({ filter: /mysql-sourcing-repository\.ts$/ }, async ({ path }) => ({
          contents: await readFile(process.env.SCOUTOPS_OWNED_SOURCING_REPOSITORY || path, "utf8"),
          loader: "ts",
          resolveDir: dirname(path),
        }));
      },
    },
  ],
});
const code = b.outputFiles[0].text.replace(
  /from "(@scoutops\/[^\"]+)"/g,
  (_, s) => "from " + JSON.stringify(import.meta.resolve(s)),
);
const { MySqlSourcingRepository } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const capBuild = await build({
  entryPoints: [resolve("apps/api/src/sourcing-task-lineage.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
});
const capCode = capBuild.outputFiles[0].text.replace(
  /from "(@scoutops\/[^\"]+)"/g,
  (_, s) => "from " + JSON.stringify(import.meta.resolve(s)),
);
const { readInstalledSourcingHistory, sourcingHistoryColumns, sourcingHistoryIndexes } =
  await import("data:text/javascript;base64," + Buffer.from(capCode).toString("base64"));
test("generated context backfill executes against original task and first owned image query", async () => {
  const f = sourcingHistoryFixture();
  try {
    const schema = JSON.parse(
      await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
    );
    const plan = sourcingContextPlan(schema),
      fields = Object.keys(sourcingContextColumns);
    f.sql.prepare("UPDATE collection_subqueries SET ordinal=2 WHERE id=?").run(f.imageQuery);
    f.sql.prepare("UPDATE sourcing_searches SET historical_image_ordinal=2").run();
    f.insert("collection_subqueries", {
      id: id(95),
      task_id: ids.task,
      provider_id: f.imageProvider,
      target_json: JSON.stringify({ image_url: "https://example.invalid/not-owned.jpg" }),
      ordinal: 1,
      status: "succeeded",
    });
    f.sql.exec("UPDATE sourcing_searches SET " + fields.map((k) => k + "=NULL").join(","));
    const update = plan.backfill
      .replace(/^UPDATE sourcing_searches s SET /, "UPDATE sourcing_searches AS s SET ")
      .replace(/\bs\.(historical_[a-z_]+)=/g, "$1=");
    await f.db.query(update);
    const row = f.sql.prepare("SELECT * FROM sourcing_searches").get();
    assert.equal(row.historical_task_request_id, "task-request");
    assert.equal(row.historical_task_trace_id, "task-trace");
    assert.equal(row.historical_image_subquery_id, f.imageQuery);
    assert.equal(row.historical_image_ordinal, 2);
    const assertion = plan.assertion.replace(/<=>/g, "IS").replace(/ AS BINARY\b/g, " AS BLOB");
    assert.equal((await f.db.query(assertion))[0][0].mismatches, 0);
    assert.equal((await f.db.query(plan.ownershipAssertion))[0][0].mismatches, 0);
    f.sql
      .prepare(
        "UPDATE account_owned_records SET account_id=? WHERE source_table='sourcing_searches'",
      )
      .run(ids.other);
    assert.equal((await f.db.query(plan.ownershipAssertion))[0][0].mismatches, 1);
    f.sql
      .prepare("UPDATE collection_subqueries SET target_json=? WHERE id=?")
      .run("{}", f.imageQuery);
    assert.equal((await f.db.query(assertion))[0][0].mismatches, 1);
  } finally {
    f.close();
  }
});
test("schema capability requires all original-context fields and exact non-prefix indexes", async () => {
  assert.deepEqual(sourcingHistoryIndexes, taskHistoryIndexes);
  const fields = Object.entries(sourcingHistoryColumns).map(([name, type]) => ({
    COLUMN_NAME: name,
    COLUMN_TYPE: type,
    IS_NULLABLE: "YES",
    CHARACTER_SET_NAME: /^(char|varchar)/.test(type) ? "ascii" : null,
  }));
  const indexes = taskHistoryIndexes.flatMap((i) =>
    i.columns.map((c, n) => ({
      TABLE_NAME: i.table,
      INDEX_NAME: i.name,
      SEQ_IN_INDEX: n + 1,
      COLUMN_NAME: c,
      SUB_PART: null,
      NON_UNIQUE: 1,
      INDEX_TYPE: "BTREE",
    })),
  );
  let columns = fields,
    keys = indexes;
  const db = {
    async query(sql) {
      return [sql.includes("information_schema.COLUMNS") ? columns : keys];
    },
  };
  assert.equal(await readInstalledSourcingHistory(db, true), true);
  for (const bad of [
    fields.slice(1),
    fields.map((r) =>
      r.COLUMN_NAME === "historical_task_request_id" ? { ...r, CHARACTER_SET_NAME: "utf8mb4" } : r,
    ),
  ]) {
    columns = bad;
    await assert.rejects(readInstalledSourcingHistory(db, true), /schema_incomplete/);
  }
  columns = fields;
  await assert.rejects(readInstalledSourcingHistory(db, false), /schema_incomplete/);
  keys = indexes.map((r, n) => (n ? r : { ...r, SUB_PART: 8 }));
  await assert.rejects(readInstalledSourcingHistory(db, true), /index_not_ready/);
  keys = indexes.slice(1);
  await assert.rejects(readInstalledSourcingHistory(db, true), /index_not_ready/);
  columns = [];
  assert.equal(await readInstalledSourcingHistory(db, false), false);
  assert.throws(() => new MySqlSourcingRepository({}, false, true), /requires_native_scope/);
});
for (const legacy of [false, true])
  test("real sourcing list survives removed tasks, original imported ref=" + legacy, async () => {
    const f = sourcingHistoryFixture({ legacy });
    try {
      const repo = new MySqlSourcingRepository(f.db, true, true),
        input = { accountId: ids.account };
      const before = await repo.list(input);
      assert.equal(before.length, 1);
      assert.equal(before[0].image_url, f.imageUrl);
      f.removeAllTasks();
      assert.deepEqual(await repo.list(input), before);
      assert.deepEqual(await repo.list({ accountId: ids.other }), []);
    } finally {
      f.close();
    }
  });
for (const [label, mutation] of [
  [
    "foreign search owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='sourcing_searches'`,
  ],
  [
    "foreign task owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_tasks'`,
  ],
  ["task audit mismatch", "UPDATE collection_tasks SET request_id='changed'"],
  ["missing task coordinate", "UPDATE sourcing_searches SET historical_task_request_id=NULL"],
  ["live task mismatch", `UPDATE sourcing_searches SET historical_collection_task_id='${id(999)}'`],
])
  test("sourcing history rejects " + label, async () => {
    const f = sourcingHistoryFixture();
    try {
      f.sql.exec(mutation);
      assert.deepEqual(
        await new MySqlSourcingRepository(f.db, true, true).list({ accountId: ids.account }),
        [],
      );
    } finally {
      f.close();
    }
  });
test("legacy imported empty search keeps exact original request and trace proof", async () => {
  const f = sourcingHistoryFixture({ legacy: true });
  try {
    f.removeAllTasks();
    f.sql.exec("UPDATE sourcing_searches SET request_id='not-the-original'");
    assert.deepEqual(
      await new MySqlSourcingRepository(f.db, true, true).list({ accountId: ids.account }),
      [],
    );
  } finally {
    f.close();
  }
});
test("independent normalized history cannot provide a fallback primary image", async () => {
  const f = sourcingHistoryFixture({ image: false });
  try {
    f.removeAllTasks();
    f.sql.exec("UPDATE normalized_records SET history_chain=zeroblob(32)");
    const rows = await new MySqlSourcingRepository(f.db, true, true).list({
      accountId: ids.account,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].image_url, null);
  } finally {
    f.close();
  }
});
test("quote confirmation candidate guard still checks independent history after deletion", async () => {
  const f = sourcingHistoryFixture(),
    candidate = id(96);
  try {
    f.insert("sourcing_candidates", {
      id: candidate,
      search_id: f.search,
      raw_evidence_id: ids.evidence,
      normalized_record_id: ids.normalized,
      provider_id: ids.provider,
      created_at: "2026-11-30T12:00:00",
    });
    f.insert("account_owned_records", {
      source_table: "sourcing_candidates",
      source_id: candidate,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
    f.removeAllTasks();
    const query = f.db.query.bind(f.db);
    let rollbacks = 0;
    f.db.getConnection = async () => ({
      beginTransaction: async () => {},
      rollback: async () => {
        rollbacks++;
      },
      release() {},
      async query(sql, args) {
        if (sql.startsWith("SELECT result_json FROM sourcing_operations"))
          throw Error("verified_guard_boundary_no_write");
        return query(sql.replace(/ LOCK IN SHARE MODE$/, ""), args);
      },
    });
    const repo = new MySqlSourcingRepository(f.db, true, true),
      command = {
        accountOwnedQuote: true,
        actorId: ids.account,
        value: { candidate_id: candidate, evidence_id: ids.evidence },
      };
    await assert.rejects(repo.confirmQuote(command), /verified_guard_boundary_no_write/);
    f.sql.exec("UPDATE normalized_records SET history_chain=zeroblob(32)");
    await assert.rejects(repo.confirmQuote(command), { code: "sourcing_candidate_not_found" });
    assert.equal(rollbacks, 2);
  } finally {
    f.close();
  }
});
test("real quote comparison retains business quotes after tasks disappear, with candidate chain guard", async () => {
  const f = sourcingHistoryFixture(),
    candidate = id(60),
    quote = id(61),
    comparison = id(62);
  try {
    f.sql.exec(
      "ALTER TABLE supplier_quotes ADD COLUMN supplier_name TEXT;ALTER TABLE supplier_quotes ADD COLUMN product_title TEXT",
    );
    f.insert("sourcing_candidates", {
      id: candidate,
      search_id: f.search,
      raw_evidence_id: ids.evidence,
      normalized_record_id: ids.normalized,
      provider_id: ids.provider,
      created_at: "2026-11-30T12:00:00",
    });
    f.insert("supplier_quotes", {
      id: quote,
      candidate_id: candidate,
      is_current: 1,
      quote_version: 1,
      specification: "owned specification",
      moq: 10,
      quoted_price: 12,
      currency: "CNY",
      lead_time_days: 3,
      location: "owned location",
      confidence_value: 80,
      evidence_id: ids.evidence,
      stability_status: "stable",
      risk_level: "low",
      observed_at: "2026-11-30T12:00:00",
      supplier_name: "owned supplier",
      product_title: "owned supply",
    });
    f.insert("sourcing_comparisons", {
      id: comparison,
      name: "owned comparison",
      quote_ids_json: JSON.stringify([quote]),
      conclusion: "fixture only",
      created_at: "2026-11-30T12:00:00",
    });
    for (const [table, key] of [
      ["sourcing_candidates", candidate],
      ["supplier_quotes", quote],
      ["sourcing_comparisons", comparison],
    ])
      f.insert("account_owned_records", {
        source_table: table,
        source_id: key,
        account_id: ids.account,
        reason: "exclusive_owner",
      });
    const repo = new MySqlSourcingRepository(f.db, true, true),
      before = await repo.listComparisons({ accountId: ids.account });
    assert.equal(before[0].quotes.length, 1);
    f.removeAllTasks();
    assert.deepEqual(await repo.listComparisons({ accountId: ids.account }), before);
    f.sql.exec("UPDATE normalized_records SET history_chain=zeroblob(32)");
    assert.equal((await repo.listComparisons({ accountId: ids.account }))[0].quotes.length, 0);
  } finally {
    f.close();
  }
});
test("real sourcing list keeps verified primary fallback image after task deletion", async () => {
  const f = sourcingHistoryFixture({ image: false });
  try {
    const repo = new MySqlSourcingRepository(f.db, true, true),
      input = { accountId: ids.account };
    const before = await repo.list(input);
    assert.equal(before[0].image_url, f.fallback);
    f.removeAllTasks();
    assert.deepEqual(await repo.list(input), before);
  } finally {
    f.close();
  }
});
test("real paged sourcing reader preserves location, counts and original image after task removal", async () => {
  const f = sourcingHistoryFixture();
  try {
    const repo = new MySqlSourcingRepository(f.db, true, true),
      input = {
        accountId: ids.account,
        page: 1,
        pageSize: 10,
        query: "owned",
        locateRecord: f.search,
      };
    const before = await repo.listPage(input);
    assert.equal(before.items.length, 1);
    assert.equal(before.items[0].image_url, f.imageUrl);
    f.removeAllTasks();
    assert.deepEqual(await repo.listPage(input), before);
  } finally {
    f.close();
  }
});
test("real detail retains original task provenance but not execution progress after deletion", async () => {
  const f = sourcingHistoryFixture({ legacy: true });
  try {
    const repo = new MySqlSourcingRepository(f.db, true, true),
      input = { accountId: ids.account, searchId: f.search };
    const before = await repo.detail(input);
    assert.equal(before.collection_task_id, ids.task);
    assert.equal(before.collection_progress.status, "succeeded");
    f.removeAllTasks();
    const after = await repo.detail(input);
    assert.deepEqual(after, { ...before, collection_progress: null });
  } finally {
    f.close();
  }
});
