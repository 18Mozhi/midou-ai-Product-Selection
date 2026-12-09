import test from "node:test";
import assert from "node:assert/strict";
import {
  automaticCollectionIntakeEnabled,
  AutomaticCollectionIntakePaused,
} from "../../apps/worker/dist/automatic-intake-capacity-policy.js";
import { CoreCollectionProjectionWorker } from "../../apps/worker/dist/core-collection-projection-worker.js";
import { TrendProjectionPersistence } from "../../apps/worker/dist/trend-projection-persistence.js";
import { MySqlAutomaticSourceScheduler } from "../../apps/worker/dist/automatic-source-scheduler.js";

const owner = { account_id: "original-account", reason: "exclusive_owner" };
function connection(enabled = false) {
  const calls = [];
  return {
    calls,
    beginTransaction: async () => calls.push("BEGIN"),
    commit: async () => calls.push("COMMIT"),
    rollback: async () => calls.push("ROLLBACK"),
    release() {},
    async query(sql, args = []) {
      calls.push(sql);
      if (sql.startsWith("SELECT control_schedule.id")) {
        assert.match(sql, /LOCK IN SHARE MODE$/);
        assert.match(sql, /u.status='active'/);
        if (sql.includes("control_schedule.account_id=?"))
          assert.deepEqual(args.slice(0, 1), [owner.account_id]);
        return [enabled ? [{ id: "original-schedule", intake_scope: "all" }] : []];
      }
      if (sql.startsWith("SHOW COLUMNS FROM collection_tasks")) return [[{ Field: "account_id" }]];
      if (sql.startsWith("SHOW COLUMNS FROM automatic_source_schedules"))
        return [
          ["account_id", "historical_context", "is_enabled", "ownership_reason"].map((Field) => ({
            Field,
          })),
        ];
      if (sql.startsWith("SELECT 1 FROM collection_tasks")) return [[]];
      if (sql.startsWith("SELECT primary_account_id"))
        return [[{ primary_account_id: owner.account_id }]];
      throw Error("unexpected owned statement: " + sql);
    },
  };
}
test("automatic intake uses current account switch, not an old transaction snapshot", async () => {
  assert.equal(await automaticCollectionIntakeEnabled(connection(), owner.account_id), false);
  assert.equal(await automaticCollectionIntakeEnabled(connection(true), owner.account_id), true);
});
test("database errors fail closed rather than enabling intake", async () => {
  await assert.rejects(
    automaticCollectionIntakeEnabled(
      {
        query: async () => {
          throw Error("owned_db_failure");
        },
      },
      owner.account_id,
    ),
    /owned_db_failure/,
  );
});
test("old successful competitor projection cannot refill a cancelled queue while intake is off", async () => {
  const c = connection(),
    w = new CoreCollectionProjectionWorker({}, "worker");
  await w.scheduleCompetitorDetail(
    c,
    { requestId: "owned", traceId: "owned", actorId: "actor" },
    "competitor",
    "provider",
    "https://www.amazon.com/dp/B000000001",
    new Date(),
    { owner },
  );
  assert.equal(
    c.calls.some((sql) => sql.startsWith("INSERT")),
    false,
  );
  assert.equal(c.calls.filter((sql) => sql.startsWith("SELECT control_schedule.id")).length, 1);
});
test("intelligence/downstream task primitive rejects before any task/child insert", async () => {
  const c = connection(),
    w = Object.create(TrendProjectionPersistence.prototype);
  await assert.rejects(
    w.scheduleCoreCollection(
      c,
      {},
      "task",
      [{ providerId: "provider", required: true, target: {} }],
      "owned",
      new Date(),
      { owner },
    ),
    AutomaticCollectionIntakePaused,
  );
  assert.equal(
    c.calls.some((sql) => sql.startsWith("INSERT")),
    false,
  );
});
test("automatic downstream discovery skips its whole graph, never leaving a dangling sourcing task", async () => {
  const c = connection(),
    w = Object.create(TrendProjectionPersistence.prototype);
  await w.createDownstreamDiscovery(
    c,
    {},
    "opportunity",
    "title",
    "https://www.amazon.com/dp/B000000001",
    "US",
    new Date(),
    { owner },
  );
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0].startsWith("SELECT control_schedule.id"), true);
});
test("disabled downstream intake is an idle result; unrelated failures remain failures", async () => {
  const w = Object.create(TrendProjectionPersistence.prototype);
  w.preferSourcingRefresh = true;
  w.pool = connection(true);
  w.enqueueSourcingRefresh = async () => {
    throw new AutomaticCollectionIntakePaused();
  };
  assert.equal(await w.enqueueMissingAutomaticDownstream(), false);
  w.enqueueSourcingRefresh = async () => {
    throw Error("owned_unrelated_failure");
  };
  await assert.rejects(w.enqueueMissingAutomaticDownstream(), /owned_unrelated_failure/);
});
test("native full-source and rule producers both stay idle even after backlog reaches zero", async () => {
  for (const method of ["processFullOnce", "processRuleOnce"]) {
    const c = connection(),
      s = new MySqlAutomaticSourceScheduler({ getConnection: async () => c });
    assert.equal((await s[method]()).status, "idle");
    assert.equal(
      c.calls.some((sql) => sql.startsWith("INSERT")),
      false,
    );
  }
});

test("disabled automatic intake never scans legacy recovery or repairs identities", async () => {
  const c = connection(),
    w = Object.create(TrendProjectionPersistence.prototype);
  w.pool = c;
  w.enqueueExistingAutomaticDownstream = async () => {
    throw Error("must_not_scan");
  };
  w.enqueueSourcingRefresh = async () => {
    throw Error("must_not_refresh");
  };
  assert.equal(await w.enqueueMissingAutomaticDownstream(), false);
  assert.equal(c.calls.length, 1);
});
