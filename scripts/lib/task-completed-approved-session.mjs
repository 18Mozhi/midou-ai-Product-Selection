import { createHash } from "node:crypto";
import { lstat, realpath, readFile } from "node:fs/promises";
import { buildTaskProvenancePlan } from "./collection-task-provenance-plan.mjs";
import {
  createCompletedTaskCompatibilityVerifier,
  inspectCompletedTaskCompatibilityJournal,
} from "./task-completed-compatibility.mjs";
import { createTaskCompleteDefinitionsVerifier } from "./task-complete-definitions.mjs";
import { projectTaskCompleteDefinitions } from "./task-definition-projection.mjs";
import { captureTaskCompatibilityPreservation } from "./task-cleanup-preservation.mjs";
import { assertTaskHistoryCompatibilityInstalled } from "./collection-task-history-purge.mjs";
import { verifyAccountRuntimeOwnership } from "./account-runtime-ownership.mjs";
import { stableTaskCleanupJson } from "./task-cleanup-approved-policy.mjs";

const ROOT = "/www/wwwroot/ai选品",
  digest = (v) => createHash("sha256").update(v).digest("hex"),
  hash = (v) => digest(JSON.stringify(v));
const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
  build = (v) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const reject = (bad, why) => {
  if (bad) throw Error("task_completed_approval_" + why);
};
async function protectedBytes(path, expected) {
  reject(!sha(expected), "hash_invalid");
  for (const dir of [ROOT, ROOT + "/config"]) {
    const s = await lstat(dir);
    reject(
      !s.isDirectory() ||
        s.isSymbolicLink() ||
        s.uid !== process.getuid() ||
        (s.mode & 0o022) !== 0 ||
        (await realpath(dir)) !== dir,
      "parent_untrusted",
    );
  }
  const s = await lstat(path);
  reject(
    !s.isFile() ||
      s.isSymbolicLink() ||
      s.nlink !== 1 ||
      s.uid !== process.getuid() ||
      (s.mode & 0o077) !== 0 ||
      s.size > 16 * 1024 * 1024 ||
      (await realpath(path)) !== path,
    "private_file_required",
  );
  const raw = await readFile(path);
  reject(digest(raw) !== expected, "file_changed");
  return raw;
}
function chained(raw, stable = false) {
  const lines = raw.toString("utf8").trimEnd().split("\n"),
    rows = lines.map((x) => JSON.parse(x));
  rows.forEach((r, i) => {
    const { sha256, ...payload } = r;
    reject(
      r.sequence !== i ||
        r.previous_sha256 !==
          (i ? (stable ? rows[i - 1].sha256 : digest(lines[i - 1])) : "0".repeat(64)) ||
        (stable && sha256 !== digest(stableTaskCleanupJson(payload))),
      "provenance_chain_invalid",
    );
  });
  return rows;
}
// Pure validator also exercised by local tests. Files/hashes are independently
// approved; operation data cannot change the action or select SQL execution.
export function validateCompletedTaskProvenance(approval, boundary, files) {
  const a = approval;
  reject(
    !build(a.original_build_sha) ||
      !build(a.build_sha) ||
      a.protocol !== "task-completed-postcheck-approval-v1" ||
      a.action !== "completed_compatibility_postcheck_then_cleanup" ||
      a.production_root !== ROOT ||
      a.boundary_sha256 !== hash(boundary) ||
      !sha(a.cleanup_approval_sha256) ||
      !sha(a.approval_event_sha256) ||
      !/^[^\r\n\0]{1,128}$/.test(a.approved_by ?? ""),
    "scope_invalid",
  );
  const start = Date.parse(a.window_start),
    end = Date.parse(a.window_end);
  reject(
    !String(a.window_start).endsWith("Z") ||
      !String(a.window_end).endsWith("Z") ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start >= end ||
      Date.now() < start ||
      Date.now() > end,
    "maintenance_expired",
  );
  const plan = buildTaskProvenancePlan(boundary.pristineSchema);
  const options = {
    pristineSchema: boundary.pristineSchema,
    schemaSha256: boundary.expectedSchemaSha256,
    journalSha256: a.provenance.completed_journal.sha256,
    beforePreservationSha256: a.before_preservation_sha256,
    forwardSha256: a.forward_sha256,
  };
  const proof = inspectCompletedTaskCompatibilityJournal(files.completed_journal, options);
  const cleanup = chained(files.cleanup_audit, true);
  reject(
    cleanup[0]?.phase !== "approved" ||
      cleanup[0].build_sha !== a.original_build_sha ||
      cleanup[0].pause_owner !== boundary.identity.pause_owner ||
      cleanup.at(-1)?.phase !== "interrupted",
    "original_pause_unverified",
  );
  const dba = chained(files.dba_audit),
    indexes = plan.forward_statements.flatMap((sql, i) =>
      sql.startsWith("CREATE TRIGGER ") ? [i] : [],
    );
  reject(
    indexes.length !== 26 ||
      JSON.stringify(dba.filter((x) => x.phase === "verified").map((x) => x.index)) !==
        JSON.stringify(indexes),
    "trigger_receipts_unverified",
  );
  const closed = chained(files.closed_audit);
  reject(
    closed.at(-1)?.phase !== "closed_verified" ||
      closed.at(-1).status !== "locked_usage_verified" ||
      closed.at(-1).account_safe !== true,
    "account_closure_unverified",
  );
  const core = JSON.parse(files.core_approval),
    dbaApproval = JSON.parse(files.dba_approval),
    maintenance = JSON.parse(files.maintenance_approval);
  const first = JSON.parse(files.completed_journal.toString("utf8").split("\n")[0]);
  reject(
    core.build_sha !== a.original_build_sha ||
      core.action !== "task_compatibility_rebase" ||
      dbaApproval.core_approval_sha256 !== a.provenance.core_approval.sha256 ||
      maintenance.dba_approval_sha256 !== a.provenance.dba_approval.sha256 ||
      first.binding_sha256 !== core.binding_sha256 ||
      first.original_journal_sha256 !== dbaApproval.prior_journals?.[0]?.sha256,
    "original_approvals_unverified",
  );
  const snapshots = JSON.parse(files.definitions);
  const projection = projectTaskCompleteDefinitions({
    before: snapshots.before?.snapshot,
    expectedBeforeSha256: snapshots.before?.sha256,
    pristineSchema: boundary.pristineSchema,
    expectedSchemaSha256: boundary.expectedSchemaSha256,
  });
  reject(
    projection.after.sha256 !== a.after_definitions_sha256 ||
      snapshots.after?.sha256 !== projection.after.sha256 ||
      hash(snapshots.after.snapshot) !== projection.after.sha256,
    "complete_definitions_unverified",
  );
  return { options, proof, snapshots, start, end };
}
async function load(buildSha, approvalSha, boundary, cleanupApprovalSha) {
  reject(!build(buildSha) || !sha(approvalSha), "binding_invalid");
  const path = ROOT + "/config/task-completed-" + buildSha + "-approval.json";
  const a = JSON.parse((await protectedBytes(path, approvalSha)).toString("utf8"));
  reject(
    a.build_sha !== buildSha || a.cleanup_approval_sha256 !== cleanupApprovalSha || !a.provenance,
    "current_approval_changed",
  );
  const old = ROOT + "/config/task-rebase-" + a.original_build_sha;
  const expected = {
    completed_journal: old + "-compatibility.jsonl",
    cleanup_audit: ROOT + "/config/task-cleanup-" + a.original_build_sha + "-audit.jsonl",
    dba_audit: old + "-dba.jsonl",
    closed_audit: old + "-dba-maintenance.jsonl",
    core_approval: old + "-approval.json",
    dba_approval: old + "-dba-approval.json",
    maintenance_approval: old + "-dba-maintenance-approval.json",
    runtime_journal: ROOT + "/config/account-release-state.json",
    definitions: ROOT + "/config/task-completed-" + buildSha + "-definitions.json",
  };
  reject(
    JSON.stringify(Object.keys(a.provenance).sort()) !==
      JSON.stringify(Object.keys(expected).sort()),
    "provenance_fields_invalid",
  );
  const files = {};
  for (const [k, p] of Object.entries(expected)) {
    reject(a.provenance[k]?.path !== p, "provenance_path_invalid");
    files[k] = await protectedBytes(p, a.provenance[k].sha256);
  }
  const prior = JSON.parse(files.dba_approval).prior_journals;
  reject(
    !Array.isArray(prior) ||
      prior.length !== 2 ||
      prior[0].uncertainIndex !== 2 ||
      prior[1].uncertainIndex !== 5,
    "prior_unknown_bindings_invalid",
  );
  for (const [i, item] of prior.entries()) {
    reject(
      !new RegExp(
        "^" +
          ROOT +
          "/config/task-" +
          (i === 0 ? "cleanup" : "rebase") +
          "-[a-f0-9]{40}-compatibility\\.jsonl$",
      ).test(item.path ?? ""),
      "prior_path_invalid",
    );
    await protectedBytes(item.path, item.sha256);
  }
  const validated = validateCompletedTaskProvenance(a, boundary, files);
  return { ...validated, a, path, files };
}
export async function verifyCompletedTaskAuthorization(
  buildSha,
  approvalSha,
  boundary,
  cleanupApprovalSha,
) {
  await load(buildSha, approvalSha, structuredClone(boundary), cleanupApprovalSha);
  return { status: "completed_postcheck_approval_verified" };
}
export async function createApprovedCompletedTaskVerifier(
  buildSha,
  approvalSha,
  boundary,
  cleanupApprovalSha,
) {
  const binding = structuredClone(boundary),
    c = await load(buildSha, approvalSha, binding, cleanupApprovalSha);
  const authorize = async () => {
    await load(buildSha, approvalSha, binding, cleanupApprovalSha);
  };
  // Fence passed by the live session is captured as a real function, never loaded
  // from JSON. It owns the same advisory lock, process identity and SQL session.
  return Object.freeze({
    async attach(assertFence) {
      reject(typeof assertFence !== "function", "live_fence_required");
      const definitions = createTaskCompleteDefinitionsVerifier({
        ...c.snapshots,
        assertStable: assertFence,
      });
      const plan = buildTaskProvenancePlan(binding.pristineSchema);
      const policy = {
        authorize,
        readOriginalJournal: () =>
          protectedBytes(
            c.a.provenance.completed_journal.path,
            c.a.provenance.completed_journal.sha256,
          ),
        assertWritersStopped: assertFence,
        verifyDefinitions: (db) =>
          definitions(db, {
            phase: "after",
            expected_sha256: c.a.after_definitions_sha256,
            binding: { after_definitions_sha256: c.a.after_definitions_sha256 },
          }),
        verifyHistory: (db) =>
          assertTaskHistoryCompatibilityInstalled(db, plan, binding.pristineSchema),
        verifyOwnership: async (db) => {
          const [[row]] = await db.query(
            "SELECT source_run_id FROM account_ownership_cutover WHERE slot='current' AND contract_version=25",
          );
          const r = await verifyAccountRuntimeOwnership(db, row?.source_run_id, {
            assertWritersStopped: assertFence,
          });
          reject(r.status !== "runtime_ownership_verified", "ownership_unverified");
        },
        captureAfter: (db) =>
          captureTaskCompatibilityPreservation(db, {
            evidenceRoot: ROOT + "/runtime/evidence",
            assertFence,
            stage: "after",
          }),
      };
      const verifier = createCompletedTaskCompatibilityVerifier(policy, c.options);
      return {
        verify: verifier.verify,
        checkAuthorization: authorize,
        checkDefinitions: async (db) => {
          await authorize();
          return policy.verifyDefinitions(db);
        },
      };
    },
  });
}
