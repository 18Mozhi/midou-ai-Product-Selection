import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { readTaskCleanupNodeBoundary } from "./task-cleanup-node-only-probe.mjs";
import { assertAccountProductionTarget, assertAccountProductionFence } from "./lib/account-production-fence.mjs";
import { compileAccountRetirementProduction } from "./plan-account-retirement-production.mjs";
import { verifyInstalledAccountRuntime } from "./serve-account-production-evidence-suffix.mjs";
import { buildTaskProvenancePlan } from "./lib/collection-task-provenance-plan.mjs";
import { runTaskCompatibility } from "./lib/task-compatibility-runner.mjs";
import { runCollectionTaskHistoryPurge, assertTaskHistoryCompatibilityInstalled } from "./lib/collection-task-history-purge.mjs";
import { compareTaskCleanupPreservation } from "./lib/task-cleanup-preservation.mjs";

const LOCK = "scoutops:account-retirement:production";
const ROOT = "/www/wwwroot/ai选品";
const pythonNames = ["__init__.py", "__main__.py", "completion_receipts.py", "config.py",
  "execution_runner.py", "lease_client.py", "main_loop.py", "playwright_bridge.py",
  "public_http.py", "runtime_client.py", "runtime_transport.py"].sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const reject = (condition, code) => { if (condition) throw Error("task_cleanup_session_" + code); };
const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export function assertTaskCleanupStoppedBoundary(value, binding, now = Date.now()) {
  const identity = value?.python_identity;
  reject(!value || value.root !== ROOT || !Number.isFinite(Date.parse(value.observed_at)) ||
    now - Date.parse(value.observed_at) < 0 || now - Date.parse(value.observed_at) > 5000 ||
    !identity || identity.pid !== binding.identity.python_identity.pid ||
    identity.start_ticks !== binding.identity.python_identity.start_ticks ||
    value.pause_owner !== binding.identity.pause_owner ||
    !same(Object.keys(value.python_source_hashes ?? {}).sort(), pythonNames) ||
    pythonNames.some((n) => value.python_source_hashes[n] !== binding.pythonHashes[n]) ||
    value.python_api_loopback_4101 !== true || value.python_count !== 1 || value.python_thread_count !== 1 ||
    value.node_listener !== false, "boundary_changed");
  const zeros = ["python_descendants", "unclassified_project_processes", "spool_pending_files",
    "spool_quarantine_files", "spool_temporary_files", "node_count", "worker_count"];
  reject(zeros.some((k) => value[k] !== 0), "writers_not_stopped");
  for (const [field, keys] of [["db_connections", ["node", "worker", "python", "unattributed"]],
    ["intake", ["schedules", "rules", "waiting", "in_flight", "browser_leased", "scheduler_leases", "profile_leases"]]]) {
    reject(!same(Object.keys(value[field] ?? {}).sort(), [...keys].sort()) ||
      keys.some((k) => value[field][k] !== 0), "writers_not_drained");
  }
}

// One caller-owned connection from lock acquisition through file install fence.
// No connection factory, process control, automatic retry or transaction wrapper:
// compatibility owns its DDL checkpoints; purge owns its preservation transaction.
export async function serveTaskCleanupSession(db, commands, send, options, policy = {}) {
  const binding = structuredClone(options);
  const plan = buildTaskProvenancePlan(binding.pristineSchema);
  reject(!sha(binding.expectedSchemaSha256) || plan.schema_sha256 !== binding.expectedSchemaSha256 ||
    !sha(binding.accountPlanSha) || !/^\d+$/.test(binding.sealedRecords ?? "") ||
    !same(Object.keys(binding.pythonHashes ?? {}).sort(), pythonNames) ||
    pythonNames.some((n) => !sha(binding.pythonHashes[n])) ||
    !binding.identity || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(binding.identity.pause_owner ?? "") ||
    !Number.isSafeInteger(binding.identity.python_identity?.pid) || binding.identity.python_identity.pid <= 0 ||
    !Number.isSafeInteger(binding.identity.python_identity?.start_ticks) || binding.identity.python_identity.start_ticks <= 0,
    "binding_invalid");
  const allowApply = policy.applyCompatibility === true;
  const allowPurge = policy.purgeHistory === true;
  reject((allowApply || allowPurge) && typeof policy.audit !== "function", "audit_required");
  const compiled = await compileAccountRetirementProduction(binding.accountPlanSha);
  await assertAccountProductionTarget(db);
  const [[lease]] = await db.query("SELECT GET_LOCK(?,0) acquired", [LOCK]);
  reject(Number(lease?.acquired) !== 1, "lock_busy");
  let phase = "opened", snapshot = null, mutated = false, finalVerified = false;
  const stopped = async () => {
    // Critical: the actual collector receives THIS db, even inside purge's
    // transaction. Never use the subprocess adapter's independent collect().
    assertTaskCleanupStoppedBoundary(await readTaskCleanupNodeBoundary(db, {
      coordinatorPid: binding.coordinatorPid ?? null,
    }), binding);
  };
  const fence = async () => {
    await assertAccountProductionFence(db, "task_cleanup_session_fence_lost");
    await stopped();
    await verifyInstalledAccountRuntime(db, compiled.plan, binding.sealedRecords);
    await assertAccountProductionFence(db, "task_cleanup_session_fence_lost");
  };
  const common = { pristineSchema: binding.pristineSchema,
    expectedSchemaSha256: binding.expectedSchemaSha256, evidenceRoot: ROOT + "/runtime/evidence",
    assertWritersStopped: fence };
  try {
    await fence();
    await send({ status: "fenced" });
    for await (const cmd of commands) {
      reject(!cmd || !same(Object.keys(cmd), ["action"]), "command_invalid");
      await fence();
      if (cmd.action === "verify_pristine" && phase === "opened") {
        const result = await runTaskCompatibility(db, common);
        reject(result.status !== "verified_pristine_only", "pristine_unverified");
        phase = "pristine_verified";
        await send({ status: phase, schema_sha256: plan.schema_sha256 });
      } else if (cmd.action === "apply_compatibility" && phase === "pristine_verified" && allowApply) {
        await policy.audit({ phase: "compatibility_intent", schema_sha256: plan.schema_sha256 });
        mutated = true;
        const result = await runTaskCompatibility(db, { ...common, mode: "apply", journal: policy.journal });
        reject(result.status !== "compatibility_verified", "compatibility_unverified");
        phase = "compatibility_verified";
        await policy.audit({ phase, schema_sha256: plan.schema_sha256 });
        await send({ status: phase });
      } else if (cmd.action === "verify_retained" && ["opened", "compatibility_verified", "retained_verified", "purged"].includes(phase)) {
        const result = await runCollectionTaskHistoryPurge(db, common);
        reject(result.status !== "verified_only", "retained_unverified");
        if (snapshot) compareTaskCleanupPreservation(snapshot, result.snapshot);
        snapshot = result.snapshot;
        finalVerified = true;
        phase = phase === "purged" ? "purged" : "retained_verified";
        await send({ status: "retained_verified" });
      } else if (cmd.action === "purge" && phase === "retained_verified" && allowPurge) {
        await policy.audit({ phase: "purge_intent", schema_sha256: plan.schema_sha256 });
        mutated = true; finalVerified = false;
        await runCollectionTaskHistoryPurge(db, { ...common, mode: "purge" });
        phase = "purged";
        await policy.audit({ phase, schema_sha256: plan.schema_sha256 });
        await send({ status: phase });
      } else if (cmd.action === "assert_fence" && ["retained_verified", "purged"].includes(phase)) {
        await assertTaskHistoryCompatibilityInstalled(db, plan, binding.pristineSchema);
        finalVerified = false; // Installation may follow: require fresh full readback before release.
        await send({ status: "fenced" });
      } else if (cmd.action === "release" && (!mutated || finalVerified)) {
        reject(snapshot !== null && !finalVerified, "final_readback_required");
        await send({ status: "released" });
        return;
      } else throw Error("task_cleanup_session_transition_denied");
    }
    throw Error("task_cleanup_session_transport_closed");
  } finally {
    const [[released]] = await db.query("SELECT RELEASE_LOCK(?) released", [LOCK]);
    reject(Number(released?.released) !== 1, "lock_release_unverified");
  }
}

async function main() {
  reject(process.argv.length !== 3 || process.argv[2] !== "--internal-verify-stdio", "internal_entry_required");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let db;
  try {
    const iterator = lines[Symbol.asyncIterator]();
    const first = await iterator.next();
    reject(first.done || Buffer.byteLength(first.value) > 1024 * 1024, "initial_binding_missing");
    const binding = JSON.parse(first.value);
    reject(!same(Object.keys(binding).sort(), ["accountPlanSha", "expectedSchemaSha256", "identity", "pristineSchema", "pythonHashes", "sealedRecords"].sort()), "binding_fields_invalid");
    const e = process.env;
    reject(e.DB_HOST !== "127.0.0.1" || e.DB_NAME !== "product_scout" || e.DB_USER !== "product_scout", "target_invalid");
    const mysql = await import("mysql2/promise");
    db = await mysql.default.createConnection({ host: e.DB_HOST, port: Number(e.DB_PORT || 3306),
      database: e.DB_NAME, user: e.DB_USER, password: e.DB_PASSWORD, connectTimeout: 5000 });
    async function* commands() {
      for (;;) {
        const next = await iterator.next(); if (next.done) return;
        reject(Buffer.byteLength(next.value) > 4096, "command_too_large");
        yield JSON.parse(next.value);
      }
    }
    // This shipped CLI is read-only with respect to business/schema data.
    // Loaded binding/commands cannot grant mutation policy or an audit writer.
    await serveTaskCleanupSession(db, commands(), (x) => process.stdout.write(JSON.stringify(x) + "\n"),
      { ...binding, coordinatorPid: process.ppid });
  } finally {
    lines.close(); process.stdin.pause();
    if (db) await db.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await main(); }
  catch (error) {
    const reason = String(error?.message ?? "");
    process.stderr.write((/^task_cleanup_session_[a-z0-9_]+$/.test(reason) ? reason : "task_cleanup_session_failed") + "\n");
    process.exitCode = 1;
  }
}
