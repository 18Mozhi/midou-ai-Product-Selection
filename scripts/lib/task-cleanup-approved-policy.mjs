import { createHash } from "node:crypto";
import { lstat, realpath, readFile, open } from "node:fs/promises";
import { createTaskCompatibilityJournal } from "./task-compatibility-runner.mjs";

const ROOT = "/www/wwwroot/ai选品";
const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const fail = (bad, code) => {
  if (bad) throw Error("task_cleanup_approval_" + code);
};
export const stableTaskCleanupJson = (v) => JSON.stringify(normalize(v));
function normalize(v) {
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, normalize(v[k])]),
    );
  return v;
}
const digest = (v) => createHash("sha256").update(v).digest("hex");
const same = (a, b) => stableTaskCleanupJson(a) === stableTaskCleanupJson(b);

async function protectedBytes(path, expected) {
  const info = await lstat(path);
  fail(
    !sha(expected) ||
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 ||
      (await realpath(path)) !== path,
    "private_file_required",
  );
  const bytes = await readFile(path);
  fail(digest(bytes) !== expected, "file_hash_changed");
  return bytes;
}

// Read-only: this validates a separately supplied operation receipt. It never
// creates an approval or promotes a candidate/preflight result into permission.
export async function verifyTaskCleanupAuthorization(build, approvalSha, binding) {
  fail(!/^[a-f0-9]{40}$/.test(build ?? "") || !sha(approvalSha), "binding_invalid");
  for (const directory of [ROOT, ROOT + "/config"]) {
    const info = await lstat(directory);
    fail(
      !info.isDirectory() ||
        info.isSymbolicLink() ||
        info.uid !== process.getuid() ||
        (info.mode & 0o022) !== 0 ||
        (await realpath(directory)) !== directory,
      "parent_untrusted",
    );
  }
  const path = ROOT + "/config/task-cleanup-approval-" + build + ".json";
  const approval = JSON.parse((await protectedBytes(path, approvalSha)).toString("utf8"));
  const now = Date.now();
  const start = Date.parse(approval.window_start),
    end = Date.parse(approval.window_end);
  fail(
    approval.protocol !== "task-cleanup-approval-v1" ||
      approval.production_root !== ROOT ||
      approval.build_sha !== build ||
      !same(approval.actions, ["compatibility", "purge_history", "node_only_restart"]) ||
      typeof approval.approved_by !== "string" ||
      !/^[^\r\n\0]{1,128}$/.test(approval.approved_by) ||
      !sha(approval.approval_event_sha256) ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      !String(approval.window_start).endsWith("Z") ||
      !String(approval.window_end).endsWith("Z") ||
      start > now ||
      end < now ||
      start >= end,
    "scope_or_window_invalid",
  );
  const expected = {
    manifest_sha256: binding.manifestSha256,
    schema_sha256: binding.expectedSchemaSha256,
    account_plan_sha256: binding.accountPlanSha,
    module_changes_sha256: binding.moduleChangesSha256,
    release_before_sha256: binding.releaseBeforeSha256,
    python_sources_sha256: digest(stableTaskCleanupJson(binding.pythonHashes)),
  };
  fail(
    Object.entries(expected).some(([k, v]) => !sha(v) || approval[k] !== v) ||
      !same(approval.python_identity, binding.identity?.python_identity),
    "version_or_python_changed",
  );
  const manifest = ROOT + "/config/account-release-" + build + "/manifest.json";
  await protectedBytes(manifest, expected.manifest_sha256);
  const preflightPath = ROOT + "/config/task-cleanup-preflight-" + build + ".json";
  const preflight = JSON.parse(
    (await protectedBytes(preflightPath, approval.preflight_sha256)).toString("utf8"),
  );
  fail(
    preflight.protocol !== "task-cleanup-preflight-v1" ||
      preflight.status !== "passed" ||
      preflight.build_sha !== build ||
      preflight.schema_sha256 !== expected.schema_sha256 ||
      preflight.manifest_sha256 !== expected.manifest_sha256 ||
      !same(
        Object.keys(preflight.checks ?? {}).sort(),
        [
          "capacity",
          "explain",
          "maintenance",
          "metadata_visibility",
          "mysql57",
          "ownership",
          "retention",
          "schema",
        ].sort(),
      ) ||
      Object.values(preflight.checks).some((v) => v !== true),
    "preflight_not_approved",
  );
  return { build, approvalSha, approval, path, start, end, preflightPath };
}

export async function createApprovedTaskCleanupPolicy(
  build,
  approvalSha,
  binding,
  { compatibilityMode = "apply" } = {},
) {
  fail(
    !["apply", "completed", "purged_runtime"].includes(compatibilityMode),
    "compatibility_mode_invalid",
  );
  const runtimeOnly = compatibilityMode === "purged_runtime";
  const completed = compatibilityMode === "completed" || runtimeOnly;
  const verified = await verifyTaskCleanupAuthorization(build, approvalSha, binding);
  fail(
    digest(await readFile(ROOT + "/config/release.env")) !== binding.releaseBeforeSha256,
    "original_release_changed",
  );
  const auditPath = ROOT + "/config/task-cleanup-" + build + "-audit.jsonl";
  const auditFile = await open(auditPath, "wx", 0o600);
  let journal,
    raw = "",
    previous = "0".repeat(64),
    sequence = 0,
    closed = false;
  const check = async () => {
    fail(closed, "policy_closed");
    const now = Date.now();
    fail(now < verified.start || now > verified.end, "maintenance_expired");
    await protectedBytes(verified.path, approvalSha);
    await protectedBytes(verified.preflightPath, verified.approval.preflight_sha256);
  };
  async function append(record) {
    fail(closed || (await readFile(auditPath, "utf8")) !== raw, "audit_drift");
    const payload = { sequence, previous_sha256: previous, ...record };
    previous = digest(stableTaskCleanupJson(payload));
    const line = stableTaskCleanupJson({ ...payload, sha256: previous }) + "\n";
    await auditFile.appendFile(line, "utf8");
    await auditFile.sync();
    raw += line;
    sequence++;
    fail((await readFile(auditPath, "utf8")) !== raw, "audit_readback_failed");
  }
  try {
    await append({
      phase: "approved",
      build_sha: build,
      approval_sha256: approvalSha,
      schema_sha256: binding.expectedSchemaSha256,
      manifest_sha256: binding.manifestSha256,
      preflight_sha256: verified.approval.preflight_sha256,
      approval_event_sha256: verified.approval.approval_event_sha256,
      pause_owner: binding.identity.pause_owner,
    });
    if (!completed)
      journal = await createTaskCompatibilityJournal(
        ROOT + "/config/task-cleanup-" + build + "-compatibility.jsonl",
      );
    const phases = new Set([
      "purged_runtime_intent",
      "purged_runtime_verified",
      "completed_postcheck_intent",
      "completed_postcheck_verified",
      "rebase_intent",
      "rebase_compatibility_verified",
      "compatibility_intent",
      "compatibility_verified",
      "purge_intent",
      "purged",
      "node_install_intent",
      "runtime_preservation_verified",
      "session_verified",
    ]);
    return {
      applyCompatibility: !completed,
      purgeHistory: !runtimeOnly,
      runtimeInstall: runtimeOnly,
      journal,
      check,
      async audit(record) {
        await check();
        fail(
          !record ||
            !same(Object.keys(record).sort(), ["phase", "schema_sha256"]) ||
            !phases.has(record.phase) ||
            record.schema_sha256 !== binding.expectedSchemaSha256,
          "audit_record_invalid",
        );
        await append(record);
      },
      async close(success = false, reason = null) {
        if (closed) return;
        const safeReason =
          typeof reason === "string" &&
          /^(?:(?:task_|cleanup_)[a-z0-9_]+|ER_[A-Z0-9_]+|ERR_[A-Z0-9_]+)$/.test(reason)
            ? reason
            : "unknown";
        try {
          await append({
            phase: success ? "closed" : "interrupted",
            ...(!success && reason !== null ? { reason: safeReason } : {}),
          });
        } finally {
          closed = true;
          try {
            if (journal) await journal.close();
          } finally {
            await auditFile.close();
          }
        }
      },
    };
  } catch (error) {
    try {
      if (journal) await journal.close();
    } finally {
      await auditFile.close();
    }
    // Do not delete or reuse any created audit/journal, even on setup failure.
    throw error;
  }
}
