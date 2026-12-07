import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { readTaskCleanupNodeBoundary } from "./task-cleanup-node-only-probe.mjs";
import {
  assertAccountProductionTarget,
  assertAccountProductionFence,
} from "./lib/account-production-fence.mjs";
import { compileAccountRetirementProduction } from "./plan-account-retirement-production.mjs";
import { verifyInstalledAccountRuntime } from "./serve-account-production-evidence-suffix.mjs";
import {
  buildTaskProvenancePlan,
  taskExecutionTables,
} from "./lib/collection-task-provenance-plan.mjs";
import { runTaskCompatibility } from "./lib/task-compatibility-runner.mjs";
import { verifyAccountRuntimeOwnership } from "./lib/account-runtime-ownership.mjs";
import {
  runCollectionTaskHistoryPurge,
  assertTaskHistoryCompatibilityInstalled,
} from "./lib/collection-task-history-purge.mjs";
import {
  compareTaskCleanupPreservation,
  verifyTaskCleanupResult,
} from "./lib/task-cleanup-preservation.mjs";
import {
  createApprovedTaskCleanupPolicy,
  verifyTaskCleanupAuthorization,
} from "./lib/task-cleanup-approved-policy.mjs";

import {
  runApprovedTaskRebase,
  verifyTaskRebaseAuthorization,
  runApprovedTaskDbaRebase,
  verifyTaskDbaRebaseAuthorization,
} from "./lib/task-rebase-approved-session.mjs";

import {
  createApprovedCompletedTaskVerifier,
  verifyCompletedTaskAuthorization,
} from "./lib/task-completed-approved-session.mjs";

import {
  createApprovedPurgedRuntimeVerifier,
  verifyPurgedRuntimeAuthorization,
} from "./lib/task-purged-runtime-approved-session.mjs";

export function taskCleanupInternalMode(argv) {
  if (argv.length === 3 && argv[2] === "--internal-verify-stdio") return "verify";
  if (argv.length === 5 && argv[2] === "--internal-check-approval") return "check";
  if (argv.length === 5 && argv[2] === "--internal-approved-mutation-stdio") return "mutate";
  if (argv.length === 6 && argv[2] === "--internal-check-rebase-approval") return "rebaseCheck";
  if (argv.length === 6 && argv[2] === "--internal-approved-rebase-stdio") return "rebase";
  if (argv.length === 7 && argv[2] === "--internal-check-dba-rebase-approval")
    return "dbaRebaseCheck";
  if (argv.length === 7 && argv[2] === "--internal-approved-dba-rebase-stdio") return "dbaRebase";
  if (argv.length === 6 && argv[2] === "--internal-check-completed-approval")
    return "completedCheck";
  if (argv.length === 6 && argv[2] === "--internal-approved-completed-stdio") return "completed";
  if (argv.length === 6 && argv[2] === "--internal-check-purged-runtime-approval")
    return "purgedRuntimeCheck";
  if (argv.length === 6 && argv[2] === "--internal-approved-purged-runtime-stdio")
    return "purgedRuntime";
  return null;
}
export function taskRebaseSessionOptions(binding, build, approvalSha256) {
  const keys = [
    "expectedRuntimeJournalSha256",
    "expectedReplacementForwardSha256",
    "expectedBeforeDefinitionsSha256",
    "expectedAfterDefinitionsSha256",
    "reconciliationInput",
  ].sort();
  if (JSON.stringify(Object.keys(binding.rebaseOptions ?? {}).sort()) !== JSON.stringify(keys))
    throw Error("task_cleanup_session_rebase_binding_invalid");
  return {
    ...structuredClone(binding.rebaseOptions),
    pristineSchema: structuredClone(binding.pristineSchema),
    expectedSchemaSha256: binding.expectedSchemaSha256,
    buildSha: build,
    approvalSha256,
    evidenceRoot: "/www/wwwroot/ai选品/runtime/evidence",
  };
}

const LOCK = "scoutops:account-retirement:production";
const ROOT = "/www/wwwroot/ai选品";
const pythonNames = [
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
].sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const reject = (condition, code) => {
  if (condition) throw Error("task_cleanup_session_" + code);
};
const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export function assertTaskCleanupStoppedBoundary(value, binding, now = Date.now()) {
  assertTaskCleanupStoppedProcessBoundary(value, binding, now);
  reject(
    !same(
      Object.keys(value.db_connections ?? {}).sort(),
      ["node", "worker", "python", "unattributed"].sort(),
    ) || Object.values(value.db_connections).some((v) => v !== 0),
    "writers_not_drained",
  );
}

// Shared OS/intake invariants. DBA scope must separately validate both actual DB sessions.
export function assertTaskCleanupStoppedProcessBoundary(value, binding, now = Date.now()) {
  const identity = value?.python_identity;
  reject(
    !value ||
      value.root !== ROOT ||
      !Number.isFinite(Date.parse(value.observed_at)) ||
      now - Date.parse(value.observed_at) < 0 ||
      now - Date.parse(value.observed_at) > 5000 ||
      !identity ||
      identity.pid !== binding.identity.python_identity.pid ||
      identity.start_ticks !== binding.identity.python_identity.start_ticks ||
      value.pause_owner !== binding.identity.pause_owner ||
      !same(Object.keys(value.python_source_hashes ?? {}).sort(), pythonNames) ||
      pythonNames.some((n) => value.python_source_hashes[n] !== binding.pythonHashes[n]) ||
      value.python_api_loopback_4101 !== true ||
      value.python_count !== 1 ||
      value.python_thread_count !== 1 ||
      value.node_listener !== false,
    "boundary_changed",
  );
  const zeros = [
    "python_descendants",
    "unclassified_project_processes",
    "spool_pending_files",
    "spool_quarantine_files",
    "spool_temporary_files",
    "node_count",
    "worker_count",
  ];
  reject(
    zeros.some((k) => value[k] !== 0),
    "writers_not_stopped",
  );
  for (const [field, keys] of [
    [
      "intake",
      [
        "schedules",
        "rules",
        "waiting",
        "in_flight",
        "browser_leased",
        "scheduler_leases",
        "profile_leases",
      ],
    ],
  ]) {
    reject(
      !same(Object.keys(value[field] ?? {}).sort(), [...keys].sort()) ||
        keys.some((k) => value[field][k] !== 0),
      "writers_not_drained",
    );
  }
}

// One caller-owned connection from lock acquisition through file install fence.
// No connection factory, process control, automatic retry or transaction wrapper:
// compatibility owns its DDL checkpoints; purge owns its preservation transaction.
export async function serveTaskCleanupSession(db, commands, send, options, policy = {}) {
  const binding = structuredClone(options);
  const plan = buildTaskProvenancePlan(binding.pristineSchema);
  reject(
    !sha(binding.expectedSchemaSha256) ||
      plan.schema_sha256 !== binding.expectedSchemaSha256 ||
      !sha(binding.accountPlanSha) ||
      !/^\d+$/.test(binding.sealedRecords ?? "") ||
      !same(Object.keys(binding.pythonHashes ?? {}).sort(), pythonNames) ||
      pythonNames.some((n) => !sha(binding.pythonHashes[n])) ||
      !binding.identity ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(binding.identity.pause_owner ?? "") ||
      !Number.isSafeInteger(binding.identity.python_identity?.pid) ||
      binding.identity.python_identity.pid <= 0 ||
      !Number.isSafeInteger(binding.identity.python_identity?.start_ticks) ||
      binding.identity.python_identity.start_ticks <= 0,
    "binding_invalid",
  );
  const allowApply = policy.applyCompatibility === true;
  const allowPurge = policy.purgeHistory === true;
  const rebase =
    typeof policy.rebaseCompatibility === "function"
      ? policy.rebaseCompatibility.bind(policy)
      : null;
  const attachCompleted =
    typeof policy.attachCompletedVerifier === "function"
      ? policy.attachCompletedVerifier.bind(policy)
      : null;
  reject(
    attachCompleted !== null && (allowApply || !allowPurge || rebase !== null),
    "completed_scope_required",
  );
  const attachPurgedRuntime =
    typeof policy.attachPurgedRuntimeVerifier === "function"
      ? policy.attachPurgedRuntimeVerifier.bind(policy)
      : null;
  const runtimeOnly = attachPurgedRuntime !== null && policy.runtimeInstall === true;
  reject(
    attachPurgedRuntime !== null &&
      (!runtimeOnly || allowApply || allowPurge || rebase !== null || attachCompleted !== null),
    "purged_runtime_scope_required",
  );
  reject(rebase !== null && (!allowApply || !allowPurge), "rebase_cleanup_scope_required");
  reject(
    (allowApply || allowPurge || runtimeOnly) && typeof policy.audit !== "function",
    "audit_required",
  );
  const compiled = await compileAccountRetirementProduction(binding.accountPlanSha);
  await assertAccountProductionTarget(db);
  const [[lease]] = await db.query("SELECT GET_LOCK(?,0) acquired", [LOCK]);
  reject(Number(lease?.acquired) !== 1, "lock_busy");
  let phase = "opened",
    snapshot = null,
    mutated = false,
    finalVerified = false,
    purged = false,
    installIntent = false;
  const stopped = async () => {
    // Critical: the actual collector receives THIS db, even inside purge's
    // transaction. Never use the subprocess adapter's independent collect().
    assertTaskCleanupStoppedBoundary(
      await readTaskCleanupNodeBoundary(db, {
        coordinatorPid: binding.coordinatorPid ?? null,
      }),
      binding,
    );
  };
  let completedAuthorization = null;
  const fence = async () => {
    if (completedAuthorization !== null) await completedAuthorization();
    if (typeof policy.check === "function") await policy.check();
    await assertAccountProductionFence(db, "task_cleanup_session_fence_lost");
    await stopped();
    await verifyInstalledAccountRuntime(db, compiled.plan, binding.sealedRecords);
    await assertAccountProductionFence(db, "task_cleanup_session_fence_lost");
  };
  const common = {
    pristineSchema: binding.pristineSchema,
    expectedSchemaSha256: binding.expectedSchemaSha256,
    evidenceRoot: ROOT + "/runtime/evidence",
    assertWritersStopped: fence,
  };
  let failure = null;
  try {
    const completed = attachCompleted === null ? null : await attachCompleted(fence);
    const purgedRuntime = attachPurgedRuntime === null ? null : await attachPurgedRuntime(fence);
    reject(
      completed !== null &&
        (typeof completed?.verify !== "function" ||
          typeof completed?.checkDefinitions !== "function"),
      "completed_verifier_required",
    );
    if (completed !== null && typeof completed.checkAuthorization === "function")
      completedAuthorization = completed.checkAuthorization;
    if (purgedRuntime !== null) {
      reject(
        typeof purgedRuntime.verify !== "function" ||
          typeof purgedRuntime.checkDefinitions !== "function" ||
          typeof purgedRuntime.checkAuthorization !== "function",
        "purged_runtime_verifier_required",
      );
      completedAuthorization = purgedRuntime.checkAuthorization;
    }
    await fence();
    if (purgedRuntime === null) {
      const [[cutover]] = await db.query(
        "SELECT source_run_id FROM account_ownership_cutover WHERE slot='current' AND contract_version=25",
      );
      const ownership = await verifyAccountRuntimeOwnership(db, cutover?.source_run_id, {
        assertWritersStopped: fence,
      });
      reject(ownership.status !== "runtime_ownership_verified", "runtime_ownership_unverified");
      await fence();
    }
    await send({ status: "fenced" });
    for await (const cmd of commands) {
      reject(!cmd || !same(Object.keys(cmd), ["action"]), "command_invalid");
      await fence();
      if (cmd.action === "verify_purged_runtime" && phase === "opened" && purgedRuntime !== null) {
        await policy.audit({ phase: "purged_runtime_intent", schema_sha256: plan.schema_sha256 });
        const result = await purgedRuntime.verify(db);
        reject(
          result?.status !== "purged_runtime_state_verified" ||
            result.executed_statements !== 0 ||
            result.executed_dml !== 0 ||
            result.execution_tables_empty !== 9 ||
            result.can_delete !== false ||
            !result.snapshot,
          "purged_runtime_unverified",
        );
        verifyTaskCleanupResult(result.snapshot, result.snapshot);
        snapshot = result.snapshot;
        purged = true;
        phase = "purged";
        finalVerified = false;
        await policy.audit({ phase: "purged_runtime_verified", schema_sha256: plan.schema_sha256 });
        await send({
          status: "purged_runtime_verified",
          executed_statements: 0,
          executed_dml: 0,
          execution_tables_empty: 9,
        });
      } else if (
        cmd.action === "verify_completed_compatibility" &&
        phase === "opened" &&
        completed !== null
      ) {
        await policy.audit({
          phase: "completed_postcheck_intent",
          schema_sha256: plan.schema_sha256,
        });
        const result = await completed.verify(db);
        reject(
          result?.status !== "completed_compatibility_verified" ||
            result.executed_statements !== 0 ||
            result.completed_statements !== 91 ||
            result.original_terminal_kind !== "interrupted" ||
            result.uncertain_step !== null ||
            result.can_purge !== false,
          "completed_unverified",
        );
        phase = "compatibility_verified";
        await policy.audit({
          phase: "completed_postcheck_verified",
          schema_sha256: plan.schema_sha256,
        });
        await send({
          status: phase,
          completed_postcheck: true,
          executed_statements: 0,
          completed_statements: 91,
        });
      } else if (cmd.action === "rebase_compatibility" && phase === "opened" && rebase !== null) {
        await policy.audit({ phase: "rebase_intent", schema_sha256: plan.schema_sha256 });
        mutated = true;
        const result = await rebase(db);
        reject(
          result?.status !== "rebase_compatibility_verified" ||
            result.executed_statements !== 91 ||
            result.original_uncertain_execution !== "unknown" ||
            result.can_purge !== false,
          "rebase_unverified",
        );
        phase = "compatibility_verified";
        await policy.audit({
          phase: "rebase_compatibility_verified",
          schema_sha256: plan.schema_sha256,
        });
        await send({ status: phase, rebase: true, executed_statements: 91 });
      } else if (
        cmd.action === "verify_pristine" &&
        phase === "opened" &&
        rebase === null &&
        completed === null &&
        purgedRuntime === null
      ) {
        const result = await runTaskCompatibility(db, common);
        reject(result.status !== "verified_pristine_only", "pristine_unverified");
        phase = "pristine_verified";
        await send({ status: phase, schema_sha256: plan.schema_sha256 });
      } else if (
        cmd.action === "apply_compatibility" &&
        phase === "pristine_verified" &&
        allowApply
      ) {
        await policy.audit({ phase: "compatibility_intent", schema_sha256: plan.schema_sha256 });
        mutated = true;
        const result = await runTaskCompatibility(db, {
          ...common,
          mode: "apply",
          journal: policy.journal,
        });
        reject(result.status !== "compatibility_verified", "compatibility_unverified");
        phase = "compatibility_verified";
        await policy.audit({ phase, schema_sha256: plan.schema_sha256 });
        await send({ status: phase });
      } else if (
        cmd.action === "verify_retained" &&
        ["opened", "compatibility_verified", "retained_verified", "purged", "installing"].includes(
          phase,
        )
      ) {
        reject(
          (completed !== null || purgedRuntime !== null) && phase === "opened",
          "completed_receipt_required",
        );
        if (completed !== null) await completed.checkDefinitions(db);
        if (purgedRuntime !== null) await purgedRuntime.checkDefinitions(db);
        const result = await runCollectionTaskHistoryPurge(db, {
          ...common,
          mode: purged ? "verify_after_purge" : "verify",
        });
        reject(result.status !== "verified_only", "retained_unverified");
        if (snapshot) compareTaskCleanupPreservation(snapshot, result.snapshot);
        if (purged) verifyTaskCleanupResult(snapshot, result.snapshot);
        snapshot = result.snapshot;
        finalVerified = true;
        phase = purged ? "purged" : "retained_verified";
        if (installIntent)
          await policy.audit({
            phase: "runtime_preservation_verified",
            schema_sha256: plan.schema_sha256,
          });
        await send({ status: "retained_verified" });
      } else if (cmd.action === "purge" && phase === "retained_verified" && allowPurge) {
        await policy.audit({ phase: "purge_intent", schema_sha256: plan.schema_sha256 });
        mutated = true;
        finalVerified = false;
        if (completed !== null) await completed.checkDefinitions(db);
        if (purgedRuntime !== null) await purgedRuntime.checkDefinitions(db);
        const result = await runCollectionTaskHistoryPurge(db, { ...common, mode: "purge" });
        reject(
          result?.verification?.status !== "matched" ||
            result.verification.execution_tables_empty !== taskExecutionTables.length,
          "purge_unverified",
        );
        verifyTaskCleanupResult(snapshot, result.after);
        purged = true;
        phase = "purged";
        await policy.audit({ phase, schema_sha256: plan.schema_sha256 });
        await send({ status: phase, verification: result.verification });
      } else if (
        cmd.action === "begin_install" &&
        phase === "purged" &&
        !installIntent &&
        (allowApply || completed !== null || runtimeOnly) &&
        (allowPurge || runtimeOnly)
      ) {
        await policy.audit({ phase: "node_install_intent", schema_sha256: plan.schema_sha256 });
        installIntent = true;
        if (runtimeOnly) mutated = true;
        finalVerified = false;
        phase = "installing";
        await send({ status: "install_intent_recorded" });
      } else if (
        cmd.action === "assert_fence" &&
        ["retained_verified", "purged", "installing"].includes(phase)
      ) {
        await assertTaskHistoryCompatibilityInstalled(
          db,
          plan,
          binding.pristineSchema,
          purged ? "after_purge" : "before_purge",
        );
        finalVerified = false; // Installation may follow: require fresh full readback before release.
        await send({ status: "fenced" });
      } else if (cmd.action === "release" && (!mutated || finalVerified)) {
        reject(snapshot !== null && !finalVerified, "final_readback_required");
        reject(
          (allowApply || allowPurge || runtimeOnly) &&
            (!purged || !installIntent || !finalVerified),
          "operation_incomplete",
        );
        if (mutated)
          await policy.audit({ phase: "session_verified", schema_sha256: plan.schema_sha256 });
        await send({ status: "released" });
        return;
      } else throw Error("task_cleanup_session_transition_denied");
    }
    throw Error("task_cleanup_session_transport_closed");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      const [[released]] = await db.query("SELECT RELEASE_LOCK(?) released", [LOCK]);
      reject(Number(released?.released) !== 1, "lock_release_unverified");
    } catch (error) {
      if (!failure) throw error;
      // Preserve unknown-COMMIT/DDL failure rather than masking it with a
      // secondary lost-connection error. Neither outcome permits activation.
    }
  }
}

async function main() {
  // Choose action BEFORE loading any binding/candidate/approval body.
  const mode = taskCleanupInternalMode(process.argv);
  reject(mode === null, "internal_entry_required");
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let db,
    policy,
    success = false,
    reason = null;
  try {
    const iterator = lines[Symbol.asyncIterator]();
    const first = await iterator.next();
    reject(first.done || Buffer.byteLength(first.value) > 1024 * 1024, "initial_binding_missing");
    const binding = JSON.parse(first.value);
    const fields = [
      "accountPlanSha",
      "expectedSchemaSha256",
      "identity",
      "pristineSchema",
      "pythonHashes",
      "sealedRecords",
    ];
    if (mode !== "verify")
      fields.push("manifestSha256", "moduleChangesSha256", "releaseBeforeSha256");
    const isDba = mode === "dbaRebase" || mode === "dbaRebaseCheck";
    const isRebase = mode === "rebase" || mode === "rebaseCheck" || isDba;
    if (isRebase) fields.push("rebaseOptions");
    reject(!same(Object.keys(binding).sort(), fields.sort()), "binding_fields_invalid");
    const { rebaseOptions, ...baseBinding } = binding;
    const boundaryBinding = { ...baseBinding, coordinatorPid: process.ppid };
    const rebaseExecution = isRebase
      ? taskRebaseSessionOptions(binding, process.argv[3], process.argv[5])
      : null;
    if (isDba) {
      reject(!/^[a-f0-9]{64}$/.test(process.argv[6] ?? ""), "dba_approval_hash_invalid");
      rebaseExecution.dbaApprovalSha256 = process.argv[6];
    }
    const isCompleted = mode === "completed" || mode === "completedCheck";
    const isPurgedRuntime = mode === "purgedRuntime" || mode === "purgedRuntimeCheck";
    if (
      mode === "check" ||
      mode === "rebaseCheck" ||
      mode === "dbaRebaseCheck" ||
      mode === "completedCheck" ||
      mode === "purgedRuntimeCheck"
    ) {
      await verifyTaskCleanupAuthorization(process.argv[3], process.argv[4], baseBinding);
      if (isPurgedRuntime)
        await verifyPurgedRuntimeAuthorization(
          process.argv[3],
          process.argv[5],
          boundaryBinding,
          process.argv[4],
        );
      if (isCompleted)
        await verifyCompletedTaskAuthorization(
          process.argv[3],
          process.argv[5],
          boundaryBinding,
          process.argv[4],
        );
      if (isDba) await verifyTaskDbaRebaseAuthorization(rebaseExecution, boundaryBinding);
      else if (isRebase) await verifyTaskRebaseAuthorization(rebaseExecution, boundaryBinding);
      process.stdout.write(
        JSON.stringify({ status: "approval_verified", build_sha: process.argv[3] }) + "\n",
      );
      return;
    }
    if (
      mode === "mutate" ||
      mode === "rebase" ||
      mode === "dbaRebase" ||
      mode === "completed" ||
      mode === "purgedRuntime"
    ) {
      policy = await createApprovedTaskCleanupPolicy(
        process.argv[3],
        process.argv[4],
        baseBinding,
        isPurgedRuntime
          ? { compatibilityMode: "purged_runtime" }
          : isCompleted
            ? { compatibilityMode: "completed" }
            : undefined,
      );
      if (isPurgedRuntime) {
        const factory = await createApprovedPurgedRuntimeVerifier(
          process.argv[3],
          process.argv[5],
          boundaryBinding,
          process.argv[4],
        );
        policy.attachPurgedRuntimeVerifier = factory.attach;
      }
      if (isCompleted) {
        const factory = await createApprovedCompletedTaskVerifier(
          process.argv[3],
          process.argv[5],
          boundaryBinding,
          process.argv[4],
        );
        policy.attachCompletedVerifier = factory.attach;
      }
      if (isDba)
        policy.rebaseCompatibility = (db) =>
          runApprovedTaskDbaRebase(db, rebaseExecution, boundaryBinding);
      else if (isRebase)
        policy.rebaseCompatibility = (db) =>
          runApprovedTaskRebase(db, rebaseExecution, boundaryBinding);
    }
    const e = process.env;
    reject(
      e.DB_HOST !== "127.0.0.1" || e.DB_NAME !== "product_scout" || e.DB_USER !== "product_scout",
      "target_invalid",
    );
    const mysql = await import("mysql2/promise");
    db = await mysql.default.createConnection({
      host: e.DB_HOST,
      port: Number(e.DB_PORT || 3306),
      database: e.DB_NAME,
      user: e.DB_USER,
      password: e.DB_PASSWORD,
      connectTimeout: 5000,
    });
    async function* commands() {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        reject(Buffer.byteLength(next.value) > 4096, "command_too_large");
        yield JSON.parse(next.value);
      }
    }
    // Default remains verify-only. Mutation requires independent, pinned approval
    // and preflight receipts; a loaded body can never select or escalate mode.
    await serveTaskCleanupSession(
      db,
      commands(),
      (x) => process.stdout.write(JSON.stringify(x) + "\n"),
      boundaryBinding,
      policy,
    );
    success = true;
  } catch (error) {
    reason = String(error?.message ?? "unknown");
    throw error;
  } finally {
    lines.close();
    process.stdin.pause();
    try {
      if (db) await db.end();
    } finally {
      if (policy) await policy.close(success, reason);
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    const reason = String(error?.message ?? "");
    process.stderr.write(
      (/^(?:task_cleanup_session_|task_cleanup_approval_|task_compatibility_|task_purge_|task_rebase_|task_definition_|task_completed_|task_purged_runtime_|cleanup_)[a-z0-9_]+$/.test(
        reason,
      )
        ? reason
        : "task_cleanup_session_failed") + "\n",
    );
    process.exitCode = 1;
  }
}
