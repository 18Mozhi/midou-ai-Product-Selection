import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stableTaskCleanupJson } from "../../scripts/lib/task-cleanup-approved-policy.mjs";
import { inspectAcknowledgedTaskPurge } from "../../scripts/lib/task-purged-runtime-approved-session.mjs";
const hash = (v) => createHash("sha256").update(v).digest("hex");
function fixture(change = () => {}) {
  const binding = {
    buildSha: "a".repeat(40),
    approvalSha256: "b".repeat(64),
    schemaSha256: "c".repeat(64),
    pauseOwner: "00000000-0000-4000-8000-000000000001",
  };
  const phases = [
    "approved",
    "completed_postcheck_intent",
    "completed_postcheck_verified",
    "purge_intent",
    "purged",
    "node_install_intent",
  ];
  const rows = phases.map((phase) => ({ phase, schema_sha256: binding.schemaSha256 }));
  Object.assign(rows[0], {
    build_sha: binding.buildSha,
    approval_sha256: binding.approvalSha256,
    pause_owner: binding.pauseOwner,
  });
  change(rows);
  let previous = "0".repeat(64);
  const bytes = Buffer.from(
    rows
      .map((r, sequence) => {
        const payload = { sequence, previous_sha256: previous, ...r };
        previous = hash(stableTaskCleanupJson(payload));
        return stableTaskCleanupJson({ ...payload, sha256: previous });
      })
      .join("\n") + "\n",
  );
  return { bytes, binding };
}
test("acknowledged purge stays acknowledged, unknown install intent stays unknown, no deletion capability", () => {
  const f = fixture(),
    r = inspectAcknowledgedTaskPurge(f.bytes, f.binding);
  assert.equal(r.status, "prior_purge_acknowledged");
  assert.equal(r.original_install_intent, "not_a_completed_install");
  assert.equal(r.can_execute_ddl, false);
  assert.equal(r.can_delete, false);
});
for (const [name, change] of [
  ["missing purge", (r) => r.splice(4, 1)],
  ["made-up install success", (r) => (r.at(-1).phase = "installed")],
  ["wrong pause", (r) => (r[0].pause_owner = "different")],
  ["wrong build", (r) => (r[0].build_sha = "d".repeat(40))],
  ["wrong schema", (r) => (r[4].schema_sha256 = "0".repeat(64))],
])
  test("rejects " + name + " even after the attacker recomputes outer chain", () => {
    const f = fixture(change);
    assert.throws(() => inspectAcknowledgedTaskPurge(f.bytes, f.binding), /task_purged_runtime_/);
  });
test("rejects a damaged durable chain", () => {
  const f = fixture();
  const rows = f.bytes.toString().trim().split("\n").map(JSON.parse);
  rows[3].sha256 = "0".repeat(64);
  assert.throws(
    () =>
      inspectAcknowledgedTaskPurge(
        Buffer.from(rows.map(JSON.stringify).join("\n") + "\n"),
        f.binding,
      ),
    /purge_chain_invalid/,
  );
});
