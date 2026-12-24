import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import Fastify from "fastify";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
async function load(entry) {
  const b = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    logLevel: "silent",
    plugins: process.env.SCOUTOPS_INTAKE_SERVICE_SOURCE
      ? [
          {
            name: "intake-service-baseline-replay",
            setup(builder) {
              builder.onLoad({ filter: /collection-intake-service\.ts$/ }, async ({ path }) => ({
                contents: await readFile(process.env.SCOUTOPS_INTAKE_SERVICE_SOURCE, "utf8"),
                loader: "ts",
                resolveDir: dirname(path),
              }));
            },
          },
        ]
      : [],
  });
  const code = b.outputFiles[0].text.replace(
    /from "(@scoutops\/[^\"]+)"/g,
    (_, s) => "from " + JSON.stringify(import.meta.resolve(s)),
  );
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}
const { CollectionIntakeService } = await load("apps/api/src/collection-intake-service.ts");
const { registerCollectionIntakeRoutes } = await load("apps/api/src/collection-intake-routes.ts");
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const resume = {
  operation_id: id(2),
  previous_schedules: [{ id: id(3), account_id: id(1) }],
  previous_rules: [{ id: id(4), account_id: id(1), paused_version: 7 }],
};
const context = {
  actorId: id(1),
  requestId: "test",
  traceId: "test",
  idempotencyKey: "stable-key",
};
const body = {
  enabled: true,
  reason: "管理员开启采集",
  resume_operation_id: id(2),
  intake_scope: "all",
};
function fixture({
  changedSchedule = false,
  changedRule = false,
  auditFailure = false,
  noReceipt = false,
  activeTasks = 0,
  sourceReady = true,
  nativeMode = true,
  ruleMarket = "US",
  foreignReceipt = false,
  noPrimarySchedule = false,
} = {}) {
  const restore = structuredClone(resume);
  if (noPrimarySchedule) restore.previous_schedules = [];
  if (foreignReceipt) {
    restore.previous_schedules.unshift({ id: id(5), account_id: id(6) });
    restore.previous_rules.unshift({ id: id(7), account_id: id(6), paused_version: 2 });
  }
  let state = { schedules: 0, rules: 0, audits: 0 },
    saved,
    prior;
  const sql = [],
    parameters = [];
  let intakeScope = "all";
  const c = {
    release() {},
    destroy() {},
    async beginTransaction() {
      saved = { ...state };
    },
    async commit() {},
    async rollback() {
      if (saved) state = { ...saved };
    },
    async query(q, p = []) {
      sql.push(q);
      if (q.startsWith("SHOW COLUMNS FROM collection_tasks"))
        return [
          (nativeMode ? ["account_id"] : ["organization_id", "workspace_id"]).map((Field) => ({
            Field,
          })),
        ];
      parameters.push(p);
      if (q.startsWith("SELECT COUNT(*) n FROM automatic_source_schedules")) return [[{ n: 0 }]];
      if (q.startsWith("SELECT COUNT(*) n FROM collection_tasks")) return [[{ n: activeTasks }]];
      if (q.startsWith("SELECT p.id,p.markets_json FROM providers"))
        return [sourceReady ? [{ id: id(9), markets_json: ["US"] }] : []];
      if (q.includes("GET_LOCK")) return [[{ acquired: 1 }]];
      if (q.includes("RELEASE_LOCK")) return [[{ released: 1 }]];
      if (q === "START TRANSACTION READ ONLY") return [[]];
      if (q.includes("primary_account_id")) return [[{ primary_account_id: id(1) }]];
      if (
        q.startsWith("SELECT actor_id,action,metadata") ||
        q.startsWith("SELECT metadata,actor_id,action")
      )
        return [prior ? [prior] : []];
      if (q.startsWith("SELECT id,metadata FROM platform_audit_events")) {
        assert.match(q, /JSON_LENGTH\(metadata,'\$\.previous_schedules'\)>0/);
        return [noReceipt ? [] : [{ id: id(2), metadata: restore }]];
      }
      if (q.startsWith("SELECT (SELECT COUNT"))
        return [
          [
            {
              enabled_schedules: state.schedules,
              enabled_rules: state.rules,
              waiting_tasks: 0,
              intake_scopes: state.schedules ? intakeScope : null,
            },
          ],
        ];
      if (q.startsWith("SELECT id FROM users")) return [[{ id: id(1) }]];
      if (q.startsWith("SELECT s.id"))
        return [changedSchedule || p[1] !== id(1) ? [] : [{ id: id(3) }]];
      if (q.startsWith("SELECT r.id"))
        return [changedRule || p[1] !== id(1) ? [] : [{ id: id(4), market: ruleMarket }]];
      if (q.startsWith("UPDATE automatic_source")) {
        assert.equal(p.at(-1), id(1), "a foreign or disabled owner must never be updated");
        state.schedules++;
        intakeScope = p[0];
        return [{ affectedRows: 1 }];
      }
      if (q.startsWith("UPDATE trend_monitoring")) {
        assert.equal(p.at(-2), id(1), "rule ownership is immutable");
        state.rules++;
        assert.equal(p.at(-1), 7);
        return [{ affectedRows: 1 }];
      }
      if (q.includes("GET_LOCK") || q.includes("RELEASE_LOCK")) throw Error("unreachable");
      if (q.startsWith("INSERT INTO platform_audit_events")) {
        if (auditFailure) throw Error("owned_audit_failure");
        state.audits++;
        prior = {
          actor_id: id(1),
          action: "platform.collection.automatic_enabled",
          metadata: JSON.parse(p[5]),
        };
        return [{ affectedRows: 1 }];
      }
      throw Error("unexpected SQL:" + q);
    },
  };
  return {
    service: new CollectionIntakeService({ getConnection: async () => c }),
    sql,
    state: () => state,
    parameters,
    scope: () => intakeScope,
    originalReceipt: restore,
  };
}

if (process.argv.includes("--observe-primary-account-restore")) {
  const f = fixture({ foreignReceipt: true });
  let result;
  try {
    const receipt = await f.service.update(
      {
        ...body,
        intake_scope: "amazon_product",
        resume_account_scope: "primary_account",
        resume_account_id: id(1),
      },
      context,
    );
    result = {
      status: "enabled",
      schedules: receipt.enabled_schedules,
      rules: receipt.resumed_rules,
      skipped_schedules: receipt.skipped_schedules,
      skipped_rules: receipt.skipped_rules,
    };
  } catch (error) {
    result = { status: "blocked", code: error.code };
  }
  console.log(JSON.stringify({ ...result, writes: f.state() }));
  process.exit(0);
}

test("primary-account selection skips disabled owners while keeping the exact original receipt", async () => {
  const f = fixture({ foreignReceipt: true });
  const original = structuredClone(f.originalReceipt);
  const state = await f.service.read();
  assert.equal(state.restorable_schedules, 2);
  assert.deepEqual(state.primary_account_restore, {
    account_id: id(1),
    available: true,
    schedules: 1,
    rules: 1,
    skipped_schedules: 1,
    skipped_rules: 1,
  });
  const intent = {
    ...body,
    intake_scope: "amazon_product",
    resume_account_scope: "primary_account",
    resume_account_id: id(1),
  };
  const receipt = await f.service.update(intent, context);
  assert.equal(receipt.enabled_schedules, 1);
  assert.equal(receipt.resumed_rules, 1);
  assert.equal(receipt.skipped_schedules, 1);
  assert.equal(receipt.skipped_rules, 1);
  assert.equal(receipt.resumed_account_id, id(1));
  assert.equal(receipt.source_operation_id, original.operation_id);
  assert.deepEqual(f.originalReceipt, original);
  assert.equal((await f.service.update(intent, context)).replayed, true);
  await assert.rejects(
    f.service.update(
      { ...intent, resume_account_scope: "original", resume_account_id: undefined },
      context,
    ),
    (error) => error.code === "collection_intake_idempotency_conflict",
  );
  assert.deepEqual(f.state(), { schedules: 1, rules: 1, audits: 1 });
  assert.equal(
    f.sql.some((q) =>
      /UPDATE users|UPDATE account_owned_records|DELETE|INSERT INTO collection_tasks|ALTER/i.test(
        q,
      ),
    ),
    false,
  );
});

test("original scope still rejects disabled owners; primary scope with no original primary schedule writes nothing", async () => {
  const exact = fixture({ foreignReceipt: true });
  await assert.rejects(
    exact.service.update(body, context),
    (error) => error.code === "collection_intake_schedule_changed",
  );
  assert.deepEqual(exact.state(), { schedules: 0, rules: 0, audits: 0 });
  const missing = fixture({ foreignReceipt: true, noPrimarySchedule: true });
  await assert.rejects(
    missing.service.update(
      { ...body, resume_account_scope: "primary_account", resume_account_id: id(1) },
      context,
    ),
    (error) => error.code === "collection_intake_primary_schedule_missing",
  );
  assert.deepEqual(missing.state(), { schedules: 0, rules: 0, audits: 0 });
});

for (const options of [
  { changedSchedule: true },
  { changedRule: true },
  { auditFailure: true },
  { sourceReady: false },
  { nativeMode: false },
  { activeTasks: 1 },
])
  test(
    "primary-account selection retains every existing gate " + JSON.stringify(options),
    async () => {
      const f = fixture({ ...options, foreignReceipt: true });
      await assert.rejects(
        f.service.update(
          {
            ...body,
            intake_scope: "amazon_product",
            resume_account_scope: "primary_account",
            resume_account_id: id(1),
          },
          context,
        ),
      );
      assert.deepEqual(f.state(), { schedules: 0, rules: 0, audits: 0 });
    },
  );

test("primary-account drift and malformed selection cannot target another account", async () => {
  const f = fixture({ foreignReceipt: true });
  await assert.rejects(
    f.service.update(
      { ...body, resume_account_scope: "primary_account", resume_account_id: id(6) },
      context,
    ),
    (error) => error.code === "collection_intake_primary_account_changed",
  );
  for (const input of [
    { ...body, resume_account_scope: "primary_account" },
    { ...body, resume_account_scope: "other" },
    { ...body, resume_account_id: id(1) },
    {
      enabled: false,
      reason: "管理员关闭采集",
      resume_account_scope: "primary_account",
      resume_account_id: id(1),
    },
  ])
    await assert.rejects(
      f.service.update(input, context),
      (error) => error.code === "collection_intake_scope_invalid",
    );
  assert.deepEqual(f.state(), { schedules: 0, rules: 0, audits: 0 });
});
test("enable restores only audited schedules and exact paused rule versions, never creates or replays tasks", async () => {
  const f = fixture();
  const r = await f.service.update(body, context);
  assert.equal(r.automatic_enabled, true);
  assert.deepEqual(f.state(), { schedules: 1, rules: 1, audits: 1 });
  assert.equal(
    f.sql.some((s) => /INSERT INTO collection|DELETE |ALTER |DROP |UPDATE providers/i.test(s)),
    false,
  );
  assert.ok(f.sql.some((s) => s.includes("FOR UPDATE")));
  assert.equal(r.replayed_tasks, 0);
});
test("repeated empty shutdown receipt cannot mask original restore set", async () => {
  const f = fixture();
  const r = await f.service.read();
  assert.equal(r.resume_operation_id, id(2));
  assert.equal(r.restorable_rules, 1);
});
for (const opts of [
  { changedSchedule: true },
  { changedRule: true },
  { noReceipt: true },
  { auditFailure: true },
])
  test("restore fails atomically " + JSON.stringify(opts), async () => {
    const f = fixture(opts);
    await assert.rejects(f.service.update(body, context));
    assert.deepEqual(f.state(), { schedules: 0, rules: 0, audits: 0 });
  });
test("same key replays receipt; changing desired state or reason with same key is refused", async () => {
  const f = fixture();
  await f.service.update(body, context);
  assert.equal((await f.service.update(body, context)).replayed, true);
  await assert.rejects(
    f.service.update({ ...body, reason: "另一个原因" }, context),
    (e) => e.code === "collection_intake_idempotency_conflict",
  );
  await assert.rejects(
    f.service.update({ enabled: false, reason: body.reason }, context),
    (e) => e.code === "collection_intake_idempotency_conflict",
  );
  assert.equal(f.state().audits, 1);
});

test("restore conflicts explain the protected boundary instead of suggesting endless refresh", async () => {
  for (const [options, code, hint] of [
    [{ changedSchedule: true }, "collection_intake_schedule_changed", /所属账号已停用/],
    [{ changedRule: true }, "collection_intake_rule_changed", /暂停版本或关键词/],
  ]) {
    const f = fixture(options);
    await assert.rejects(f.service.update(body, context), (error) => {
      assert.equal(error.code, code);
      assert.match(error.actionHint, hint);
      assert.doesNotMatch(error.actionHint, /^刷新自动采集状态/);
      return true;
    });
    assert.deepEqual(f.state(), { schedules: 0, rules: 0, audits: 0 });
  }
});
async function routeFixture({ deny = false, rehearsal = false } = {}) {
  const writes = [],
    caps = [];
  const app = Fastify();
  app.setErrorHandler((e, r, reply) =>
    reply.code(e.statusCode || 500).send({ error: { code: e.code || e.message } }),
  );
  registerCollectionIntakeRoutes(app, {
    secureCookie: false,
    webOrigin: "http://localhost",
    accountReadRehearsal: rehearsal,
    auth: { authenticate: async () => ({ user: { id: id(1) } }) },
    authorization: {
      authorize: async (c) => {
        caps.push(c.capability);
        if (deny) {
          const e = new Error("denied");
          e.statusCode = 403;
          throw e;
        }
      },
    },
    service: {
      read: async () => ({ automatic_enabled: false }),
      update: async (b, c) => {
        writes.push({ b, c });
        return { automatic_enabled: b.enabled };
      },
    },
  });
  await app.ready();
  const inject = app.inject.bind(app);
  app.inject = (o) =>
    inject({ ...o, headers: { cookie: "scoutops_session=fixture", ...o.headers } });
  return { app, writes, caps };
}

test("route pins an explicit primary-account target and rejects unsupported combinations", async () => {
  const f = await routeFixture();
  const headers = { origin: "http://localhost", "idempotency-key": "primary-target" };
  const intent = { ...body, resume_account_scope: "primary_account", resume_account_id: id(1) };
  try {
    for (const payload of [
      { ...intent, resume_account_id: undefined },
      { ...intent, resume_account_id: "not-a-uuid" },
      { ...intent, resume_account_scope: "any-account" },
      { ...intent, resume_account_scope: "original" },
      {
        enabled: false,
        reason: "关闭自动采集",
        resume_account_scope: "primary_account",
        resume_account_id: id(1),
      },
    ])
      assert.equal(
        (
          await f.app.inject({
            method: "POST",
            url: "/api/v1/platform/collection-intake",
            headers,
            payload,
          })
        ).statusCode,
        400,
      );
    assert.equal(f.writes.length, 0);
    const result = await f.app.inject({
      method: "POST",
      url: "/api/v1/platform/collection-intake",
      headers,
      payload: intent,
    });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(f.writes[0].b, intent);
  } finally {
    await f.app.close();
  }
});
test("routes require superadmin, exact origin, valid body and idempotency before touching data", async () => {
  const f = await routeFixture();
  try {
    const get = await f.app.inject({ url: "/api/v1/platform/collection-intake" });
    assert.equal(get.statusCode, 200);
    assert.match(get.headers["cache-control"], /no-store/);
    const url = "/api/v1/platform/collection-intake";
    for (const [payload, headers, code] of [
      [body, {}, 403],
      [body, { origin: "http://localhost" }, 400],
      [
        { enabled: true, reason: "开启" },
        { origin: "http://localhost", "idempotency-key": "key" },
        400,
      ],
      [{ ...body, enabled: "true" }, { origin: "http://localhost", "idempotency-key": "key" }, 400],
    ]) {
      assert.equal(
        (await f.app.inject({ method: "POST", url, payload, headers })).statusCode,
        code,
      );
    }
    assert.equal(f.writes.length, 0);
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url,
          payload: body,
          headers: { origin: "http://localhost", "idempotency-key": "key" },
        })
      ).statusCode,
      200,
    );
    assert.deepEqual(f.caps, ["platform:superadmin", "platform:superadmin", "platform:superadmin"]);
    assert.equal(f.writes.length, 1);
  } finally {
    await f.app.close();
  }
});
for (const opts of [{ deny: true }, { rehearsal: true }])
  test("unauthorized and rehearsal writes fail closed " + JSON.stringify(opts), async () => {
    const f = await routeFixture(opts);
    try {
      const r = await f.app.inject({
        method: "POST",
        url: "/api/v1/platform/collection-intake",
        payload: body,
        headers: { origin: "http://localhost", "idempotency-key": "key" },
      });
      assert.equal(r.statusCode, 403);
      assert.equal(f.writes.length, 0);
    } finally {
      await f.app.close();
    }
  });

test("Amazon-only enable is scoped, audited and creates no task or provider write", async () => {
  const f = fixture();
  const result = await f.service.update({ ...body, intake_scope: "amazon_product" }, context);
  assert.equal(result.intake_scope, "amazon_product");
  assert.equal(f.scope(), "amazon_product");
  assert.equal((await f.service.read()).intake_scope, "amazon_product");
  assert.equal(result.replayed_tasks, 0);
  assert.equal(result.recovered_sources, 0);
  assert.ok(f.sql.some((s) => s.includes("JSON_LENGTH(r.include_keywords_json)>0")));
  assert.ok(!f.sql.some((s) => /^(INSERT INTO collection|UPDATE providers|DELETE|ALTER)/.test(s)));
  await assert.rejects(
    f.service.update(body, context),
    (e) => e.code === "collection_intake_idempotency_conflict",
  );
});
for (const options of [
  { activeTasks: 1 },
  { sourceReady: false },
  { nativeMode: false },
  { ruleMarket: "CN" },
])
  test("Amazon-only preflight rejects safely " + JSON.stringify(options), async () => {
    const f = fixture(options);
    await assert.rejects(f.service.update({ ...body, intake_scope: "amazon_product" }, context));
    assert.deepEqual(f.state(), { schedules: 0, rules: 0, audits: 0 });
  });
test("enable never silently interprets a missing scope as all sources", async () => {
  const f = fixture();
  const { intake_scope, ...missing } = body;
  await assert.rejects(
    f.service.update(missing, context),
    (e) => e.code === "collection_intake_scope_invalid",
  );
  assert.equal(f.sql.length, 0);
});
