import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
const bundled = await build({
  entryPoints: ["apps/api/src/collection-intake-control.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
});
const { disableCollectionIntake } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      bundled.outputFiles[0].text.replaceAll(
        '"@scoutops/database"',
        JSON.stringify(import.meta.resolve("@scoutops/database")),
      ) + "\n//# sourceURL=scoutops-owned-intake-shutdown.mjs",
    ).toString("base64")
);
const input = {
  actorId: "00000000-0000-4000-8000-000000000001",
  operationId: "00000000-0000-4000-8000-000000000002",
  requestId: "owned-request",
  traceId: "owned-trace",
  reason: "管理员关闭自动采集",
};
function fixture({
  active = 0,
  auditFailure = false,
  replay = false,
  ownerFailure = false,
  pending = 4,
} = {}) {
  let state = { schedules: 3, rules: 2, pending, events: 0, audits: 0 },
    saved,
    ownerRows = [],
    savedOwners;
  const commands = [];
  const c = {
    state: () => state,
    owners: () => ownerRows,
    commands,
    destroy() {},
    async beginTransaction() {
      saved = { ...state };
      savedOwners = [...ownerRows];
      commands.push("BEGIN");
    },
    async commit() {
      commands.push("COMMIT");
    },
    async rollback() {
      state = { ...saved };
      ownerRows = [...savedOwners];
      commands.push("ROLLBACK");
    },
    async query(sql, params = []) {
      commands.push(sql);
      if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
      if (sql.includes("RELEASE_LOCK")) return [[{ released: 1 }]];
      if (sql.startsWith("SELECT id FROM users")) return [[{ id: input.actorId }]];
      if (sql.startsWith("SELECT primary_account_id"))
        return [[{ primary_account_id: input.actorId }]];
      if (sql.startsWith("SELECT metadata"))
        return [
          replay
            ? [
                {
                  metadata: { reason: input.reason },
                  actor_id: input.actorId,
                  action: "platform.collection.automatic_disabled",
                },
              ]
            : [],
        ];
      if (sql.startsWith("SELECT COUNT")) return [[{ n: active }]];
      if (sql.startsWith("SELECT id,account_id,is_enabled"))
        return [
          Array.from({ length: state.schedules }, (_, i) => ({
            id: "s" + i,
            account_id: input.actorId,
          })),
        ];
      if (sql.startsWith("SELECT id,account_id,status"))
        return [
          Array.from({ length: state.rules }, (_, i) => ({
            id: "r" + i,
            account_id: input.actorId,
            status: "enabled",
            version: 2,
          })),
        ];
      if (sql.startsWith("SELECT id,status,version"))
        return [
          Array.from({ length: state.pending }, (_, i) => ({
            id: "t" + i,
            status: "queued",
            version: 1,
          })),
        ];
      if (sql.startsWith("UPDATE automatic_source")) {
        const n = state.schedules;
        state.schedules = 0;
        return [{ affectedRows: n }];
      }
      if (sql.startsWith("UPDATE trend_monitoring")) {
        const n = state.rules;
        state.rules = 0;
        return [{ affectedRows: n }];
      }
      if (sql.startsWith("INSERT INTO collection_task_events")) {
        state.events += params[0].length;
        return [{ affectedRows: params[0].length }];
      }
      if (sql.startsWith("INSERT INTO account_owned_records")) {
        assert.match(sql, /o.source_table='collection_tasks'.*o.account_id=t.account_id/);
        assert.match(sql, /e.id IN \(\?\)/);
        if (ownerFailure) return [{ affectedRows: 0 }];
        ownerRows.push(...params[0]);
        return [{ affectedRows: params[0].length }];
      }
      if (sql.startsWith("UPDATE collection_tasks")) {
        const n = state.pending;
        state.pending = 0;
        return [{ affectedRows: n }];
      }
      if (sql.startsWith("INSERT INTO platform_audit_events")) {
        if (auditFailure) throw Error("owned_audit_failure");
        state.audits++;
        const meta = JSON.parse(params[5]);
        assert.equal(meta.deleted_tasks, 0);
        return [{ affectedRows: 1 }];
      }
      throw Error("unexpected owned SQL: " + sql);
    },
  };
  return c;
}
test("shutdown stops both producers and cancels only waiting tasks under claim fence and producer lock", async () => {
  const c = fixture(),
    r = await disableCollectionIntake(c, input);
  assert.equal(r.disabled_schedules, 3);
  assert.equal(r.paused_rules, 2);
  assert.equal(r.cancelled_tasks, 4);
  assert.equal(r.deleted_tasks, 0);
  assert.deepEqual(c.state(), { schedules: 0, rules: 0, pending: 0, events: 4, audits: 1 });
  assert.ok(c.commands.findIndex((x) => x.includes("GET_LOCK")) < c.commands.indexOf("BEGIN"));
  assert.ok(c.commands.some((x) => x.includes("FOR UPDATE")));
  assert.equal(
    c.commands.some((x) => /DELETE |ALTER |DROP |FOREIGN_KEY_CHECKS/i.test(x)),
    false,
  );
});
test("active task rejects shutdown rather than destroying an issued lease", async () => {
  const c = fixture({ active: 1 });
  await assert.rejects(disableCollectionIntake(c, input), /active_tasks_must_drain/);
  assert.equal(c.state().pending, 4);
  assert.equal(c.state().audits, 0);
  assert.ok(c.commands.includes("ROLLBACK"));
});
test("failed audit rolls back all intake and cancellation changes", async () => {
  const c = fixture({ auditFailure: true });
  await assert.rejects(disableCollectionIntake(c, input), /owned_audit_failure/);
  assert.deepEqual(c.state(), { schedules: 3, rules: 2, pending: 4, events: 0, audits: 0 });
});
test("same operation ID cannot repeat cancellation or write another receipt", async () => {
  const c = fixture({ replay: true });
  assert.equal((await disableCollectionIntake(c, input)).replayed, true);
  assert.equal(
    c.commands.some((x) => x.startsWith("UPDATE ")),
    false,
  );
});

test("bulk cancellation registers each exact event through its task, in bounded batches", async () => {
  const c = fixture({ pending: 501 });
  await disableCollectionIntake(c, input);
  assert.equal(c.owners().length, 501);
  assert.equal(new Set(c.owners()).size, 501);
  assert.equal(
    c.commands.filter((s) => s.startsWith("INSERT INTO account_owned_records")).length,
    3,
  );
});

test("missing event parent ownership rolls back the entire cancellation transaction", async () => {
  const c = fixture({ ownerFailure: true });
  await assert.rejects(disableCollectionIntake(c, input), /event_owner_mismatch/);
  assert.deepEqual(c.state(), { schedules: 3, rules: 2, pending: 4, events: 0, audits: 0 });
  assert.deepEqual(c.owners(), []);
  assert.ok(c.commands.includes("ROLLBACK"));
});
