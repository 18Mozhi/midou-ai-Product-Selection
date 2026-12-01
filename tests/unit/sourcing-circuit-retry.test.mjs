import test from "node:test";
import assert from "node:assert/strict";
import { TrendProjectionPersistence } from "../../apps/worker/dist/trend-projection-persistence.js";
import {
  recoverCircuitHeldSourcing,
  recoveredSourcingCandidateSql,
  recoveredSourcingImageCandidateSql,
} from "../../apps/worker/dist/automatic-sourcing-retry-policy.js";

const row = {
  search_id: "search",
  organization_id: "org",
  workspace_id: "ws",
  previous_task_id: "old",
  opportunity_id: "product",
  created_by: "actor",
  provider_id: "lan",
  name: "Kitchen rack",
  recovered_at: new Date(),
};
function fixture(options = {}) {
  const calls = [],
    scheduled = [];
  const connection = {
    beginTransaction: async () => calls.push("begin"),
    commit: async () => calls.push("commit"),
    rollback: async () => calls.push("rollback"),
    release: () => calls.push("release"),
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT cut.primary_account_id")) return [[]];
      if (sql.startsWith("SHOW COLUMNS FROM sourcing_events"))
        return [[{ Field: "organization_id" }, { Field: "workspace_id" }]];
      if (sql.startsWith("SELECT collection_task_id"))
        return [[{ collection_task_id: options.changedTask ? "newer" : "old" }]];
      if (sql.startsWith("SELECT ss.id")) return [options.lostEligibility ? [] : [row]];
      if (sql.startsWith("SELECT COALESCE"))
        return [
          [
            {
              image_url: Object.hasOwn(options, "currentImage")
                ? options.currentImage
                : options.badImage
                  ? "https://example.com/unrelated.jpg"
                  : "https://m.media-amazon.com/images/I/primary.jpg",
            },
          ],
        ];
      if (sql.startsWith("UPDATE sourcing_searches"))
        return [{ affectedRows: options.failedLink ? 0 : 1 }];
      if (sql.startsWith("INSERT INTO sourcing_events")) {
        if (options.auditFailed) throw Error("audit failed");
        return [{ affectedRows: 1 }];
      }
      throw Error("unexpected SQL");
    },
  };
  const pool = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT slot FROM account_ownership_cutover")) return [[]];
      return [options.idle ? [] : [row]];
    },
    getConnection: async () => connection,
  };
  const schedule = async (...args) => {
    scheduled.push(args);
    if (options.queueFailed) throw Error("queue failed");
  };
  return {
    pool,
    calls,
    scheduled,
    run: () => recoverCircuitHeldSourcing(pool, schedule, new Date("2026-10-18T08:00:00Z")),
  };
}
test("recovered circuit sourcing replaces only the search link, schedules existing contract and audits old task", async () => {
  const f = fixture();
  assert.equal(await f.run(), true);
  assert.equal(f.scheduled.length, 1);
  const [, scheduledRow, taskId, target, requestId, traceId] = f.scheduled[0];
  assert.equal(scheduledRow.previous_task_id, "old");
  assert.notEqual(taskId, "old");
  assert.deepEqual(target, {
    query: "Kitchen rack",
    image_url: "https://m.media-amazon.com/images/I/primary.jpg",
    query_contract: "supplier-keywords-v2",
    projection_type: "sourcing_search",
    search_id: "search",
  });
  const update = f.calls.find((x) => x.sql?.startsWith("UPDATE sourcing_searches"));
  assert.deepEqual(update.params.slice(2), ["search", "org", "ws", "old"]);
  const audit = f.calls.find((x) => x.sql?.startsWith("INSERT INTO sourcing_events"));
  assert.deepEqual(audit.params.slice(1, 3), ["org", "ws"]);
  assert.equal(JSON.parse(audit.params[6]).previous_task_id, "old");
  assert.deepEqual(audit.params.slice(7, 9), [requestId, traceId]);
  assert.deepEqual(f.calls.slice(-2), ["commit", "release"]);
  assert.equal(f.calls.filter((x) => x.sql?.includes("FOR UPDATE")).length, 1);
  assert.match(
    f.calls.find((x) => x.sql?.includes("FOR UPDATE")).sql,
    /WHERE id=\? AND organization_id=\? AND workspace_id=\?/,
  );
  assert.equal(
    f.calls.some((x) => x.sql?.startsWith("UPDATE collection_tasks")),
    false,
  );
});

test("trend persistence serves a recovered search through the required existing producer before the broad repair", async () => {
  const f = fixture();
  const worker = new TrendProjectionPersistence(f.pool, "worker", () => new Date());
  const tasks = [];
  worker.scheduleCoreCollection = async (...args) => tasks.push(args);
  await worker.enqueueMissingAutomaticDownstream();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0][3][0].required, true);
  assert.equal(tasks[0][3][0].providerId, "lan");
  assert.equal(tasks[0][4], "sourcing.collection.auto_scheduled");
  assert.equal(
    f.calls.some((x) => x.sql?.startsWith("SELECT o.id opportunity_id")),
    false,
  );
});
for (const option of ["idle", "changedTask", "lostEligibility", "badImage"])
  test(`sourcing retry does no work after ${option}`, async () => {
    const f = fixture({ [option]: true });
    assert.equal(await f.run(), false);
    assert.equal(f.scheduled.length, 0);
    assert.equal(
      f.calls.some((x) => x.sql?.startsWith("UPDATE")),
      false,
    );
  });
for (const option of ["queueFailed", "failedLink", "auditFailed"])
  test(`sourcing retry rolls back ${option}`, async () => {
    const f = fixture({ [option]: true });
    await assert.rejects(f.run());
    assert.deepEqual(f.calls.slice(-2), ["rollback", "release"]);
    assert.equal(f.calls.includes("commit"), false);
  });
test("candidate policy requires scoped automatic provenance, zero evidence and recovery after the old failure", () => {
  assert.match(recoveredSourcingCandidateSql, /rc\.state='closed'/);
  assert.match(recoveredSourcingCandidateSql, /rc\.recovered_at>q\.updated_at/);
  assert.match(recoveredSourcingCandidateSql, /q\.error_code='source_circuit_open'/);
  assert.match(recoveredSourcingCandidateSql, /t\.status='completed_with_warnings'/);
  assert.match(recoveredSourcingCandidateSql, /ss\.candidate_count=0/);
  assert.match(recoveredSourcingCandidateSql, /NOT EXISTS \(SELECT 1 FROM sourcing_candidates/);
  assert.match(recoveredSourcingCandidateSql, /auto_event\.actor_type='worker'/);
  assert.match(
    recoveredSourcingCandidateSql,
    /auto_event\.event_type='sourcing\.collection\.auto_scheduled'/,
  );
  assert.match(recoveredSourcingCandidateSql, /org\.status='active'/);
  assert.match(recoveredSourcingCandidateSql, /ws\.organization_id=ss\.organization_id/);
  assert.match(recoveredSourcingCandidateSql, /p\.terms_expires_at>\?/);
  assert.doesNotMatch(recoveredSourcingCandidateSql, /FOR UPDATE/);
});

test("recovery prequalifies an allowed current image before limiting the nonlocking FIFO scan", async () => {
  const f = fixture();
  assert.equal(await f.run(), true);
  const scan = f.calls.find((c) => c.sql === recoveredSourcingImageCandidateSql);
  assert.ok(scan);
  assert.deepEqual(scan.params, [new Date("2026-10-18T08:00:00Z")]);
  assert.ok(recoveredSourcingImageCandidateSql.includes(recoveredSourcingCandidateSql));
  assert.match(recoveredSourcingImageCandidateSql, /SELECT recovery\.\*,o\.id,[\s\S]*primary_asin/);
  assert.equal(
    (recoveredSourcingImageCandidateSql.match(/LIMIT 18446744073709551615/g) ?? []).length,
    2,
  );
  assert.match(
    recoveredSourcingImageCandidateSql,
    /WHERE BINARY[\s\S]*REGEXP[\s\S]*ORDER BY o\.blocked_updated_at,o\.search_id LIMIT 1$/,
  );
  assert.doesNotMatch(recoveredSourcingImageCandidateSql, /FOR UPDATE/);
  const recheck = f.calls.find((c) => c.sql?.startsWith("SELECT ss.id"));
  assert.equal(
    recheck.sql,
    recoveredSourcingCandidateSql +
      " AND ss.id=? AND ss.organization_id=? AND ss.workspace_id=? LIMIT 1",
  );
});

test("image loss after candidate selection does not write or schedule a recovery", async () => {
  const f = fixture({ currentImage: null });
  assert.equal(await f.run(), false);
  assert.equal(f.scheduled.length, 0);
  assert.ok(!f.calls.some((c) => c.sql?.startsWith("UPDATE")));
});

test("recovery uses the current locked-stage image rather than a stale candidate image", async () => {
  const currentImage = "https://m.media-amazon.com/images/I/current.jpg";
  const f = fixture({ currentImage });
  assert.equal(await f.run(), true);
  assert.equal(f.scheduled[0][3].image_url, currentImage);
});
