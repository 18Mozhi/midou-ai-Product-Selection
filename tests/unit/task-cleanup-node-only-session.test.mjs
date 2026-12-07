import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildTaskProvenancePlan } from "../../scripts/lib/collection-task-provenance-plan.mjs";

const entry = resolve("scripts/serve-task-cleanup-node-only.mjs");
const adapter =
  "data:text/javascript;base64," +
  Buffer.from(
    `
export const readTaskCleanupNodeBoundary=async db=>{db.probes.push(db);return structuredClone(db.observed);};
export const compileAccountRetirementProduction=async()=>({plan:{approved:true}});
export const verifyInstalledAccountRuntime=async(db,plan,count)=>{db.receipts++;if(!plan.approved||count!=='20440')throw Error('receipt mismatch');};
export const verifyAccountRuntimeOwnership=async(db,run,{assertWritersStopped})=>{await assertWritersStopped();db.ownershipChecks=(db.ownershipChecks??0)+1;if(run!=='00000000-0000-4000-8000-000000000002')throw Error('run mismatch');return {status:db.failOwnership?'blocked':'runtime_ownership_verified'};};
export const runTaskCompatibility=async(db,opts)=>{await opts.assertWritersStopped();db.actions.push(opts.mode??'verify');if(db.failApply&&opts.mode==='apply')throw Error(typeof db.failApply==='string'?db.failApply:'uncertain DDL');return {status:opts.mode==='apply'?'compatibility_verified':'verified_pristine_only'};};
export const assertTaskHistoryCompatibilityInstalled=async db=>{db.schemas++;};
export const runCollectionTaskHistoryPurge=async(db,opts)=>{await opts.assertWritersStopped();db.actions.push(opts.mode??'retained');if(opts.mode==='purge'){db.purged=true;return {verification:{status:'matched',execution_tables_empty:9},after:{digest:db.digest,remaining:0}};}return {status:'verified_only',snapshot:{digest:db.digest,remaining:db.purged?(db.regrown?1:0):5}};};
export const verifyTaskCleanupResult=(a,b)=>{if(a.digest!==b.digest)throw Error('retained changed');if(b.remaining!==0)throw Error('execution rows remain');};
export const compareTaskCleanupPreservation=(a,b)=>{if(a.digest!==b.digest)throw Error('retained changed');};
`,
  ).toString("base64");
const substituted = new Set([
  "./task-cleanup-node-only-probe.mjs",
  "./plan-account-retirement-production.mjs",
  "./serve-account-production-evidence-suffix.mjs",
  "./lib/account-runtime-ownership.mjs",
  "./lib/task-compatibility-runner.mjs",
  "./lib/collection-task-history-purge.mjs",
  "./lib/task-cleanup-preservation.mjs",
]);
const source = (await readFile(process.env.SCOUTOPS_TASK_SESSION_SOURCE || entry, "utf8")).replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, rel) =>
    "from " +
    JSON.stringify(substituted.has(rel) ? adapter : new URL(rel, pathToFileURL(entry)).href),
);
const {
  serveTaskCleanupSession,
  assertTaskCleanupStoppedBoundary,
  taskCleanupInternalMode,
  taskRebaseSessionOptions,
} = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const pristineSchema = JSON.parse(
  await readFile("tests/fixtures/collection-task-provenance-schema.json", "utf8"),
);
const names = [
  "__init__.py",
  "__main__.py",
  "completion_receipts.py",
  "config.py",
  "execution_runner.py",
  "lease_client.py",
  "main_loop.py",
  "playwright_bridge.py",
  "public_http.py",
  "runtime_client.py",
  "runtime_transport.py",
];
function fixture() {
  const options = {
    pristineSchema,
    expectedSchemaSha256: buildTaskProvenancePlan(pristineSchema).schema_sha256,
    accountPlanSha: "a".repeat(64),
    sealedRecords: "20440",
    pythonHashes: Object.fromEntries(names.map((n) => [n, "b".repeat(64)])),
    identity: {
      python_identity: { pid: 99, start_ticks: 100 },
      pause_owner: "00000000-0000-4000-8000-000000000001",
    },
  };
  const db = {
    queries: [],
    probes: [],
    actions: [],
    receipts: 0,
    schemas: 0,
    digest: "same",
    observed: {
      root: "/www/wwwroot/ai选品",
      observed_at: new Date().toISOString(),
      python_identity: structuredClone(options.identity.python_identity),
      pause_owner: options.identity.pause_owner,
      python_source_hashes: options.pythonHashes,
      python_api_loopback_4101: true,
      python_count: 1,
      python_thread_count: 1,
      node_listener: false,
      python_descendants: 0,
      unclassified_project_processes: 0,
      spool_pending_files: 0,
      spool_quarantine_files: 0,
      spool_temporary_files: 0,
      node_count: 0,
      worker_count: 0,
      db_connections: { node: 0, worker: 0, python: 0, unattributed: 0 },
      intake: {
        schedules: 0,
        rules: 0,
        waiting: 0,
        in_flight: 0,
        browser_leased: 0,
        scheduler_leases: 0,
        profile_leases: 0,
      },
    },
    async query(sql, args) {
      this.queries.push({ sql, args });
      if (sql.startsWith("SELECT DATABASE()"))
        return [
          [{ db: "product_scout", version: "5.7.44", authenticated_as: "product_scout@localhost" }],
        ];
      if (sql.includes("GET_LOCK(")) return [[{ acquired: 1 }]];
      if (sql.includes("IS_USED_LOCK("))
        return [[{ locked: 1, other_sessions: this.otherSessions ?? 0 }]];
      if (sql.includes("RELEASE_LOCK(")) return [[{ released: 1 }]];
      if (sql.startsWith("SELECT source_run_id FROM account_ownership_cutover"))
        return [[{ source_run_id: "00000000-0000-4000-8000-000000000002" }]];
      throw Error("unexpected SQL");
    },
  };
  return { db, options, sent: [] };
}
async function* commands(...actions) {
  for (const action of actions) yield { action };
}
const serve = (f, stream, policy) =>
  serveTaskCleanupSession(f.db, stream, (x) => f.sent.push(x), f.options, policy);

if (process.argv.includes("--observe-purged-runtime")) {
  const available =
    taskCleanupInternalMode([
      "node",
      "entry",
      "--internal-approved-purged-runtime-stdio",
      "build",
      "cleanup",
      "runtime",
    ]) === "purgedRuntime";
  const f = fixture();
  f.db.purged = true;
  if (available)
    await serve(
      f,
      commands("verify_purged_runtime", "begin_install", "verify_retained", "release"),
      {
        applyCompatibility: false,
        purgeHistory: false,
        runtimeInstall: true,
        audit: async () => {},
        attachPurgedRuntimeVerifier: async () => ({
          checkAuthorization: async () => {},
          checkDefinitions: async () => {},
          verify: async () => ({
            status: "purged_runtime_state_verified",
            executed_statements: 0,
            executed_dml: 0,
            execution_tables_empty: 9,
            can_delete: false,
            snapshot: { digest: f.db.digest, remaining: 0 },
          }),
        }),
      },
    );
  console.log(
    JSON.stringify({
      scope: "local_purged_runtime_session_model",
      available,
      actions: f.db.actions,
      ddl: f.db.queries.filter((q) => /^(ALTER|CREATE|DROP)/.test(q.sql)).length,
      dml: f.db.queries.filter((q) => /^(DELETE|UPDATE|INSERT)/.test(q.sql)).length,
      can_publish: false,
    }),
  );
  process.exit(0);
}
if (process.argv.includes("--observe-completed")) {
  const available =
    taskCleanupInternalMode([
      "node",
      "entry",
      "--internal-approved-completed-stdio",
      "build",
      "cleanup",
      "post",
    ]) === "completed";
  const f = fixture();
  if (available)
    await serve(
      f,
      commands(
        "verify_completed_compatibility",
        "verify_retained",
        "purge",
        "begin_install",
        "verify_retained",
        "release",
      ),
      {
        applyCompatibility: false,
        purgeHistory: true,
        audit: async () => {},
        attachCompletedVerifier: async () => ({
          verify: async () => ({
            status: "completed_compatibility_verified",
            executed_statements: 0,
            completed_statements: 91,
            original_terminal_kind: "interrupted",
            uncertain_step: null,
            can_purge: false,
          }),
          checkDefinitions: async () => {},
        }),
      },
    );
  console.log(
    JSON.stringify({
      scope: "local_session_model",
      completed_route: available,
      actions: f.db.actions,
      statement_executions: 0,
      production_actions: false,
      can_publish: false,
    }),
  );
  process.exit(0);
}
if (process.argv.includes("--observe")) {
  if (typeof taskCleanupInternalMode !== "function")
    console.log(
      JSON.stringify({ scope: "local_session_model", capability: "rebase_route_unavailable" }),
    );
  else {
    const f = fixture();
    await serve(
      f,
      commands(
        "rebase_compatibility",
        "verify_retained",
        "purge",
        "begin_install",
        "verify_retained",
        "release",
      ),
      {
        applyCompatibility: true,
        purgeHistory: true,
        audit: async () => {},
        rebaseCompatibility: async (db) => {
          db.actions.push("rebase");
          return {
            status: "rebase_compatibility_verified",
            executed_statements: 91,
            original_uncertain_execution: "unknown",
            can_purge: false,
          };
        },
      },
    );
    console.log(
      JSON.stringify({
        scope: "local_session_model",
        capability: "rebase_then_cleanup_install",
        actions: f.db.actions,
        released: f.sent.at(-1).status === "released",
      }),
    );
  }
  process.exit(0);
}
test("unexplained runtime ownership blocks before fenced handshake, DDL or purge", async () => {
  const f = fixture();
  f.db.failOwnership = true;
  await assert.rejects(
    serve(f, commands("verify_pristine", "apply_compatibility")),
    /runtime_ownership_unverified/,
  );
  assert.equal(f.db.ownershipChecks, 1);
  assert.deepEqual(f.db.actions, []);
  assert.deepEqual(f.sent, []);
  assert.ok(f.db.queries.some((q) => q.sql.includes("RELEASE_LOCK(")));
});

test("same held connection verifies pristine state and releases original production lock", async () => {
  const f = fixture();
  await serve(f, commands("verify_pristine", "release"));
  assert.deepEqual(
    f.sent.map((x) => x.status),
    ["fenced", "pristine_verified", "released"],
  );
  assert.ok(f.db.probes.length >= 3);
  assert.ok(f.db.probes.every((x) => x === f.db));
  assert.equal(f.db.queries.filter((x) => x.sql.includes("GET_LOCK(")).length, 1);
  assert.equal(f.db.queries.filter((x) => x.sql.includes("RELEASE_LOCK(")).length, 1);
  assert.deepEqual(f.db.actions, ["verify"]);
});
test("loaded binding cannot enable mutation; no policy defaults to verify only", async () => {
  const f = fixture();
  f.options.applyCompatibility = true;
  await assert.rejects(
    serve(f, commands("verify_pristine", "apply_compatibility")),
    /transition_denied/,
  );
  assert.deepEqual(f.db.actions, ["verify"]);
});
test("internal explicit audited policy connects compatibility, retained checks, purge and install fence", async () => {
  const f = fixture(),
    audit = [];
  await serve(
    f,
    commands(
      "verify_pristine",
      "apply_compatibility",
      "verify_retained",
      "purge",
      "begin_install",
      "assert_fence",
      "verify_retained",
      "release",
    ),
    {
      applyCompatibility: true,
      purgeHistory: true,
      audit: async (x) => audit.push(x),
      journal: {},
    },
  );
  assert.deepEqual(f.db.actions, ["verify", "apply", "verify", "purge", "verify_after_purge"]);
  assert.deepEqual(
    audit.map((x) => x.phase),
    [
      "compatibility_intent",
      "compatibility_verified",
      "purge_intent",
      "purged",
      "node_install_intent",
      "runtime_preservation_verified",
      "session_verified",
    ],
  );
  assert.ok(f.db.schemas > 0);
  assert.ok(f.db.receipts > 0);
});
test("uncertain compatibility failure is not replayed and does not send success", async () => {
  const f = fixture();
  f.db.failApply = true;
  await assert.rejects(
    serve(f, commands("verify_pristine", "apply_compatibility", "apply_compatibility"), {
      applyCompatibility: true,
      audit: async () => {},
      journal: {},
    }),
    /uncertain DDL/,
  );
  assert.deepEqual(f.db.actions, ["verify", "apply"]);
  assert.ok(!f.sent.some((x) => x.status === "compatibility_verified"));
  assert.ok(f.db.queries.at(-1).sql.includes("RELEASE_LOCK("));
});
test("install fence requires a subsequent retained-data readback before release", async () => {
  const f = fixture();
  await assert.rejects(
    serve(f, commands("verify_retained", "assert_fence", "release")),
    /final_readback_required/,
  );
  assert.ok(!f.sent.some((x) => x.status === "released"));
});
test("live boundary drift, pending callbacks and unknown sessions are rejected", async () => {
  for (const mutate of [
    (v) => v.python_identity.pid++,
    (v) => (v.pause_owner = null),
    (v) => (v.python_source_hashes = {}),
    (v) => v.spool_pending_files++,
    (v) => v.node_count++,
    (v) => v.python_thread_count++,
    (v) => (v.node_listener = true),
    (v) => v.db_connections.unattributed++,
    (v) => v.intake.waiting++,
    (v) => (v.observed_at = "2000-01-01T00:00:00Z"),
  ]) {
    const f = fixture();
    mutate(f.db.observed);
    assert.throws(
      () => assertTaskCleanupStoppedBoundary(f.db.observed, f.options),
      /task_cleanup_session_/,
    );
    await assert.rejects(serve(f, commands("verify_pristine")), /task_cleanup_session_/);
    assert.deepEqual(f.db.actions, []);
  }
  const f = fixture();
  f.db.otherSessions = 1;
  await assert.rejects(serve(f, commands("verify_pristine")), /fence_lost/);
});
test("unexpected EOF releases lock but never emits completion", async () => {
  const f = fixture();
  await assert.rejects(serve(f, commands("verify_pristine")), /transport_closed/);
  assert.ok(!f.sent.some((x) => x.status === "released"));
});
test("approved full operation cannot report success after compatibility alone", async () => {
  const f = fixture();
  await assert.rejects(
    serve(f, commands("verify_pristine", "apply_compatibility", "verify_retained", "release"), {
      applyCompatibility: true,
      purgeHistory: true,
      audit: async () => {},
      journal: {},
    }),
    /operation_incomplete/,
  );
  assert.ok(!f.sent.some((x) => x.status === "released"));
});
test("final verification rejects execution rows growing back after a verified purge", async () => {
  const f = fixture();
  async function* stream() {
    yield* commands(
      "verify_pristine",
      "apply_compatibility",
      "verify_retained",
      "purge",
      "begin_install",
    );
    f.db.regrown = true;
    yield* commands("verify_retained", "release");
  }
  await assert.rejects(
    serve(f, stream(), {
      applyCompatibility: true,
      purgeHistory: true,
      audit: async () => {},
      journal: {},
    }),
    /execution rows remain/,
  );
  assert.ok(!f.sent.some((x) => x.status === "released"));
});
test("secondary lock-release failure does not mask unknown commit or cause replay", async () => {
  const f = fixture(),
    query = f.db.query.bind(f.db);
  f.db.failApply = "cleanup_commit_outcome_unknown_do_not_retry";
  f.db.query = (sql, args) => {
    if (sql.includes("RELEASE_LOCK(")) throw Error("secondary connection lost");
    return query(sql, args);
  };
  await assert.rejects(
    serve(f, commands("verify_pristine", "apply_compatibility"), {
      applyCompatibility: true,
      audit: async () => {},
      journal: {},
    }),
    /cleanup_commit_outcome_unknown_do_not_retry/,
  );
  assert.deepEqual(f.db.actions, ["verify", "apply"]);
});

test("rebase mode selected only by exact CLI shape, before loaded fields", () => {
  for (const [args, expected] of [
    [
      [
        "node",
        "entry",
        "--internal-approved-dba-rebase-stdio",
        "build",
        "cleanup",
        "rebase",
        "dba",
      ],
      "dbaRebase",
    ],
    [
      [
        "node",
        "entry",
        "--internal-check-dba-rebase-approval",
        "build",
        "cleanup",
        "rebase",
        "dba",
      ],
      "dbaRebaseCheck",
    ],
    [["node", "entry", "--internal-approved-dba-rebase-stdio", "build", "cleanup", "rebase"], null],
    [
      ["node", "entry", "--internal-check-rebase-approval", "build", "cleanup", "rebase", "dba"],
      null,
    ],
    [["node", "entry", "--internal-approved-rebase-stdio", "build", "cleanup", "rebase"], "rebase"],
    [
      ["node", "entry", "--internal-check-rebase-approval", "build", "cleanup", "rebase"],
      "rebaseCheck",
    ],
    [["node", "entry", "--internal-approved-rebase-stdio", "build", "cleanup"], null],
    [["node", "entry", "--internal-approved-mutation-stdio", "build", "cleanup", "rebase"], null],
    [["node", "entry", "--internal-verify-stdio"], "verify"],
  ])
    assert.equal(taskCleanupInternalMode(args), expected);
  const f = fixture();
  f.options.rebaseOptions = {
    expectedRuntimeJournalSha256: "b".repeat(64),
    expectedReplacementForwardSha256: "c".repeat(64),
    expectedBeforeDefinitionsSha256: "d".repeat(64),
    expectedAfterDefinitionsSha256: "e".repeat(64),
    reconciliationInput: { fixture: true },
  };
  const opts = taskRebaseSessionOptions(f.options, "f".repeat(40), "a".repeat(64));
  assert.equal(opts.buildSha, "f".repeat(40));
  assert.equal(opts.evidenceRoot, "/www/wwwroot/ai选品/runtime/evidence");
  f.options.rebaseOptions.buildSha = "payload override";
  assert.throws(
    () => taskRebaseSessionOptions(f.options, "f".repeat(40), "a".repeat(64)),
    /rebase_binding_invalid/,
  );
});
test("audited rebase then retained/purge/install/readback uses one held connection", async () => {
  const f = fixture(),
    audit = [];
  let calls = 0;
  await serve(
    f,
    commands(
      "rebase_compatibility",
      "verify_retained",
      "purge",
      "begin_install",
      "assert_fence",
      "verify_retained",
      "release",
    ),
    {
      applyCompatibility: true,
      purgeHistory: true,
      audit: async (x) => audit.push(x.phase),
      rebaseCompatibility: async (db) => {
        assert.equal(db, f.db);
        calls++;
        db.actions.push("rebase");
        return {
          status: "rebase_compatibility_verified",
          executed_statements: 91,
          original_uncertain_execution: "unknown",
          can_purge: false,
        };
      },
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(f.db.actions, ["rebase", "verify", "purge", "verify_after_purge"]);
  assert.deepEqual(audit, [
    "rebase_intent",
    "rebase_compatibility_verified",
    "purge_intent",
    "purged",
    "node_install_intent",
    "runtime_preservation_verified",
    "session_verified",
  ]);
  assert.ok(
    f.sent.some(
      (x) =>
        x.status === "compatibility_verified" && x.rebase === true && x.executed_statements === 91,
    ),
  );
});
test("loaded rebase field cannot enable route and rebase capability rejects old pristine route", async () => {
  const f = fixture();
  f.options.rebaseCompatibility = true;
  await assert.rejects(serve(f, commands("rebase_compatibility")), /transition_denied/);
  assert.deepEqual(f.db.actions, []);
  const g = fixture();
  await assert.rejects(
    serve(g, commands("verify_pristine"), {
      applyCompatibility: true,
      purgeHistory: true,
      audit: async () => {},
      rebaseCompatibility: async () => {
        throw Error("should not run");
      },
    }),
    /transition_denied/,
  );
  assert.deepEqual(g.db.actions, []);
});
test("uncertain rebase is called once and never reaches purge or install", async () => {
  const f = fixture();
  let calls = 0;
  await assert.rejects(
    serve(f, commands("rebase_compatibility", "rebase_compatibility", "purge"), {
      applyCompatibility: true,
      purgeHistory: true,
      audit: async () => {},
      rebaseCompatibility: async () => {
        calls++;
        throw Error("unknown rebase ack");
      },
    }),
    /unknown rebase ack/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(f.db.actions, []);
  assert.ok(!f.sent.some((x) => x.status === "compatibility_verified"));
});
for (const result of [
  {
    status: "rebase_compatibility_verified",
    executed_statements: 90,
    original_uncertain_execution: "unknown",
    can_purge: false,
  },
  {
    status: "rebase_compatibility_verified",
    executed_statements: 91,
    original_uncertain_execution: "verified",
    can_purge: false,
  },
  {
    status: "rebase_compatibility_verified",
    executed_statements: 91,
    original_uncertain_execution: "unknown",
    can_purge: true,
  },
])
  test("unverified rebase result cannot advance session: " + JSON.stringify(result), async () => {
    const f = fixture();
    await assert.rejects(
      serve(f, commands("rebase_compatibility", "verify_retained", "purge"), {
        applyCompatibility: true,
        purgeHistory: true,
        audit: async () => {},
        rebaseCompatibility: async () => result,
      }),
      /rebase_unverified/,
    );
    assert.deepEqual(f.db.actions, []);
  });

test("post-purge session chooses readback mode from actual purge state, never from a command body", async () => {
  const f = fixture();
  await serve(
    f,
    commands(
      "verify_pristine",
      "apply_compatibility",
      "verify_retained",
      "purge",
      "begin_install",
      "verify_retained",
      "release",
    ),
    {
      applyCompatibility: true,
      purgeHistory: true,
      audit: async () => {},
    },
  );
  assert.ok(f.db.actions.includes("verify_after_purge"));
  assert.equal(f.db.actions.filter((x) => x === "purge").length, 1);
});

test("explicit completed mode runs zero DDL, requires independent completed receipt before purge/install", async () => {
  const f = fixture();
  const trace = [];
  await serve(
    f,
    commands(
      "verify_completed_compatibility",
      "verify_retained",
      "purge",
      "begin_install",
      "assert_fence",
      "verify_retained",
      "release",
    ),
    {
      applyCompatibility: false,
      purgeHistory: true,
      audit: async (r) => trace.push(r.phase),
      attachCompletedVerifier: async (fence) => ({
        verify: async (db) => {
          assert.equal(db, f.db);
          await fence();
          return {
            status: "completed_compatibility_verified",
            executed_statements: 0,
            completed_statements: 91,
            original_terminal_kind: "interrupted",
            uncertain_step: null,
            can_purge: false,
          };
        },
        checkDefinitions: async () => trace.push("definitions"),
      }),
    },
  );
  assert.deepEqual(f.db.actions, ["verify", "purge", "verify_after_purge"]);
  assert.equal(f.sent[1].completed_postcheck, true);
  assert.equal(f.sent[1].executed_statements, 0);
  assert.ok(trace.includes("completed_postcheck_verified"));
  for (const action of [
    "verify_pristine",
    "apply_compatibility",
    "rebase_compatibility",
    "verify_retained",
    "purge",
    "begin_install",
  ]) {
    const other = fixture();
    await assert.rejects(
      serve(other, commands(action), {
        applyCompatibility: false,
        purgeHistory: true,
        audit: async () => {},
        attachCompletedVerifier: async () => ({
          verify: async () => {},
          checkDefinitions: async () => {},
        }),
      }),
    );
    assert.deepEqual(other.db.actions, []);
  }
});

test("completed CLI selected by exact arity only, and never grants legacy rebase", () => {
  assert.equal(
    taskCleanupInternalMode([
      "node",
      "entry",
      "--internal-approved-completed-stdio",
      "build",
      "cleanup",
      "post",
    ]),
    "completed",
  );
  assert.equal(
    taskCleanupInternalMode([
      "node",
      "entry",
      "--internal-check-completed-approval",
      "build",
      "cleanup",
      "post",
    ]),
    "completedCheck",
  );
  assert.equal(
    taskCleanupInternalMode([
      "node",
      "entry",
      "--internal-approved-completed-stdio",
      "build",
      "cleanup",
    ]),
    null,
  );
});

test("explicit acknowledged-purge runtime path cannot execute compatibility or delete", async () => {
  const f = fixture();
  f.db.failOwnership = true;
  f.db.purged = true;
  const policy = {
    applyCompatibility: false,
    purgeHistory: false,
    runtimeInstall: true,
    audit: async () => {},
    attachPurgedRuntimeVerifier: async () => ({
      checkAuthorization: async () => {},
      checkDefinitions: async () => {},
      verify: async () => ({
        status: "purged_runtime_state_verified",
        executed_statements: 0,
        executed_dml: 0,
        execution_tables_empty: 9,
        can_delete: false,
        snapshot: { digest: f.db.digest, remaining: 0 },
      }),
    }),
  };
  await serve(
    f,
    commands(
      "verify_purged_runtime",
      "begin_install",
      "assert_fence",
      "verify_retained",
      "release",
    ),
    policy,
  );
  assert.deepEqual(f.db.actions, ["verify_after_purge"]);
  assert.equal(f.db.ownershipChecks, undefined); // Original retained-byte proof replaces a checker whose task parents were intentionally deleted.
  assert.equal(f.sent[1].executed_dml, 0);
  assert.equal(f.sent.at(-1).status, "released");
  for (const action of [
    "verify_pristine",
    "apply_compatibility",
    "rebase_compatibility",
    "verify_retained",
    "purge",
    "begin_install",
  ]) {
    const other = fixture();
    other.db.purged = true;
    await assert.rejects(serve(other, commands(action), policy));
    assert.deepEqual(other.db.actions, []);
  }
});
