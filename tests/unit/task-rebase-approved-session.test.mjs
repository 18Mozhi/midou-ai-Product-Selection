import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const entry = resolve(
  process.env.SCOUTOPS_REBASE_SESSION_SOURCE ?? "scripts/lib/task-rebase-approved-session.mjs",
);
if (process.argv.includes("--observe") && !existsSync(entry)) {
  console.log(JSON.stringify({ scope: "local_only", capability: "unavailable" }));
  process.exit(0);
}
const source = await readFile(entry, "utf8");
const hash = (v) =>
  createHash("sha256")
    .update(typeof v === "string" ? v : JSON.stringify(v))
    .digest("hex");
const url = (p) => pathToFileURL(resolve(p)).href;
const data = (s) => "data:text/javascript;base64," + Buffer.from(s).toString("base64");
const build = "a".repeat(40),
  old = "b".repeat(40);
const { taskCompatibilityFixture } = await import(
  url("tests/helpers/task-compatibility-engine-fixture.mjs")
);
const { taskRebaseFixture } = await import(url("tests/helpers/task-rebase-fixture.mjs"));
function adoptedEngine(fault = {}) {
  const f = taskCompatibilityFixture(fault);
  const r = taskRebaseFixture();
  const x = r.reconciliationInput.observedCatalog.columns.find(
    (x) => x.name === "historical_last_task_id",
  );
  f.data.columns.push({
    table_name: x.table,
    column_name: x.name,
    column_type: x.type,
    is_nullable: x.nullable,
    collation_name: x.collation,
    extra: x.extra,
    generation_expression: x.generation,
  });
  return { f, r };
}
// Synthetic SHOW CREATE renderer only; never used to predict production definitions.
function definitionsFor(f) {
  const definitions = f.data.engines
    .map((x) => x.table_name)
    .sort()
    .map((table) => ({
      table,
      create_sql:
        "CREATE TABLE `" +
        table +
        "` (\n" +
        f.data.columns
          .filter((c) => c.table_name === table)
          .map(
            (c) =>
              "  `" +
              c.column_name +
              "` " +
              c.column_type +
              " " +
              (c.is_nullable === "YES" ? "DEFAULT NULL" : "NOT NULL"),
          )
          .join(",\n") +
        "\n) ENGINE=InnoDB",
    }));
  const snapshot = { format: "mysql57-show-create-v1", database: "product_scout", definitions };
  return { snapshot, sha256: hash(snapshot) };
}
async function fixture(
  run,
  { integrated = false, fault = {}, fileModes = {}, withDba = false } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "scoutops-rebase-session-"));
  const root = directory.replaceAll("\\", "/");
  const driverKey = "taskDbaFixture:" + directory;
  try {
    await mkdir(root + "/config");
    const prefix = root + "/config/task-rebase-" + build;
    const engine = integrated ? adoptedEngine(fault) : null;
    const ddl = "CREATE TABLE `items` (`id` int DEFAULT NULL) ENGINE=InnoDB";
    const snapshot = {
      format: "mysql57-show-create-v1",
      database: "product_scout",
      definitions: [{ table: "items", create_sql: ddl }],
    };
    const expected = engine ? definitionsFor(engine.f) : { snapshot, sha256: hash(snapshot) };
    let expectedAfter = expected;
    if (engine) {
      const preview = adoptedEngine();
      for (const sql of preview.f.plan.forward_statements.slice(5)) await preview.f.db.query(sql);
      expectedAfter = definitionsFor(preview.f);
    }
    const defs = JSON.stringify({ before: expected, after: expectedAfter });
    await writeFile(prefix + "-definitions.json", defs);
    const originalPath = root + "/config/task-cleanup-" + old + "-compatibility.jsonl";
    const original = engine
      ? Buffer.from(engine.r.reconciliationInput.journalBytes).toString("utf8")
      : '{"kind":"started","index":2}\n';
    await writeFile(originalPath, original);
    const runtimeJournal =
      '{"phase":"task_cleanup_prepared","build_sha":"' +
      old +
      '","plan_sha":"' +
      "c".repeat(64) +
      '"}\n';
    await writeFile(root + "/config/account-release-state.json", runtimeJournal);
    const release = "BUILD_SHA=original\n";
    await writeFile(root + "/config/release.env", release);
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
      accountPlanSha: "c".repeat(64),
      sealedRecords: "42",
      pythonHashes: Object.fromEntries(names.map((n) => [n, "d".repeat(64)])),
      identity: { pause_owner: "fixture", python_identity: { pid: 123, start_ticks: 456 } },
    };
    const operation = {
      buildSha: build,
      expectedSchemaSha256: "e".repeat(64),
      expectedRuntimeJournalSha256: hash(runtimeJournal),
      expectedReplacementForwardSha256: "f".repeat(64),
      expectedBeforeDefinitionsSha256: expected.sha256,
      expectedAfterDefinitionsSha256: expectedAfter.sha256,
      evidenceRoot: root + "/runtime/evidence",
      reconciliationInput: {
        expectedJournalSha256: hash(original),
        expectedForwardSha256: "1".repeat(64),
      },
    };
    if (engine)
      Object.assign(operation, {
        pristineSchema: engine.f.options.pristineSchema,
        expectedSchemaSha256: engine.f.options.expectedSchemaSha256,
        expectedReplacementForwardSha256: engine.r.expectedReplacementForwardSha256,
        reconciliationInput: engine.r.reconciliationInput,
      });
    const binding = {
      new_journal_path: prefix + "-compatibility.jsonl",
      evidence_root: operation.evidenceRoot,
      action: "task_compatibility_rebase",
      build_sha: build,
      schema_sha256: operation.expectedSchemaSha256,
      original_journal_sha256: operation.reconciliationInput.expectedJournalSha256,
      original_forward_sha256: operation.reconciliationInput.expectedForwardSha256,
      replacement_forward_sha256: operation.expectedReplacementForwardSha256,
      before_definitions_sha256: expected.sha256,
      after_definitions_sha256: expectedAfter.sha256,
    };
    const approval = {
      protocol: "task-rebase-approval-v2",
      runtime_journal_sha256: hash(runtimeJournal),
      action: "task_compatibility_rebase",
      production_root: root,
      build_sha: build,
      original_build_sha: old,
      binding_sha256: hash(binding),
      boundary_sha256: hash(boundary),
      definition_snapshots_sha256: hash(defs),
      release_before_sha256: hash(release),
      approval_event_sha256: "2".repeat(64),
      approved_by: "fixture-operator",
      window_start: new Date(Date.now() - 10000).toISOString(),
      window_end: new Date(Date.now() + 300000).toISOString(),
    };
    const save = async () => {
      const raw = JSON.stringify(approval);
      await writeFile(prefix + "-approval.json", raw);
      return hash(raw);
    };
    operation.approvalSha256 = await save();
    const state = {
      ddl,
      ownership: true,
      stopped: true,
      runtime: true,
      locked: true,
      queryCount: 0,
      afterCheck: null,
    };
    const db = {
      state,
      binding,
      async query(sql, args) {
        state.queryCount++;
        if (sql.startsWith("SELECT DATABASE"))
          return [
            [
              {
                db: "product_scout",
                version: "5.7.44",
                authenticated_as: "product_scout@localhost",
              },
            ],
          ];
        if (sql.startsWith("SELECT IS_USED_LOCK"))
          return [[{ locked: state.locked ? 1 : 0, other_sessions: 0 }]];
        if (sql.startsWith("SELECT CONNECTION_ID")) return [[{ connection_id: 7, quote_names: 1 }]];
        if (sql.startsWith("SELECT TABLE_NAME name,TABLE_TYPE"))
          return [
            engine
              ? definitionsFor(engine.f).snapshot.definitions.map((d) => ({
                  name: d.table,
                  type: "BASE TABLE",
                }))
              : [{ name: "items", type: "BASE TABLE" }],
          ];
        if (sql.startsWith("SHOW CREATE")) {
          const name = sql.match(/`([^`]+)`/)[1];
          const ddl = engine
            ? definitionsFor(engine.f).snapshot.definitions.find((d) => d.table === name).create_sql
            : state.ddl;
          return [
            [
              {
                Table: name,
                "Create Table":
                  ddl +
                  (engine && fault.definitionsAfter && engine.f.writes.length
                    ? " ROW_FORMAT=COMPACT"
                    : ""),
              },
            ],
          ];
        }
        if (engine && sql.startsWith("SELECT COUNT(*) mismatches FROM automatic_source_schedules"))
          return [[{ mismatches: 0 }]];
        if (sql.startsWith("SELECT source_run_id")) return [[{ source_run_id: "fixture" }]];
        if (engine) {
          const result = await engine.f.db.query(sql, args);
          if (fault.writerAfterFirst && engine.f.writes.length === 1) state.stopped = false;
          if (fault.revokeAfterFirst && engine.f.writes.length === 1)
            await writeFile(prefix + "-approval.json", "revoked");
          return result;
        }
        throw Error("unexpected_sql");
      },
    };
    if (engine) db.capture = engine.f.db.capture.bind(engine.f.db);
    let dba, dbaApproval, saveDba;
    if (withDba) {
      boundary.coordinatorPid = process.ppid;
      approval.boundary_sha256 = hash(boundary);
      operation.approvalSha256 = await save();
      const { taskDbaFixture } = await import(url("tests/helpers/task-dba-trigger-fixture.mjs"));
      const user = "scoutops_dba_20261206_01234567";
      dba = await taskDbaFixture({
        root,
        schema: operation.pristineSchema,
        buildSha: build,
        businessDb: db,
        columns: (table) =>
          engine.f.data.columns
            .filter((c) => c.table_name === table)
            .map((c) => ({ name: c.column_name })),
        apply: engine.f.db.query.bind(engine.f.db),
        fault: fault.dba || {},
        dbaAccount: user + "@127.0.0.1",
      });
      dba.admin.modelObservation = () => ({
        ...dba.observation(),
        python_identity: boundary.identity.python_identity,
        pause_owner: boundary.identity.pause_owner,
        python_source_hashes: boundary.pythonHashes,
      });
      const secretPath = root + "/config/scoutops-dba-" + user + ".env";
      const secret = `DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_NAME=product_scout\nDB_USER=${user}\nDB_PASSWORD=${"x".repeat(64)}\n`;
      await writeFile(secretPath, secret);
      const reference = {
        protocol: "scoutops-dba-reference-v1",
        project_root: root,
        database: "product_scout",
        account: dba.cfg.dbaAccount,
        credential_path: secretPath,
        credential_sha256: hash(secret),
        server_uuid: dba.cfg.serverUuid,
        port: 3306,
        state: "locked_usage_only",
        global_super: false,
        global_process: false,
        schema_trigger: false,
        requires_new_migration_window_confirmation: true,
      };
      const referenceBytes = JSON.stringify(reference);
      await writeFile(root + "/config/scoutops-dba-reference.json", referenceBytes);
      const previousPath = root + "/config/task-rebase-" + "9".repeat(40) + "-compatibility.jsonl";
      const previousBytes = '{"kind":"interrupted","uncertain_step":5,"completed_steps":0}\n';
      await writeFile(previousPath, previousBytes);
      dbaApproval = {
        protocol: "task-dba-rebase-approval-v1",
        action: "task_compatibility_dba_rebase",
        production_root: root,
        build_sha: build,
        core_approval_sha256: operation.approvalSha256,
        window_start: approval.window_start,
        window_end: approval.window_end,
        approval_event_sha256: "8".repeat(64),
        approved_by: "synthetic-operator",
        identity_reference_sha256: hash(referenceBytes),
        dba_account: dba.cfg.dbaAccount,
        business_account: dba.cfg.businessAccount,
        server_uuid: dba.cfg.serverUuid,
        prior_journals: [
          { path: originalPath, sha256: hash(original), uncertainIndex: 2 },
          { path: previousPath, sha256: hash(previousBytes), uncertainIndex: 5 },
        ],
      };
      saveDba = async () => {
        const raw = JSON.stringify(dbaApproval);
        await writeFile(prefix + "-dba-approval.json", raw);
        operation.dbaApprovalSha256 = hash(raw);
      };
      await saveDba();
      globalThis[driverKey] = dba;
    }
    const fsAdapter = data(
      `import * as fs from 'node:fs/promises';export const {readFile}=fs;export const realpath=async p=>(await fs.realpath(p)).replaceAll('\\\\','/');export const lstat=async p=>{const s=await fs.lstat(p);return {...s,uid:0,mode:s.isDirectory()?0o40700:(${JSON.stringify(fileModes)}[p.split(/[\\\\/]/).at(-1)]??0o100600),isFile:s.isFile.bind(s),isDirectory:s.isDirectory.bind(s),isSymbolicLink:s.isSymbolicLink.bind(s)};};`,
    );
    let runnerAdapter = data(
      `export {createTaskCompatibilityJournal,createTaskCompatibilityDbaRebaseExecutor} from ${JSON.stringify(url("scripts/lib/task-compatibility-runner.mjs"))};export const createTaskCompatibilityRebaseExecutor=policy=>async(db,operation)=>{const b=db.binding;
await policy.authorize(db,b);
await policy.assertWritersStopped(db,b);const own=await policy.verifyOwnership(db,b);if(own.status!=='runtime_ownership_verified')throw Error('ownership_rejected');
await policy.verifyDefinitions(db,{phase:'before',expected_sha256:b.before_definitions_sha256,binding:b});
await policy.readOriginalJournal(db,b);if(db.state.afterCheck)await db.state.afterCheck();
await policy.authorize(db,b);
await operation.journal.append({kind:'modeled_policy_wiring_only'});return {status:'policy_wiring_verified',can_purge:false};};`,
    );
    if (engine) {
      const runnerEntry = resolve("scripts/lib/task-compatibility-runner.mjs");
      const preservation =
        data(`export {taskCompatibilityAddedColumns} from ${JSON.stringify(url("scripts/lib/task-cleanup-preservation.mjs"))};
export const captureTaskRebasePreservation=(db,o)=>db.capture({...o,stage:'before'});
export const captureTaskCompatibilityPreservation=(db,o)=>db.capture(o);
export const compareTaskCompatibilityPreservation=(a,b)=>{if(a.business!==b.business)throw Error('synthetic_original_bytes_changed');return {status:'matched'};};`);
      const code = (await readFile(runnerEntry, "utf8")).replace(
        /from (["'])(\.[^"']+)\1/g,
        (_, q, name) =>
          "from " +
          JSON.stringify(
            name === "./task-cleanup-preservation.mjs"
              ? preservation
              : new URL(name, pathToFileURL(runnerEntry)).href,
          ),
      );
      runnerAdapter = data(code);
    }
    const adapters = {
      "mysql2/promise": data(
        "export default {createConnection(){throw Error('unexpected_model_connection');}};",
      ),
      "./task-compatibility-runner.mjs": runnerAdapter,
      "./task-dba-trigger-coordinator.mjs": url("scripts/lib/task-dba-trigger-coordinator.mjs"),
      "./task-dba-credential-connector.mjs": url("scripts/lib/task-dba-credential-connector.mjs"),
      "./collection-task-provenance-plan.mjs": url(
        "scripts/lib/collection-task-provenance-plan.mjs",
      ),
      "./task-complete-definitions.mjs": url("scripts/lib/task-complete-definitions.mjs"),
      "./account-production-fence.mjs": url("scripts/lib/account-production-fence.mjs"),
      "../task-cleanup-node-only-probe.mjs": data(
        `export async function readTaskCleanupNodeBoundary(db){return db.state.stopped;}export const readTaskDbaNodeBoundary=async db=>db.modelObservation();`,
      ),
      "../serve-task-cleanup-node-only.mjs": data(
        `export function assertTaskCleanupStoppedBoundary(v){if(v!==true)throw Error('stopped_boundary_lost');}`,
      ),
      "../plan-account-retirement-production.mjs": data(
        `export async function compileAccountRetirementProduction(){return {plan:{fixture:true}};}`,
      ),
      "../serve-account-production-evidence-suffix.mjs": data(
        `export async function verifyInstalledAccountRuntime(db){if(!db.state.runtime)throw Error('runtime_drift');}`,
      ),
      "./account-runtime-ownership.mjs": data(
        `export async function verifyAccountRuntimeOwnership(db,id,options){await options.assertWritersStopped(db);return {status:db.state.ownership?'runtime_ownership_verified':'rejected'};}`,
      ),
    };
    if (engine) {
      const boundaryEntry = resolve("scripts/serve-task-cleanup-node-only.mjs");
      const boundaryCode = (await readFile(boundaryEntry, "utf8"))
        .replace(
          'const ROOT = "/www/wwwroot/ai选品";',
          "const ROOT = " + JSON.stringify(root) + ";",
        )
        .replace(
          /from (["'])(\.[^"']+)\1/g,
          (_, q, name) =>
            "from " + JSON.stringify(new URL(name, pathToFileURL(boundaryEntry)).href),
        );
      adapters["../serve-task-cleanup-node-only.mjs"] = data(boundaryCode);
      db.boundary = boundary;
      db.root = root;
      adapters["../task-cleanup-node-only-probe.mjs"] = data(`
export const readTaskDbaNodeBoundary=async db=>db.modelObservation();
export async function readTaskCleanupNodeBoundary(db){return {
 root:db.root,observed_at:new Date().toISOString(),python_identity:db.boundary.identity.python_identity,
 pause_owner:db.boundary.identity.pause_owner,python_source_hashes:db.boundary.pythonHashes,
 python_api_loopback_4101:true,python_count:1,python_thread_count:1,node_listener:false,
 python_descendants:0,unclassified_project_processes:0,spool_pending_files:0,spool_quarantine_files:0,
 spool_temporary_files:0,node_count:db.state.stopped?0:1,worker_count:0,
 db_connections:{node:0,worker:0,python:0,unattributed:0},
 intake:{schedules:0,rules:0,waiting:0,in_flight:0,browser_leased:0,scheduler_leases:0,profile_leases:0}
};}`);
    }
    let code = source
      .replace('const ROOT = "/www/wwwroot/ai选品";', "const ROOT = " + JSON.stringify(root) + ";")
      .replaceAll("process.getuid()", "0")
      .replace('from "node:fs/promises"', "from " + JSON.stringify(fsAdapter));
    if (withDba) {
      const connectorEntry = resolve("scripts/lib/task-dba-credential-connector.mjs");
      const connectorCode = (await readFile(connectorEntry, "utf8"))
        .replace(
          'const ROOT = "/www/wwwroot/ai选品";',
          "const ROOT = " + JSON.stringify(root) + ";",
        )
        .replace(
          /from (["'])(\.[^"']+)\1/g,
          (_, q, name) =>
            "from " + JSON.stringify(new URL(name, pathToFileURL(connectorEntry)).href),
        );
      adapters["./task-dba-credential-connector.mjs"] = data(
        `import {readFile} from 'node:fs/promises';import {createTaskDbaCredentialConnector as actual} from ${JSON.stringify(data(connectorCode))};export const createTaskDbaCredentialConnector=(policy,binding)=>actual({...policy,readProtected:readFile},binding);`,
      );
      const driver = data(
        `export default {createConnection:async options=>{if(options.multipleStatements!==false)throw Error('multiple_statements');return globalThis[${JSON.stringify(driverKey)}].policy.connectDba();}};`,
      );
      adapters["mysql2/promise"] = driver;
    }
    for (const [name, value] of Object.entries(adapters))
      code = code.replace("from " + JSON.stringify(name), "from " + JSON.stringify(value));
    const api = await import(data(code));
    await run({
      api,
      db,
      state,
      operation,
      boundary,
      approval,
      save,
      prefix,
      original,
      originalPath,
      root,
      engine,
      dba,
      dbaApproval,
      saveDba,
    });
    assert.equal(await readFile(originalPath, "utf8"), original);
  } finally {
    if (globalThis[driverKey]) await globalThis[driverKey].journal.close();
    delete globalThis[driverKey];
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
    await rm(directory, { recursive: true, force: true });
  }
}
// Observation must not register concurrent tests: process.exit would skip their finally cleanup.
if (!process.argv.includes("--observe") && !process.argv.includes("--observe-dba-session")) {
  test("independent DBA approval and real credential connector execute91 ordered statements,26DBA and65business", () =>
    fixture(
      async (f) => {
        const preflight = await f.api.verifyTaskDbaRebaseAuthorization(f.operation, f.boundary);
        assert.equal(preflight.status, "dba_rebase_approval_verified");
        assert.equal(f.dba.state.connections, 0);
        let result;
        try {
          result = await f.api.runApprovedTaskDbaRebase(f.db, f.operation, f.boundary);
        } catch (error) {
          const messages = [];
          for (let e = error; e; e = e.cause) messages.push(e.message.slice(0, 200));
          throw Error(messages.join(" <- "));
        }
        assert.equal(result.executed_statements, 91);
        assert.equal(result.can_purge, false);
        assert.equal(result.original_uncertain_execution, "unknown");
        assert.equal(f.dba.state.executions.length, 26);
        assert.equal(f.dba.state.businessMutations.length, 65);
        assert.equal(f.dba.state.connections, 27); // One read-only gate,26DDL connections.
        assert.equal(f.dba.state.ends, 27);
        assert.deepEqual(f.engine.f.writes, f.engine.f.plan.forward_statements.slice(5));
        const rows = (await readFile(f.prefix + "-dba.jsonl", "utf8"))
          .trim()
          .split("\n")
          .map(JSON.parse);
        assert.equal(rows.at(-1).phase, "all_triggers_verified");
        assert.equal(rows.filter((r) => r.phase === "verified").length, 26);
      },
      { integrated: true, withDba: true },
    ));

  for (const [name, mutate] of [
    [
      "wrong core approval",
      (f) => {
        f.dbaApproval.core_approval_sha256 = "0".repeat(64);
      },
    ],
    [
      "root identity",
      (f) => {
        f.dbaApproval.dba_account = "root@localhost";
      },
    ],
    [
      "other project journal",
      (f) => {
        f.dbaApproval.prior_journals[1].path = "/other/project/journal.jsonl";
      },
    ],
    [
      "different window",
      (f) => {
        f.dbaApproval.window_end = new Date(Date.now() + 600000).toISOString();
      },
    ],
  ])
    test("DBA session rejects " + name + " before any journal or SQL", () =>
      fixture(
        async (f) => {
          mutate(f);
          await f.saveDba();
          await assert.rejects(f.api.runApprovedTaskDbaRebase(f.db, f.operation, f.boundary));
          assert.equal(f.dba.state.connections, 0);
          assert.equal(f.engine.f.writes.length, 0);
          assert.equal(existsSync(f.prefix + "-dba.jsonl"), false);
          assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
        },
        { integrated: true, withDba: true },
      ),
    );

  for (const [name, fault] of [
    ["USAGE only", { privilege: true }],
    ["extra session", { extra: true }],
    ["lost DDL ack", { ack: true }],
    ["unconfirmed close", { close: true }],
  ])
    test("DBA session stops without retry on " + name, () =>
      fixture(
        async (f) => {
          await assert.rejects(f.api.runApprovedTaskDbaRebase(f.db, f.operation, f.boundary));
          assert.equal(f.dba.state.connections, name === "lost DDL ack" ? 2 : 1);
          assert.equal(f.dba.state.executions.length, name === "lost DDL ack" ? 1 : 0);
          const corePath = f.prefix + "-compatibility.jsonl";
          const rows = !existsSync(corePath)
            ? []
            : (await readFile(corePath, "utf8")).trim().split("\n").map(JSON.parse);
          assert.equal(
            rows.some((r) => r.kind === "complete"),
            false,
          );
          if (name !== "lost DDL ack") assert.equal(f.engine.f.writes.length, 0);
          const before = f.engine.f.writes.length;
          await assert.rejects(f.api.runApprovedTaskDbaRebase(f.db, f.operation, f.boundary));
          assert.equal(f.engine.f.writes.length, before);
        },
        { integrated: true, withDba: true, fault: { dba: fault } },
      ),
    );
  test("independent runtime journal pin is checked before stop or new audit", () =>
    fixture(async (f) => {
      const path = f.root + "/config/account-release-state.json",
        original = await readFile(path);
      try {
        await writeFile(path, "changed");
        await assert.rejects(
          f.api.verifyTaskRebaseAuthorization(f.operation, f.boundary),
          /file_changed/,
        );
        assert.equal(f.state.queryCount, 0);
        assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
      } finally {
        await writeFile(path, original);
      }
    }));

  test("pre-stop rebase approval check reads files only and creates no journal or database action", () =>
    fixture(async (f) => {
      const result = await f.api.verifyTaskRebaseAuthorization(f.operation, f.boundary);
      assert.deepEqual(result, { status: "rebase_approval_verified", build_sha: build });
      assert.equal(f.state.queryCount, 0);
      assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
    }));
  test("runtime identity file permissions match the existing 0640 installer without widening private receipts", async () => {
    await fixture(
      async (f) => {
        assert.equal(
          (await f.api.verifyTaskRebaseAuthorization(f.operation, f.boundary)).status,
          "rebase_approval_verified",
        );
        assert.equal(f.state.queryCount, 0);
        assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
      },
      { fileModes: { "release.env": 0o100640 } },
    );
    for (const mode of [0o100644, 0o100660, 0o100604, 0o100664]) {
      await fixture(
        async (f) => {
          await assert.rejects(
            f.api.verifyTaskRebaseAuthorization(f.operation, f.boundary),
            /private_file_required/,
          );
          assert.equal(f.state.queryCount, 0);
          assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
        },
        { fileModes: { "release.env": mode } },
      );
    }
    await fixture(
      async (f) => {
        await assert.rejects(
          f.api.verifyTaskRebaseAuthorization(f.operation, f.boundary),
          /private_file_required/,
        );
        assert.equal(f.state.queryCount, 0);
        assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
      },
      { fileModes: { ["task-rebase-" + build + "-approval.json"]: 0o100640 } },
    );
  });

  test("pre-stop approval rejects expired and changed receipts without database or audit", () =>
    fixture(async (f) => {
      f.approval.window_end = new Date(Date.now() - 1).toISOString();
      f.operation.approvalSha256 = await f.save();
      await assert.rejects(
        f.api.verifyTaskRebaseAuthorization(f.operation, f.boundary),
        /maintenance_expired/,
      );
      assert.equal(f.state.queryCount, 0);
      assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
    }));

  test("observation subprocess registers no tests and leaves no temporary fixture", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scoutops-observation-check-"));
    try {
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--observe"], {
        encoding: "utf8",
        cwd: process.cwd(),
        env: { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      const observed = JSON.parse(result.stdout.trim());
      assert.equal(observed.executed_statements, 91);
      assert.deepEqual(await readdir(directory), []);
    } finally {
      assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("same-connection wiring uses independent receipt, actual full definitions and exclusive new journal", () =>
    fixture(async (f) => {
      const result = await f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary);
      assert.equal(result.status, "policy_wiring_verified");
      assert.equal(result.can_purge, false);
      assert.ok((await lstat(f.prefix + "-compatibility.jsonl")).isFile());
      await assert.rejects(f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary), {
        code: "EEXIST",
      });
    }));
  for (const [name, change] of [
    ["scope", (f) => (f.approval.action = "purge_history")],
    [
      "old log",
      async (f) => {
        await writeFile(f.originalPath, "changed");
      },
    ],
    [
      "release",
      async (f) => {
        await writeFile(f.root + "/config/release.env", "changed");
      },
    ],
    [
      "definition file",
      async (f) => {
        await writeFile(f.prefix + "-definitions.json", "{}");
      },
    ],
    ["binding", (f) => (f.operation.expectedSchemaSha256 = "3".repeat(64))],
    ["boundary binding", (f) => (f.boundary.sealedRecords = "43")],
    ["expired window", (f) => (f.approval.window_end = new Date(Date.now() - 1).toISOString())],
    ["stopped writers", (f) => (f.state.stopped = false)],
    ["lock", (f) => (f.state.locked = false)],
    ["runtime", (f) => (f.state.runtime = false)],
  ])
    test("reject " + name + " before new journal", () =>
      fixture(async (f) => {
        await change(f);
        f.operation.approvalSha256 = await f.save();
        await assert.rejects(f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary));
        assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
        // Restore test-only original bytes so fixture's immutability assertion remains meaningful for implementation.
        if (name === "old log") await writeFile(f.originalPath, f.original);
      }),
    );
  for (const [name, change] of [
    ["ownership", (f) => (f.state.ownership = false)],
    ["actual full definition", (f) => (f.state.ddl += " ROW_FORMAT=COMPACT")],
    [
      "receipt revoked",
      (f) => (f.state.afterCheck = async () => writeFile(f.prefix + "-approval.json", "revoked")),
    ],
  ])
    test("reject " + name + " and retain new audit, no reuse", () =>
      fixture(async (f) => {
        change(f);
        await assert.rejects(f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary));
        assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), true);
        assert.equal(await readFile(f.prefix + "-compatibility.jsonl", "utf8"), "");
      }),
    );
  test("real rebase executor through independent approval performs exactly91 statements and retains old UNKNOWN", () =>
    fixture(
      async (f) => {
        const result = await f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary);
        assert.equal(result.status, "rebase_compatibility_verified");
        assert.equal(result.executed_statements, 91);
        assert.equal(result.can_purge, false);
        assert.equal(result.original_uncertain_execution, "unknown");
        assert.deepEqual(f.engine.f.writes, f.engine.f.plan.forward_statements.slice(5));
        const rows = (await readFile(f.prefix + "-compatibility.jsonl", "utf8"))
          .trim()
          .split("\n")
          .map(JSON.parse);
        assert.equal(rows.length, 185);
        assert.equal(rows.at(-1).kind, "complete");
        assert.deepEqual(
          rows.filter((r) => r.kind === "verified").map((r) => r.index),
          Array.from({ length: 91 }, (_, i) => i + 5),
        );
        for (let i = 0; i < rows.length; i++) {
          assert.equal(rows[i].sequence, i);
          assert.equal(rows[i].previous_sha256, i ? hash(rows[i - 1]) : "0".repeat(64));
        }
      },
      { integrated: true },
    ));

  test("approval revocation during DBA connection creation stops before business DDL", () =>
    fixture(
      async (f) => {
        const original = f.dba.policy.connectDba;
        f.dba.policy.connectDba = async function () {
          const admin = await original.call(this);
          await writeFile(f.prefix + "-dba-approval.json", "revoked");
          return admin;
        };
        await assert.rejects(f.api.runApprovedTaskDbaRebase(f.db, f.operation, f.boundary));
        assert.equal(f.engine.f.writes.length, 0);
        assert.equal(f.dba.state.connections, 1);
        assert.equal(f.dba.state.ends, 1);
        assert.equal(existsSync(f.prefix + "-compatibility.jsonl"), false);
      },
      { integrated: true, withDba: true },
    ));

  test("ordinary entry does not select DBA capability from operation fields", () =>
    fixture(
      async (f) => {
        await f.api.runApprovedTaskRebase(
          f.db,
          { ...f.operation, action: "task_compatibility_dba_rebase", dba: true },
          f.boundary,
        );
        assert.equal(f.dba.state.connections, 0);
        assert.equal(existsSync(f.prefix + "-dba.jsonl"), false);
      },
      { integrated: true, withDba: true },
    ));
  for (const [name, fault] of [
    ["ack lost", { ackLost: true }],
    ["writer returns after first SQL", { writerAfterFirst: true }],
    ["post preservation", { business: true }],
    ["post full definition", { definitionsAfter: true }],
    ["approval revocation after first SQL", { revokeAfterFirst: true }],
  ])
    test("real executor stops on " + name + " without retry, cleanup or fictional complete", () =>
      fixture(
        async (f) => {
          await assert.rejects(f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary));
          const rows = (await readFile(f.prefix + "-compatibility.jsonl", "utf8"))
            .trim()
            .split("\n")
            .map(JSON.parse);
          assert.equal(
            rows.some((r) => r.kind === "complete"),
            false,
          );
          assert.ok(f.engine.f.writes.length > 0);
          assert.equal(
            f.engine.f.writes.length,
            fault.ackLost || fault.revokeAfterFirst || fault.writerAfterFirst ? 1 : 91,
          );
          assert.ok(rows.some((r) => r.kind === "started" && r.index === 5));
        },
        { integrated: true, fault },
      ),
    );
}
if (process.argv.includes("--observe-dba-session")) {
  await fixture(
    async (f) => {
      if (typeof f.api.runApprovedTaskDbaRebase !== "function") {
        console.log(
          JSON.stringify({
            scope: "local_modeled_approved_dba_session",
            capability: "unavailable",
          }),
        );
        return;
      }
      const result = await f.api.runApprovedTaskDbaRebase(f.db, f.operation, f.boundary);
      console.log(
        JSON.stringify({
          scope: "local_modeled_approved_dba_session",
          executed_statements: result.executed_statements,
          DBA_triggers: f.dba.state.executions.length,
          business_steps: f.dba.state.businessMutations.length,
          closed_connections: f.dba.state.ends,
          can_purge: result.can_purge,
          original_uncertain_execution: result.original_uncertain_execution,
        }),
      );
    },
    { integrated: true, withDba: true },
  );
  process.exit(0);
}
if (process.argv.includes("--observe")) {
  await fixture(
    async (f) => {
      const result = await f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary);
      assert.equal(result.can_purge, false);
      console.log(
        JSON.stringify({
          scope: "local_only_real_executor_modeled_database",
          capability: result.status,
          original_log_unchanged: true,
          can_purge: false,
          executed_statements: result.executed_statements,
        }),
      );
    },
    { integrated: true },
  );
  process.exit(0);
}
