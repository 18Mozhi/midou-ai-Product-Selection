import { createHash } from "node:crypto";
import { lstat, realpath, readFile } from "node:fs/promises";
import {
  createTaskCompatibilityJournal,
  createTaskCompatibilityRebaseExecutor,
  createTaskCompatibilityDbaRebaseExecutor,
} from "./task-compatibility-runner.mjs";
import { createSequentialTaskDbaTriggerCoordinator } from "./task-dba-trigger-coordinator.mjs";
import { createTaskDbaCredentialConnector } from "./task-dba-credential-connector.mjs";
import { buildTaskProvenancePlan } from "./collection-task-provenance-plan.mjs";
import { createTaskCompleteDefinitionsVerifier } from "./task-complete-definitions.mjs";
import {
  assertAccountProductionFence,
  assertAccountProductionTarget,
} from "./account-production-fence.mjs";
import {
  readTaskCleanupNodeBoundary,
  readTaskDbaNodeBoundary,
} from "../task-cleanup-node-only-probe.mjs";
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
  return runLoadedTaskRebase(db, await loadTaskRebaseAuthorization(options, boundaryOptions));
}

// Separate programmatic entry selected before any approval body is read.
// An old approval/CLI or a field in operation JSON cannot select DBA execution.
async function loadTaskDbaRebaseAuthorization(options, boundaryOptions) {
  const { dbaApprovalSha256, ...coreOptions } = structuredClone(options);
  reject(!sha(dbaApprovalSha256), "dba_hash_invalid");
  const context = await loadTaskRebaseAuthorization(coreOptions, boundaryOptions);
  const path = context.prefix + "-dba-approval.json";
  const approved = JSON.parse((await protectedBytes(path, dbaApprovalSha256)).toString("utf8"));
  const prior = approved.prior_journals;
  reject(
    approved.protocol !== "task-dba-rebase-approval-v1" ||
      approved.action !== "task_compatibility_dba_rebase" ||
      approved.production_root !== ROOT ||
      approved.build_sha !== context.operation.buildSha ||
      approved.core_approval_sha256 !== context.approvalSha256 ||
      approved.window_start !== context.approval.window_start ||
      approved.window_end !== context.approval.window_end ||
      !sha(approved.approval_event_sha256) ||
      !/^[^\r\n\0]{1,128}$/.test(approved.approved_by ?? "") ||
      !sha(approved.identity_reference_sha256) ||
      !/^scoutops_dba_\d{8}_[a-f0-9]{8}@127\.0\.0\.1$/.test(approved.dba_account ?? "") ||
      !/^product_scout@[a-zA-Z0-9_.:-]+$/.test(approved.business_account ?? "") ||
      !/^[a-f0-9-]{36}$/.test(approved.server_uuid ?? "") ||
      !Array.isArray(prior) ||
      prior.length !== 2 ||
      prior[0]?.path !== context.originalPath ||
      prior[0]?.uncertainIndex !== 2 ||
      prior[0]?.sha256 !== context.binding.original_journal_sha256 ||
      prior[1]?.uncertainIndex !== 5 ||
      !sha(prior[1]?.sha256) ||
      !new RegExp("^" + ROOT + "/config/task-rebase-[a-f0-9]{40}-compatibility\\.jsonl$").test(
        prior[1]?.path ?? "",
      ) ||
      prior[1]?.path === context.journalPath ||
      !Number.isSafeInteger(context.boundary.coordinatorPid) ||
      context.boundary.coordinatorPid !== process.ppid,
    "dba_scope_invalid",
  );
  for (const p of prior) await protectedBytes(p.path, p.sha256);
  await protectedBytes(
    ROOT + "/config/scoutops-dba-reference.json",
    approved.identity_reference_sha256,
  );
  return { ...context, dba: { path, approved, sha256: dbaApprovalSha256 } };
}

export async function verifyTaskDbaRebaseAuthorization(options, boundaryOptions) {
  const context = await loadTaskDbaRebaseAuthorization(options, boundaryOptions);
  return { status: "dba_rebase_approval_verified", build_sha: context.operation.buildSha };
}

export async function runApprovedTaskDbaRebase(db, options, boundaryOptions) {
  return runLoadedTaskRebase(db, await loadTaskDbaRebaseAuthorization(options, boundaryOptions));
}

async function runLoadedTaskRebase(db, context) {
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
  } = context;
  const compiled = await compileAccountRetirementProduction(boundary.accountPlanSha);
  const checkFiles = async () => {
    reject(Date.now() < start || Date.now() > end, "maintenance_expired");
    await protectedBytes(approvalPath, approvalSha256);
    await protectedBytes(
      ROOT + "/config/account-release-state.json",
      approval.runtime_journal_sha256,
    );
    await protectedBytes(definitionsPath, approval.definition_snapshots_sha256);
    await protectedBytes(ROOT + "/config/release.env", approval.release_before_sha256);
    await assertAccountProductionTarget(db);
    if (context.dba) {
      await protectedBytes(context.dba.path, context.dba.sha256);
      for (const p of context.dba.approved.prior_journals) await protectedBytes(p.path, p.sha256);
      await protectedBytes(
        ROOT + "/config/scoutops-dba-reference.json",
        context.dba.approved.identity_reference_sha256,
      );
    }
  };
  const check = async () => {
    await checkFiles();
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
  const corePolicy = {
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
  };
  await stopped(db);
  let journal, dbaJournal;
  try {
    let executor;
    if (context.dba) {
      const a = context.dba.approved;
      const cfg = {
        buildSha: operation.buildSha,
        identityReferenceSha256: a.identity_reference_sha256,
        serverUuid: a.server_uuid,
        businessAccount: a.business_account,
        dbaAccount: a.dba_account,
        pristineSchema: operation.pristineSchema,
        schemaSha256: operation.expectedSchemaSha256,
        forwardSha256: operation.expectedReplacementForwardSha256,
        boundary,
        priorJournals: a.prior_journals,
      };
      const plan = buildTaskProvenancePlan(operation.pristineSchema);
      const auditPath = context.prefix + "-dba.jsonl";
      const expectedSteps = new Map(
        plan.forward_statements
          .map((sql, index) => {
            const definer = a.business_account
              .split("@")
              .map((s) => "'" + s + "'")
              .join("@");
            return [
              index,
              {
                action: "task_dba_trigger_step",
                build_sha: cfg.buildSha,
                schema_sha256: cfg.schemaSha256,
                forward_sha256: cfg.forwardSha256,
                core_binding_sha256: hash(JSON.stringify(binding)),
                identity_reference_sha256: cfg.identityReferenceSha256,
                prior_journals_sha256: hash(JSON.stringify(cfg.priorJournals)),
                boundary_sha256: hash(JSON.stringify(boundary)),
                dba_account: a.dba_account,
                business_account: a.business_account,
                server_uuid: a.server_uuid,
                index,
                sql_sha256: hash(sql),
                dba_sql_sha256: hash(
                  sql.replace(/^CREATE TRIGGER /, "CREATE DEFINER=" + definer + " TRIGGER "),
                ),
                audit_path: auditPath,
              },
            ];
          })
          .filter(([index]) => plan.forward_statements[index].startsWith("CREATE TRIGGER ")),
      );
      const connectDba = createTaskDbaCredentialConnector(
        {
          authorize: checkFiles,
          async connect(credentials) {
            const mysql = await import("mysql2/promise");
            return mysql.default.createConnection(credentials);
          },
        },
        {
          account: a.dba_account,
          serverUuid: a.server_uuid,
          referenceSha256: a.identity_reference_sha256,
        },
      );
      dbaJournal = await createTaskCompatibilityJournal(auditPath);
      const coordinator = createSequentialTaskDbaTriggerCoordinator(
        {
          journal: dbaJournal,
          connectDba,
          assertBusinessStopped: stopped,
          observeDbaStopped: readTaskDbaNodeBoundary,
          async readPriorJournals() {
            return Promise.all(a.prior_journals.map((p) => protectedBytes(p.path, p.sha256)));
          },
          async authorizeStep(actual) {
            await checkFiles();
            reject(
              JSON.stringify(actual) !== JSON.stringify(expectedSteps.get(actual?.index)),
              "dba_step_changed",
            );
            return {
              status: "dba_trigger_step_authorized",
              step_binding_sha256: hash(JSON.stringify(actual)),
            };
          },
        },
        cfg,
      );
      await coordinator.verifyInitialBoundary(db, expectedSteps.values().next().value);
      executor = createTaskCompatibilityDbaRebaseExecutor(corePolicy, coordinator);
    } else executor = createTaskCompatibilityRebaseExecutor(corePolicy);
    journal = await createTaskCompatibilityJournal(journalPath);
    return await executor(db, { ...operation, journal });
  } finally {
    try {
      if (journal) await journal.close();
    } finally {
      if (dbaJournal) await dbaJournal.close();
    }
  } // Never delete/reuse a created log, including unknown outcomes.
}
