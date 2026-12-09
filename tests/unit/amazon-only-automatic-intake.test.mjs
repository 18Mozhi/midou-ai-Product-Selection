import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { MySqlAutomaticSourceScheduler } from "../../apps/worker/dist/automatic-source-scheduler.js";
import { TrendProjectionPersistence } from "../../apps/worker/dist/trend-projection-persistence.js";
import { CoreCollectionProjectionWorker } from "../../apps/worker/dist/core-collection-projection-worker.js";
const file =
  process.env.SCOUTOPS_INTAKE_POLICY_SOURCE ||
  "apps/worker/src/automatic-intake-capacity-policy.ts";
const output = await build({
  stdin: { contents: await readFile(file, "utf8"), loader: "ts" },
  write: false,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
});
const module = { exports: {} };
vm.runInNewContext(output.outputFiles[0].text, { module, exports: module.exports });
const { automaticCollectionIntakeEnabled: gate, automaticProviderScopeSql } = module.exports;
function connection(scopes = ["amazon_product"]) {
  const calls = [];
  const c = {
    calls,
    query: async (sql, values = []) => {
      calls.push([sql, values]);
      if (sql.startsWith("SELECT control_schedule.id")) {
        assert.match(sql, /LOCK IN SHARE MODE$/);
        // Model selected rows only, never infer safety from the caller's desired source.
        return [scopes.map((intake_scope, i) => ({ id: "schedule" + i, intake_scope }))];
      }
      if (sql === "SELECT id,code FROM providers WHERE id=? LOCK IN SHARE MODE")
        return [
          values[0] === "amazon"
            ? [{ id: "amazon", code: "amazon_product" }]
            : values[0] === "1688"
              ? [{ id: "1688", code: "1688_search" }]
              : [],
        ];
      throw Error("unexpected statement: " + sql);
    },
  };
  return c;
}
if (process.argv.includes("--observe-provider-scope")) {
  const c = connection();
  console.log(
    JSON.stringify({
      scope: "synthetic_amazon_only_policy",
      amazon_allowed: await gate(c, "owner", { providerCode: "amazon_product" }),
      alibaba1688_allowed: await gate(c, "owner", { providerCode: "1688_search" }),
      historical_recovery_allowed: await gate(c, undefined, { recovery: true }),
    }),
  );
} else {
  for (const [scopes, amazon, supplier, recovery] of [
    [["amazon_product"], true, false, false],
    [["all"], true, true, true],
    [["all", "amazon_product"], true, false, false],
    [[], false, false, false],
  ])
    test(
      "source isolation intersects current enabled policies " + JSON.stringify(scopes),
      async () => {
        const c = connection(scopes);
        assert.equal(await gate(c, "owner", { providerId: "amazon" }), amazon);
        assert.equal(await gate(c, "owner", { providerId: "1688" }), supplier);
        assert.equal(await gate(c, undefined, { recovery: true }), recovery);
        for (const [sql] of c.calls.filter(([s]) => s.startsWith("SELECT control_schedule.id"))) {
          assert.doesNotMatch(sql, /LIMIT 1|NOT EXISTS/);
          assert.match(sql, /control_schedule.intake_scope/);
        }
      },
    );
  test("unknown policy or missing source cannot silently broaden intake", async () => {
    await assert.rejects(
      gate(connection(["unexpected"]), "owner", { providerId: "1688" }),
      /scope_invalid/,
    );
    await assert.rejects(gate(connection(), "owner", { providerId: "" }), /ambiguous/);
    assert.equal(await gate(connection(), "owner", { providerId: "missing" }), false);
  });
  test("current locking read observes shutdown and scope changes in the same transaction", async () => {
    const scopes = ["all"];
    const c = connection(scopes);
    assert.equal(await gate(c, "owner", { providerId: "1688" }), true);
    scopes[0] = "amazon_product";
    assert.equal(await gate(c, "owner", { providerId: "1688" }), false);
    scopes.length = 0;
    assert.equal(await gate(c, "owner", { providerId: "amazon" }), false);
  });
  test("scope provider SQL binds exact owner and intersects historical cursors", () => {
    const sql = automaticProviderScopeSql("providers.code");
    assert.equal((sql.match(/\?/g) || []).length, 1);
    assert.match(sql, /scope_schedule.account_id=\?/);
    assert.match(sql, /restricted_schedule.account_id=scope_schedule.account_id/);
    assert.match(sql, /intake_scope NOT IN \('all',providers.code\)/);
  });
  test("denied 1688 child leaves no collection task, event, outbox, or ledger", async () => {
    const c = connection();
    c.query = ((read) => async (sql, args) => {
      if (sql.startsWith("SHOW COLUMNS FROM collection_tasks")) return [[{ Field: "account_id" }]];
      return read(sql, args);
    })(c.query);
    const worker = Object.create(TrendProjectionPersistence.prototype);
    await assert.rejects(
      worker.scheduleCoreCollection(
        c,
        {},
        "task",
        [{ providerId: "1688", required: true, target: {} }],
        "sourcing.collection.auto_scheduled",
        new Date(),
        { owner: { account_id: "owner" } },
      ),
      /automatic_collection_intake_disabled/,
    );
    assert.ok(!c.calls.some(([s]) => /^(INSERT|UPDATE|DELETE)/.test(s)));
  });
  test("denied supplier mode creates no fake empty sourcing result or supplier graph", async () => {
    const c = connection();
    const worker = Object.create(TrendProjectionPersistence.prototype);
    worker.downstreamProviders = async () => ({ amazon: "amazon", alibaba1688: "1688" });
    await worker.createDownstreamDiscovery(
      c,
      { payload: { image_url: "https://fixture.invalid/image.jpg" } },
      "opportunity",
      "fixture title",
      "https://fixture.invalid/no-product-id",
      "US",
      new Date(),
      { owner: { account_id: "owner" } },
    );
    assert.ok(!c.calls.some(([s]) => /^(INSERT|UPDATE|DELETE)/.test(s)));
  });
  test("historical recovery scans stay off in Amazon-only mode", async () => {
    const worker = Object.create(TrendProjectionPersistence.prototype);
    worker.pool = connection();
    worker.enqueueSourcingRefresh = () => {
      throw Error("must not scan supplier history");
    };
    worker.enqueueExistingAutomaticDownstream = () => {
      throw Error("must not scan old repairs");
    };
    assert.equal(await worker.enqueueMissingAutomaticDownstream(), false);
  });
  test("competitor detail provider fence rejects a non-Amazon ID before task persistence", async () => {
    const c = connection();
    c.query = ((read) => async (sql, args) =>
      sql.startsWith("SHOW COLUMNS FROM collection_tasks")
        ? [[{ Field: "account_id" }]]
        : read(sql, args))(c.query);
    const worker = new CoreCollectionProjectionWorker({}, "worker");
    await worker.scheduleCompetitorDetail(
      c,
      {},
      "competitor",
      "1688",
      "https://fixture.invalid",
      new Date(),
      { owner: { account_id: "owner" } },
    );
    assert.ok(!c.calls.some(([s]) => /^(INSERT|UPDATE|DELETE)/.test(s)));
  });
  test("MySQL57 migration never enables schedules and downgrade rejects restricted rows", async () => {
    const up = await readFile(
      "database/migrations/0198_automatic_intake_source_scope.up.sql",
      "utf8",
    );
    const down = await readFile(
      "database/migrations/0198_automatic_intake_source_scope.down.sql",
      "utf8",
    );
    assert.match(up, /ENUM\('all','amazon_product'\) NOT NULL DEFAULT 'all'/);
    assert.doesNotMatch(up, /UPDATE|TRIGGER|JSON_TABLE|SUPER/);
    assert.ok(down.indexOf("WHERE intake_scope <> 'all'") < down.indexOf("DROP COLUMN"));
  });
  test("production provider predicate executes with bound account and restricted mixed cursors", () => {
    const code = [
      "import sqlite3,json,sys; x=json.load(sys.stdin); c=sqlite3.connect(':memory:'); c.executescript(\"CREATE TABLE users(id TEXT,status TEXT); CREATE TABLE automatic_source_schedules(id",
      " TEXT,account_id TEXT,is_enabled INTEGER,intake_scope TEXT); CREATE TABLE providers(id TEXT,code TEXT); INSERT INTO users VALUES('owner','active'),('foreign','active'); INSERT INTO",
      " automatic_source_schedules VALUES('a','owner',1,'all'),('b','owner',1,'amazon_product'),('c','foreign',1,'all'); INSERT INTO providers VALUES('amazon','amazon_product'),('1688','1",
      "688_search'),('rss','feed');\"); print(json.dumps(c.execute(x['sql'],x['args']).fetchall()))",
    ].join("");
    const sql =
      "SELECT id,code FROM providers WHERE " + automaticProviderScopeSql("providers.code");
    for (const [owner, expected] of [
      ["owner", [["amazon", "amazon_product"]]],
      ["missing", []],
    ]) {
      const result = spawnSync("python", ["-X", "utf8", "-B", "-c", code], {
        input: JSON.stringify({ sql, args: [owner] }),
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), expected);
    }
  });
  test("native rule scheduler emits only a fresh Amazon task and refuses the next wave until it completes", async () => {
    let pending = false;
    const writes = [];
    const reads = [];
    const c = {
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release() {},
      async query(sql, args = []) {
        reads.push([sql, args]);
        if (sql.startsWith("SHOW COLUMNS FROM automatic_source_schedules"))
          return [
            ["account_id", "historical_context", "is_enabled", "ownership_reason"].map((Field) => ({
              Field,
            })),
          ];
        if (sql.startsWith("SHOW COLUMNS FROM collection_tasks"))
          return [[{ Field: "account_id" }]];
        if (sql.startsWith("SHOW COLUMNS FROM trend_monitoring_rules"))
          return [[{ Field: "historical_context" }]];
        if (sql.startsWith("SELECT 1 FROM collection_tasks WHERE status IN"))
          return [pending ? [{ present: 1 }] : []];
        if (sql.startsWith("SELECT primary_account_id")) return [[{ primary_account_id: "owner" }]];
        if (sql.startsWith("SELECT control_schedule.id"))
          return [[{ id: "schedule", intake_scope: "amazon_product" }]];
        if (sql.startsWith("SELECT r.*"))
          return [
            [
              {
                id: "rule",
                account_id: "owner",
                market: "US",
                language: "en",
                include_keywords_json: '["storage box"]',
                source_cursor: 0,
                collection_interval_minutes: 60,
              },
            ],
          ];
        if (sql.startsWith("SELECT o.account_id"))
          return [[{ account_id: "owner", reason: "exclusive_owner" }]];
        if (sql.startsWith("SELECT id,code,markets_json FROM providers")) {
          assert.match(sql, /intake_scope NOT IN \('all',providers.code\)/);
          assert.deepEqual(args, ["owner"]);
          return [[{ id: "amazon", code: "amazon_product", markets_json: '["US"]' }]];
        }
        if (sql.startsWith("SELECT id FROM users")) return [[{ id: "system" }]];
        if (/^(INSERT|UPDATE)/.test(sql)) {
          writes.push([sql, args]);
          if (sql.startsWith("INSERT INTO collection_tasks")) pending = true;
          return [{ affectedRows: 1 }];
        }
        throw Error("unexpected scheduler statement:" + sql);
      },
    };
    const scheduler = new MySqlAutomaticSourceScheduler(
      { getConnection: async () => c },
      16,
      () => new Date(),
      { systemActorId: "system", tenantActiveTaskBudget: 2, queueBacklogLimit: 1000 },
    );
    const result = await scheduler.processRuleOnce();
    assert.equal(result.status, "scheduled");
    assert.equal(result.sourceCount, 1);
    const queries = writes.filter(([q]) => q.startsWith("INSERT INTO collection_subqueries"));
    assert.equal(queries.length, 1);
    assert.equal(queries[0][1][1], "amazon");
    const target = JSON.parse(queries[0][1][3]);
    assert.equal(target.query, "storage box");
    assert.equal(target.projection_type, "rule_product_discovery");
    assert.deepEqual(await scheduler.processRuleOnce(), {
      status: "backpressure",
      reason: "queue_backlog_limit",
    });
    assert.equal(writes.filter(([q]) => q.startsWith("INSERT INTO collection_tasks")).length, 1);
    assert.ok(
      writes.every(
        ([q]) =>
          !q.startsWith("UPDATE providers") && !q.startsWith("UPDATE browser_collection_jobs"),
      ),
    );
  });
}
