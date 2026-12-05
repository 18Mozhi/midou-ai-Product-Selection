import { createHash } from "node:crypto";
import { lstat, realpath, readFile } from "node:fs/promises";
import {
  createTaskCompatibilityJournal,
  createTaskCompatibilityRebaseExecutor,
} from "./task-compatibility-runner.mjs";
import { createTaskCompleteDefinitionsVerifier } from "./task-complete-definitions.mjs";
import {
  assertAccountProductionFence,
  assertAccountProductionTarget,
} from "./account-production-fence.mjs";
import { readTaskCleanupNodeBoundary } from "../task-cleanup-node-only-probe.mjs";
import { assertTaskCleanupStoppedBoundary } from "../serve-task-cleanup-node-only.mjs";
import { compileAccountRetirementProduction } from "../plan-account-retirement-production.mjs";
import { verifyInstalledAccountRuntime } from "../serve-account-production-evidence-suffix.mjs";
import { verifyAccountRuntimeOwnership } from "./account-runtime-ownership.mjs";

const ROOT = "/www/wwwroot/ai选品";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const build = (value) => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const reject = (condition, reason) => {
  if (condition) throw Error("task_rebase_approval_" + reason);
};
async function protectedBytes(path, expected) {
  reject(!sha(expected), "hash_invalid");
  const info = await lstat(path);
  reject(
    !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid() ||
      ((info.mode & 0o077) !== 0 &&
        !(path === ROOT + "/config/release.env" && (info.mode & 0o777) === 0o640)) ||
      (await realpath(path)) !== path ||
      info.size > 16 * 1024 * 1024,
    "private_file_required",
  );
  const bytes = await readFile(path);
  reject(hash(bytes) !== expected, "file_changed");
  return bytes;
}

// Explicit rebase capability; caller CLI must select its mode before loading any body.
// The function fixes the rebase action before loading any external operation body.
async function loadTaskRebaseAuthorization(options, boundaryOptions) {
  const execution = structuredClone(options);
  const boundary = structuredClone(boundaryOptions);
  const { approvalSha256, ...operation } = execution;
  reject(
    !build(operation.buildSha) ||
      !sha(approvalSha256) ||
      !sha(boundary?.accountPlanSha) ||
      !/^\d+$/.test(boundary?.sealedRecords ?? ""),
    "binding_invalid",
  );
  const prefix = ROOT + "/config/task-rebase-" + operation.buildSha;
  const approvalPath = prefix + "-approval.json";
  for (const directory of [ROOT, ROOT + "/config"]) {
    const info = await lstat(directory);
    reject(
      !info.isDirectory() ||
        info.isSymbolicLink() ||
        info.uid !== process.getuid() ||
        (info.mode & 0o022) !== 0 ||
        (await realpath(directory)) !== directory,
      "parent_untrusted",
    );
  }
  const approval = JSON.parse(
    (await protectedBytes(approvalPath, approvalSha256)).toString("utf8"),
  );
  reject(
    approval.protocol !== "task-rebase-approval-v2" ||
      approval.action !== "task_compatibility_rebase" ||
      approval.production_root !== ROOT ||
      approval.build_sha !== operation.buildSha ||
      !build(approval.original_build_sha) ||
      !sha(approval.runtime_journal_sha256) ||
      approval.runtime_journal_sha256 !== operation.expectedRuntimeJournalSha256 ||
      !sha(approval.binding_sha256) ||
      !sha(approval.boundary_sha256) ||
      !sha(approval.definition_snapshots_sha256) ||
      !sha(approval.release_before_sha256) ||
      !sha(approval.approval_event_sha256) ||
      typeof approval.approved_by !== "string" ||
      !/^[^\r\n\0]{1,128}$/.test(approval.approved_by),
    "scope_invalid",
  );
  reject(
    hash(JSON.stringify(boundary)) !== approval.boundary_sha256 ||
      operation.evidenceRoot !== ROOT + "/runtime/evidence",
    "boundary_changed",
  );
  const start = Date.parse(approval.window_start),
    end = Date.parse(approval.window_end);
  reject(
    !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      !String(approval.window_start).endsWith("Z") ||
      !String(approval.window_end).endsWith("Z") ||
      start >= end,
    "window_invalid",
  );
  const originalPath =
    ROOT + "/config/task-cleanup-" + approval.original_build_sha + "-compatibility.jsonl";
  const definitionsPath = prefix + "-definitions.json";
  reject(Date.now() < start || Date.now() > end, "maintenance_expired");
  const snapshots = JSON.parse(
    (await protectedBytes(definitionsPath, approval.definition_snapshots_sha256)).toString("utf8"),
  );
  createTaskCompleteDefinitionsVerifier({ ...snapshots, assertStable: async () => {} });
  reject(
    snapshots.before?.sha256 !== operation.expectedBeforeDefinitionsSha256 ||
      snapshots.after?.sha256 !== operation.expectedAfterDefinitionsSha256,
    "definition_binding_invalid",
  );
  await protectedBytes(ROOT + "/config/release.env", approval.release_before_sha256);
  // Bind the independently approved new path before exclusive creation. No old log write handle.
  const journalPath = prefix + "-compatibility.jsonl";
  const binding = {
    new_journal_path: journalPath,
    evidence_root: operation.evidenceRoot,
    action: "task_compatibility_rebase",
    build_sha: operation.buildSha,
    schema_sha256: operation.expectedSchemaSha256,
    original_journal_sha256: operation.reconciliationInput?.expectedJournalSha256,
    original_forward_sha256: operation.reconciliationInput?.expectedForwardSha256,
    replacement_forward_sha256: operation.expectedReplacementForwardSha256,
    before_definitions_sha256: operation.expectedBeforeDefinitionsSha256,
    after_definitions_sha256: operation.expectedAfterDefinitionsSha256,
  };
  reject(hash(JSON.stringify(binding)) !== approval.binding_sha256, "execution_changed");
  await protectedBytes(originalPath, binding.original_journal_sha256);
  await protectedBytes(
    ROOT + "/config/account-release-state.json",
    approval.runtime_journal_sha256,
  );
  return {
    operation,
    boundary,
    approvalSha256,
    prefix,
    approvalPath,
    approval,
    start,
    end,
    originalPath,
    definitionsPath,
    snapshots,
    journalPath,
    binding,
  };
}

// Read-only pre-stop check; never creates an audit, journal, connection or approval.
export async function verifyTaskRebaseAuthorization(options, boundaryOptions) {
  const context = await loadTaskRebaseAuthorization(options, boundaryOptions);
  return { status: "rebase_approval_verified", build_sha: context.operation.buildSha };
}

export async function runApprovedTaskRebase(db, options, boundaryOptions) {
  const {
    operation,
    boundary,
    approvalSha256,
    approvalPath,
    approval,
    start,
    end,
    originalPath,
    definitionsPath,
    snapshots,
    journalPath,
    binding,
  } = await loadTaskRebaseAuthorization(options, boundaryOptions);
  const compiled = await compileAccountRetirementProduction(boundary.accountPlanSha);
  const check = async () => {
    reject(Date.now() < start || Date.now() > end, "maintenance_expired");
    await protectedBytes(approvalPath, approvalSha256);
    await protectedBytes(
      ROOT + "/config/account-release-state.json",
      approval.runtime_journal_sha256,
    );
    await protectedBytes(definitionsPath, approval.definition_snapshots_sha256);
    await protectedBytes(ROOT + "/config/release.env", approval.release_before_sha256);
    await assertAccountProductionTarget(db);
    await assertAccountProductionFence(db, "task_rebase_approval_fence_lost");
  };
  const stopped = async (connection) => {
    reject(connection !== db, "connection_changed");
    await check();
    assertTaskCleanupStoppedBoundary(
      await readTaskCleanupNodeBoundary(db, { coordinatorPid: boundary.coordinatorPid ?? null }),
      boundary,
    );
    await verifyInstalledAccountRuntime(db, compiled.plan, boundary.sealedRecords);
    await check();
  };
  await stopped(db);
  const verifyDefinitions = createTaskCompleteDefinitionsVerifier({
    ...snapshots,
    assertStable: check,
  });
  const executor = createTaskCompatibilityRebaseExecutor({
    async authorize(connection, actual) {
      reject(
        connection !== db || hash(JSON.stringify(actual)) !== approval.binding_sha256,
        "execution_changed",
      );
      await check();
      return { status: "authorized", binding_sha256: approval.binding_sha256 };
    },
    assertWritersStopped: stopped,
    async verifyOwnership(connection) {
      await stopped(connection);
      const [[cutover]] = await db.query(
        "SELECT source_run_id FROM account_ownership_cutover WHERE slot='current' AND contract_version=25",
      );
      const proof = await verifyAccountRuntimeOwnership(db, cutover?.source_run_id, {
        assertWritersStopped: () => stopped(db),
      });
      await stopped(db);
      return proof;
    },
    verifyDefinitions,
    async readOriginalJournal(connection) {
      reject(connection !== db, "connection_changed");
      await check();
      return protectedBytes(originalPath, binding.original_journal_sha256);
    },
  });
  await stopped(db);
  const journal = await createTaskCompatibilityJournal(journalPath);
  try {
    return await executor(db, { ...operation, journal });
  } finally {
    await journal.close();
  } // Never delete/reuse a created log, including unknown outcomes.
}
