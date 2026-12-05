import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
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
async function fixture(run) {
  const directory = await mkdtemp(join(tmpdir(), "scoutops-rebase-session-"));
  const root = directory.replaceAll("\\", "/");
  try {
    await mkdir(root + "/config");
    const prefix = root + "/config/task-rebase-" + build;
    const ddl = "CREATE TABLE `items` (`id` int DEFAULT NULL) ENGINE=InnoDB";
    const snapshot = {
      format: "mysql57-show-create-v1",
      database: "product_scout",
      definitions: [{ table: "items", create_sql: ddl }],
    };
    const expected = { snapshot, sha256: hash(snapshot) };
    const defs = JSON.stringify({ before: expected, after: expected });
    await writeFile(prefix + "-definitions.json", defs);
    const originalPath = root + "/config/task-cleanup-" + old + "-compatibility.jsonl";
    const original = '{"kind":"started","index":2}\n';
    await writeFile(originalPath, original);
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
      expectedReplacementForwardSha256: "f".repeat(64),
      expectedBeforeDefinitionsSha256: expected.sha256,
      expectedAfterDefinitionsSha256: expected.sha256,
      evidenceRoot: root + "/runtime/evidence",
      reconciliationInput: {
        expectedJournalSha256: hash(original),
        expectedForwardSha256: "1".repeat(64),
      },
    };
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
      after_definitions_sha256: expected.sha256,
    };
    const approval = {
      protocol: "task-rebase-approval-v1",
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
      async query(sql) {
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
        if (sql.includes("information_schema.TABLES"))
          return [[{ name: "items", type: "BASE TABLE" }]];
        if (sql.startsWith("SHOW CREATE")) return [[{ Table: "items", "Create Table": state.ddl }]];
        if (sql.startsWith("SELECT source_run_id")) return [[{ source_run_id: "fixture" }]];
        throw Error("unexpected_sql");
      },
    };
    const fsAdapter = data(
      `import * as fs from 'node:fs/promises';export const {readFile}=fs;export const realpath=async p=>(await fs.realpath(p)).replaceAll('\\\\','/');export const lstat=async p=>{const s=await fs.lstat(p);return {...s,uid:0,mode:s.isDirectory()?0o40700:0o100600,isFile:s.isFile.bind(s),isDirectory:s.isDirectory.bind(s),isSymbolicLink:s.isSymbolicLink.bind(s)};};`,
    );
    const runnerAdapter = data(
      `export {createTaskCompatibilityJournal} from ${JSON.stringify(url("scripts/lib/task-compatibility-runner.mjs"))};export const createTaskCompatibilityRebaseExecutor=policy=>async(db,operation)=>{const b=db.binding;
await policy.authorize(db,b);
await policy.assertWritersStopped(db,b);const own=await policy.verifyOwnership(db,b);if(own.status!=='runtime_ownership_verified')throw Error('ownership_rejected');
await policy.verifyDefinitions(db,{phase:'before',expected_sha256:b.before_definitions_sha256,binding:b});
await policy.readOriginalJournal(db,b);if(db.state.afterCheck)await db.state.afterCheck();
await policy.authorize(db,b);
await operation.journal.append({kind:'modeled_policy_wiring_only'});return {status:'policy_wiring_verified',can_purge:false};};`,
    );
    const adapters = {
      "./task-compatibility-runner.mjs": runnerAdapter,
      "./task-complete-definitions.mjs": url("scripts/lib/task-complete-definitions.mjs"),
      "./account-production-fence.mjs": url("scripts/lib/account-production-fence.mjs"),
      "../task-cleanup-node-only-probe.mjs": data(
        `export async function readTaskCleanupNodeBoundary(db){return db.state.stopped;}`,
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
    let code = source
      .replace('const ROOT = "/www/wwwroot/ai选品";', "const ROOT = " + JSON.stringify(root) + ";")
      .replaceAll("process.getuid()", "0")
      .replace('from "node:fs/promises"', "from " + JSON.stringify(fsAdapter));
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
    });
    assert.equal(await readFile(originalPath, "utf8"), original);
  } finally {
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
    await rm(directory, { recursive: true, force: true });
  }
}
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
if (process.argv.includes("--observe")) {
  await fixture(async (f) => {
    const result = await f.api.runApprovedTaskRebase(f.db, f.operation, f.boundary);
    assert.equal(result.can_purge, false);
    console.log(
      JSON.stringify({
        scope: "local_only_modeled_executor",
        capability: result.status,
        original_log_unchanged: true,
        can_purge: false,
      }),
    );
  });
  process.exit(0);
}
