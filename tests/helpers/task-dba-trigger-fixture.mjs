// Synthetic identities/sessions/DDL only. No credential, network or business database.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { writeFile, readFile } from "node:fs/promises";
import { createTaskCompatibilityJournal } from "../../scripts/lib/task-compatibility-runner.mjs";
import { buildTaskProvenancePlan } from "../../scripts/lib/collection-task-provenance-plan.mjs";
import { createSequentialTaskDbaTriggerCoordinator } from "../../scripts/lib/task-dba-trigger-coordinator.mjs";

export const dbaHash = (v) =>
  createHash("sha256")
    .update(typeof v === "string" ? v : JSON.stringify(v))
    .digest("hex");
export async function taskDbaFixture({
  root,
  schema,
  buildSha = "b".repeat(40),
  businessDb,
  columns,
  apply,
  fault = {},
  dbaAccount = "scoutops_dba_fixture@localhost",
}) {
  const plan = buildTaskProvenancePlan(schema),
    triggerSteps = plan.forward_statements
      .map((sql, index) => ({ sql, index }))
      .filter((x) => x.sql.startsWith("CREATE TRIGGER "));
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
  const boundary = {
    coordinatorPid: process.ppid,
    identity: { python_identity: { pid: 123, start_ticks: 456 }, pause_owner: "synthetic-pause" },
    pythonHashes: Object.fromEntries(names.map((n) => [n, "a".repeat(64)])),
  };
  const cfg = {
    buildSha,
    identityReferenceSha256: "c".repeat(64),
    serverUuid: "11111111-1111-1111-1111-111111111111",
    businessAccount: "product_scout@localhost",
    dbaAccount,
    pristineSchema: schema,
    schemaSha256: plan.schema_sha256,
    forwardSha256: dbaHash(plan.forward_statements),
    boundary,
  };
  const prior = [
    Buffer.from('{"kind":"started","index":2}\n'),
    Buffer.from('{"kind":"interrupted","uncertain_step":5,"completed_steps":0}\n'),
  ];
  cfg.priorJournals = prior.map((raw, i) => ({
    path: join(root, "prior-" + i + ".jsonl"),
    sha256: createHash("sha256").update(raw).digest("hex"),
    uncertainIndex: [2, 5][i],
  }));
  for (let i = 0; i < 2; i++) await writeFile(cfg.priorJournals[i].path, prior[i], { flag: "wx" });
  const base = {
    db: "product_scout",
    version: "5.7.44",
    cid: 100,
    account: cfg.businessAccount,
    server_uuid: cfg.serverUuid,
    log_bin: 1,
    binlog_format: "ROW",
    trust_creators: 0,
    session_log_bin: 1,
    autocommit: 1,
    fk_checks: 1,
    sql_mode: "STRICT_TRANS_TABLES",
    charset: "utf8mb4",
    collation: "utf8mb4_general_ci",
  };
  const state = {
    open: false,
    connections: 0,
    ends: 0,
    executions: [],
    businessMutations: [],
    metadata: new Map(),
    authorizations: 0,
    events: [],
  };
  const db = businessDb ?? {},
    original = businessDb?.query.bind(businessDb);
  const info = () => ({
    ...base,
    cid: fault.businessCidChanged && state.executions.length ? 101 : 100,
    ...(fault.businessSuper ? {} : {}),
  });
  db.query = async (sql, args) => {
    if (sql.includes("@@server_uuid")) return [[info()]];
    if (sql === "SHOW GRANTS FOR CURRENT_USER")
      return [
        [
          {
            grant: fault.businessSuper
              ? "GRANT SUPER ON *.* TO fixture"
              : "GRANT ALL PRIVILEGES ON `product_scout`.* TO fixture",
          },
        ],
      ];
    if (sql.startsWith("SELECT TRIGGER_NAME name FROM"))
      return [
        fault.existing
          ? [{ name: args[0] }]
          : state.metadata.has(args[0])
            ? [{ name: args[0] }]
            : [],
      ];
    if (sql.startsWith("SELECT TRIGGER_NAME name,DEFINER"))
      return [[state.metadata.get(args[0])].filter(Boolean)];
    if (sql.startsWith("SELECT COLUMN_NAME name FROM"))
      return [
        fault.columns
          ? []
          : columns
            ? columns(args[0])
            : [
                ...new Set(
                  triggerSteps
                    .filter((s) => s.sql.includes(" ON `" + args[0] + "` "))
                    .flatMap((s) =>
                      [...s.sql.matchAll(/NEW\.`(historical_[a-z0-9_]+)`/g)].map((m) => m[1]),
                    ),
                ),
              ].map((name) => ({ name })),
      ];
    if (/^(ALTER|CREATE|UPDATE)/.test(sql)) state.businessMutations.push(sql);
    if (original) return original(sql, args);
    if (sql.includes("other_sessions"))
      return [[{ locked: 1, other_sessions: state.open ? 1 : 0 }]];
    throw Error("unexpected synthetic business query");
  };
  const journal = await createTaskCompatibilityJournal(
    join(root, "task-dba-trigger-" + buildSha + ".jsonl"),
  );
  const observation = () => ({
    root: "/www/wwwroot/ai选品",
    observed_at: new Date(Date.now() - (fault.stale ? 6000 : 0)).toISOString(),
    python_identity: boundary.identity.python_identity,
    pause_owner: boundary.identity.pause_owner,
    python_source_hashes: boundary.pythonHashes,
    python_api_loopback_4101: true,
    python_count: 1,
    python_thread_count: 1,
    node_listener: false,
    python_descendants: 0,
    unclassified_project_processes: 0,
    spool_pending_files: 0,
    spool_quarantine_files: 0,
    spool_temporary_files: 0,
    node_count: fault.writer ? 1 : 0,
    worker_count: 0,
    db_connections: { node: 0, worker: 0, python: 0, unattributed: 1 },
    intake: {
      schedules: 0,
      rules: 0,
      waiting: 0,
      in_flight: 0,
      browser_leased: 0,
      scheduler_leases: 0,
      profile_leases: 0,
    },
  });
  const admin = {
    async query(sql, args) {
      if (sql.includes("@@server_uuid"))
        return [
          [
            {
              ...base,
              cid: 200,
              account: fault.root ? "root@localhost" : cfg.dbaAccount,
              server_uuid: fault.server ? "22222222-2222-2222-2222-222222222222" : cfg.serverUuid,
              trust_creators: fault.trust ? 1 : 0,
              binlog_format: fault.binlogFormat ? "STATEMENT" : "ROW",
              sql_mode: fault.mode ? "ANSI" : base.sql_mode,
            },
          ],
        ];
      if (sql === "SHOW GRANTS FOR CURRENT_USER")
        return [
          [
            {
              grant: fault.privilege
                ? "GRANT ALL PRIVILEGES ON `product_scout`.* TO fixture"
                : "GRANT SUPER,PROCESS,TRIGGER ON *.* TO fixture",
            },
          ],
        ];
      if (sql.startsWith("SELECT IS_USED_LOCK")) return [[{ owner: fault.lock ? 999 : 100 }]];
      if (sql.includes("information_schema.PROCESSLIST"))
        return [
          [
            { id: 100, user: "product_scout", db: "product_scout" },
            { id: 200, user: cfg.dbaAccount.split("@")[0], db: "product_scout" },
            ...(fault.extra ? [{ id: 300, user: "intruder", db: "product_scout" }] : []),
          ],
        ];
      if (sql.startsWith("CREATE DEFINER=")) {
        state.executions.push(sql);
        const plain = sql.replace(
          /^CREATE DEFINER='product_scout'@'localhost' TRIGGER /,
          "CREATE TRIGGER ",
        );
        if (apply) await apply(plain);
        const m =
          /^CREATE TRIGGER `([^`]+)` (BEFORE) (INSERT|UPDATE) ON `([^`]+)` FOR EACH ROW ([\s\S]+)$/.exec(
            plain,
          );
        state.metadata.set(m[1], {
          name: m[1],
          definer: fault.definer ? cfg.dbaAccount : cfg.businessAccount,
          timing: m[2],
          event: m[3],
          table_name: m[4],
          statement: m[5],
        });
        if (fault.ack) {
          const e = Error("synthetic DDL ack lost");
          e.code = "ER_LOCK_WAIT_TIMEOUT";
          throw e;
        }
        return [[]];
      }
      throw Error("unexpected or forbidden synthetic DBA SQL");
    },
    async end() {
      state.ends++;
      state.open = false;
      if (fault.close) throw Error("synthetic close unconfirmed");
    },
  };
  const policy = {
    journal,
    async readPriorJournals() {
      return Promise.all(cfg.priorJournals.map((p) => readFile(p.path)));
    },
    async authorizeStep(binding) {
      state.authorizations++;
      return {
        status:
          fault.revoke && state.authorizations > 1 ? "revoked" : "dba_trigger_step_authorized",
        step_binding_sha256: dbaHash(binding),
      };
    },
    async assertBusinessStopped(actual) {
      if (actual !== db || state.open)
        throw Error("business fence cannot run with DBA session open");
    },
    async observeDbaStopped(actual, options) {
      if (actual !== admin) throw Error("wrong DBA observer connection");
      if (
        options.businessConnection !== db ||
        options.expectedBusinessConnectionId !== 100 ||
        options.expectedBusinessAccount !== cfg.businessAccount
      )
        throw Error("original business connection not pinned");
      return observation();
    },
    async connectDba() {
      if (state.open) throw Error("overlapping DBA connection");
      state.open = true;
      state.connections++;
      return admin;
    },
  };
  const coordinator = createSequentialTaskDbaTriggerCoordinator(policy, cfg);
  const binding = {
    action: "task_compatibility_rebase",
    build_sha: buildSha,
    schema_sha256: plan.schema_sha256,
    replacement_forward_sha256: cfg.forwardSha256,
    new_journal_path: join(root, "new-core.jsonl"),
  };
  return {
    db,
    admin,
    cfg,
    plan,
    triggerSteps,
    state,
    journal,
    policy,
    coordinator,
    binding,
    observation,
  };
}
