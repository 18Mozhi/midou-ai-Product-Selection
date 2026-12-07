import { createHash } from "node:crypto";
import { lstat, realpath, readFile } from "node:fs/promises";
import { validateCompletedTaskProvenance } from "./task-completed-approved-session.mjs";
import { stableTaskCleanupJson } from "./task-cleanup-approved-policy.mjs";
import { createTaskCompleteDefinitionsVerifier } from "./task-complete-definitions.mjs";
import { buildTaskProvenancePlan } from "./collection-task-provenance-plan.mjs";
import { assertTaskHistoryCompatibilityInstalled } from "./collection-task-history-purge.mjs";
import {
  capturePurgedTaskOriginalPreservation,
  comparePurgedTaskOriginalPreservation,
  captureTaskCleanupPreservation,
  verifyTaskCleanupResult,
} from "./task-cleanup-preservation.mjs";
const ROOT = "/www/wwwroot/ai选品",
  digest = (v) => createHash("sha256").update(v).digest("hex"),
  hash = (v) => digest(JSON.stringify(v));
const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
  build = (v) => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const reject = (bad, why) => {
  if (bad) throw Error("task_purged_runtime_" + why);
};
async function protectedBytes(path, expected) {
  reject(!sha(expected) || !path.startsWith(ROOT + "/config/"), "pin_invalid");
  for (const directory of [ROOT, ROOT + "/config"]) {
    const s = await lstat(directory);
    reject(
      !s.isDirectory() ||
        s.isSymbolicLink() ||
        s.uid !== process.getuid() ||
        (s.mode & 0o022) !== 0 ||
        (await realpath(directory)) !== directory,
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
  const bytes = await readFile(path);
  reject(digest(bytes) !== expected, "file_changed");
  return bytes;
}
export function inspectAcknowledgedTaskPurge(
  bytes,
  { buildSha, approvalSha256, schemaSha256, pauseOwner } = {},
) {
  const lines = Buffer.from(bytes).toString("utf8").trimEnd().split("\n");
  const rows = lines.map((line) => JSON.parse(line));
  const phases = [
    "approved",
    "completed_postcheck_intent",
    "completed_postcheck_verified",
    "purge_intent",
    "purged",
    "node_install_intent",
  ];
  reject(
    JSON.stringify(rows.map((r) => r.phase)) !== JSON.stringify(phases),
    "purge_receipts_invalid",
  );
  rows.forEach((r, i) => {
    const { sha256, ...payload } = r;
    reject(
      r.sequence !== i ||
        r.previous_sha256 !== (i ? rows[i - 1].sha256 : "0".repeat(64)) ||
        sha256 !== digest(stableTaskCleanupJson(payload)) ||
        r.schema_sha256 !== schemaSha256,
      "purge_chain_invalid",
    );
  });
  reject(
    rows[0].build_sha !== buildSha ||
      rows[0].approval_sha256 !== approvalSha256 ||
      rows[0].pause_owner !== pauseOwner,
    "purge_binding_changed",
  );
  return {
    status: "prior_purge_acknowledged",
    original_install_intent: "not_a_completed_install",
    can_execute_ddl: false,
    can_delete: false,
  };
}
async function load(buildSha, pin, boundary, cleanupSha) {
  reject(!build(buildSha) || !sha(pin), "binding_invalid");
  const path = ROOT + "/config/task-purged-runtime-" + buildSha + "-approval.json";
  const raw = await protectedBytes(path, pin),
    a = JSON.parse(raw);
  reject(
    a.protocol !== "task-purged-runtime-approval-v1" ||
      a.action !== "task_purged_runtime_only" ||
      a.production_root !== ROOT ||
      a.build_sha !== buildSha ||
      a.cleanup_approval_sha256 !== cleanupSha ||
      a.boundary_sha256 !== hash(boundary) ||
      !build(a.previous_completed_build_sha) ||
      !Number.isSafeInteger(a.previous_coordinator_pid) ||
      a.previous_coordinator_pid <= 0 ||
      !sha(a.approval_event_sha256) ||
      a.runtime_owner?.user !== "www" ||
      !Number.isSafeInteger(a.runtime_owner.uid) ||
      a.runtime_owner.uid <= 0 ||
      !Number.isSafeInteger(a.runtime_owner.gid) ||
      a.runtime_owner.gid <= 0,
    "scope_invalid",
  );
  const start = Date.parse(a.window_start),
    end = Date.parse(a.window_end);
  const window = () =>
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
  window();
  const old = a.previous_completed_build_sha;
  const expected = {
    completed_approval: ROOT + "/config/task-completed-" + old + "-approval.json",
    cleanup_approval: ROOT + "/config/task-cleanup-approval-" + old + ".json",
    purge_audit: ROOT + "/config/task-cleanup-" + old + "-audit.jsonl",
  };
  reject(
    JSON.stringify(Object.keys(a.provenance ?? {}).sort()) !==
      JSON.stringify(Object.keys(expected).sort()),
    "provenance_fields_invalid",
  );
  const pins = new Map([[path, pin]]),
    files = {};
  for (const [name, p] of Object.entries(expected)) {
    const item = a.provenance[name];
    reject(item?.path !== p, "provenance_path_invalid");
    files[name] = await protectedBytes(p, item.sha256);
    pins.set(p, item.sha256);
  }
  const previous = JSON.parse(files.completed_approval),
    cleanup = JSON.parse(files.cleanup_approval),
    oldFiles = {};
  reject(
    previous.build_sha !== old ||
      previous.cleanup_approval_sha256 !== a.provenance.cleanup_approval.sha256 ||
      cleanup.schema_sha256 !== boundary.expectedSchemaSha256 ||
      cleanup.account_plan_sha256 !== boundary.accountPlanSha ||
      cleanup.release_before_sha256 !== boundary.releaseBeforeSha256 ||
      cleanup.python_sources_sha256 !== digest(stableTaskCleanupJson(boundary.pythonHashes)) ||
      JSON.stringify(cleanup.python_identity) !== JSON.stringify(boundary.identity.python_identity),
    "prior_approval_changed",
  );
  const prefix = ROOT + "/config/task-rebase-" + previous.original_build_sha;
  const oldPaths = {
    completed_journal: prefix + "-compatibility.jsonl",
    cleanup_audit: ROOT + "/config/task-cleanup-" + previous.original_build_sha + "-audit.jsonl",
    dba_audit: prefix + "-dba.jsonl",
    closed_audit: prefix + "-dba-maintenance.jsonl",
    core_approval: prefix + "-approval.json",
    dba_approval: prefix + "-dba-approval.json",
    maintenance_approval: prefix + "-dba-maintenance-approval.json",
    runtime_journal: ROOT + "/config/account-release-state.json",
    definitions: ROOT + "/config/task-completed-" + old + "-definitions.json",
  };
  reject(
    JSON.stringify(Object.keys(previous.provenance ?? {}).sort()) !==
      JSON.stringify(Object.keys(oldPaths).sort()),
    "prior_provenance_invalid",
  );
  for (const [name, p] of Object.entries(oldPaths)) {
    const item = previous.provenance[name];
    reject(item?.path !== p, "prior_path_invalid");
    oldFiles[name] = await protectedBytes(p, item.sha256);
    pins.set(p, item.sha256);
  }
  const oldBoundary = {
    ...boundary,
    manifestSha256: cleanup.manifest_sha256,
    moduleChangesSha256: cleanup.module_changes_sha256,
    releaseBeforeSha256: cleanup.release_before_sha256,
    coordinatorPid: a.previous_coordinator_pid,
  };
  const completed = validateCompletedTaskProvenance(previous, oldBoundary, oldFiles);
  const prior = JSON.parse(oldFiles.dba_approval).prior_journals;
  reject(
    !Array.isArray(prior) ||
      prior.length !== 2 ||
      prior[0].uncertainIndex !== 2 ||
      prior[1].uncertainIndex !== 5,
    "unknown_journals_invalid",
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
      "unknown_path_invalid",
    );
    await protectedBytes(item.path, item.sha256);
    pins.set(item.path, item.sha256);
  }
  inspectAcknowledgedTaskPurge(files.purge_audit, {
    buildSha: old,
    approvalSha256: a.provenance.cleanup_approval.sha256,
    schemaSha256: boundary.expectedSchemaSha256,
    pauseOwner: boundary.identity.pause_owner,
  });
  // Freeze validated semantics once; every live fence still rechecks every original
  // byte pin and private metadata. Re-parsing/compiling them per SQL is unnecessary.
  const authorize = async () => {
    window();
    for (const [p, s] of pins) await protectedBytes(p, s);
  };
  return { a, completed, authorize };
}
export async function verifyPurgedRuntimeAuthorization(buildSha, pin, boundary, cleanupSha) {
  await load(buildSha, pin, structuredClone(boundary), cleanupSha);
  return { status: "purged_runtime_approval_verified" };
}
export async function createApprovedPurgedRuntimeVerifier(buildSha, pin, boundary, cleanupSha) {
  const b = structuredClone(boundary),
    c = await load(buildSha, pin, b, cleanupSha);
  return Object.freeze({
    async attach(fence) {
      reject(typeof fence !== "function", "live_fence_required");
      let attempted = false;
      const definitions = createTaskCompleteDefinitionsVerifier({
        ...c.completed.snapshots,
        assertStable: fence,
      });
      const checkDefinitions = (db) =>
        definitions(db, {
          phase: "after",
          expected_sha256: c.a.after_definitions_sha256,
          binding: { after_definitions_sha256: c.a.after_definitions_sha256 },
        });
      const plan = buildTaskProvenancePlan(b.pristineSchema),
        history = (db) =>
          assertTaskHistoryCompatibilityInstalled(db, plan, b.pristineSchema, "after_purge");
      return {
        checkAuthorization: c.authorize,
        checkDefinitions,
        async verify(db) {
          reject(attempted, "no_automatic_replay");
          attempted = true;
          await c.authorize();
          await fence();
          await checkDefinitions(db);
          await history(db);
          const original = await capturePurgedTaskOriginalPreservation(db, {
            evidenceRoot: ROOT + "/runtime/evidence",
            assertFence: fence,
          });
          const preservedOriginal = comparePurgedTaskOriginalPreservation(
            c.completed.proof.before,
            original,
          );
          await c.authorize();
          await history(db);
          await checkDefinitions(db);
          const snapshot = await captureTaskCleanupPreservation(db, {
            evidenceRoot: ROOT + "/runtime/evidence",
            assertFence: fence,
          });
          verifyTaskCleanupResult(snapshot, snapshot);
          await history(db);
          await checkDefinitions(db);
          await fence();
          await c.authorize();
          return {
            status: "purged_runtime_state_verified",
            executed_statements: 0,
            executed_dml: 0,
            execution_tables_empty: 9,
            preserved_original: preservedOriginal,
            snapshot,
            can_delete: false,
          };
        },
      };
    },
  });
}
