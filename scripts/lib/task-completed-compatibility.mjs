import { createHash } from "node:crypto";
import { buildTaskProvenancePlan } from "./collection-task-provenance-plan.mjs";
import { compareTaskCompatibilityPreservation } from "./task-cleanup-preservation.mjs";

const digest = (v) => createHash("sha256").update(v).digest("hex");
const hash = (v) => digest(JSON.stringify(v));
const sha = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const reject = (bad, code) => {
  if (bad) throw Error("task_completed_" + code);
};

// Pure inspection. Never opens a journal for writing and never returns an SQL executor.
export function inspectCompletedTaskCompatibilityJournal(bytes, options) {
  const cfg = structuredClone(options);
  reject(
    !(bytes instanceof Uint8Array) ||
      bytes.byteLength > 16 * 1024 * 1024 ||
      !sha(cfg?.journalSha256) ||
      !sha(cfg?.beforePreservationSha256),
    "journal_binding_invalid",
  );
  const raw = Buffer.from(bytes);
  reject(
    digest(raw) !== cfg.journalSha256 || !raw.toString("utf8").endsWith("\n"),
    "journal_changed",
  );
  let lines, records;
  try {
    lines = raw.toString("utf8").trimEnd().split("\n");
    records = lines.map((line) => JSON.parse(line));
  } catch {
    throw Error("task_completed_journal_invalid");
  }
  reject(records.length !== 185, "receipt_count_invalid");
  records.forEach((row, i) =>
    reject(
      row.sequence !== i || row.previous_sha256 !== (i ? digest(lines[i - 1]) : "0".repeat(64)),
      "journal_chain_invalid",
    ),
  );
  const first = records[0],
    adopted = records[1],
    last = records.at(-1);
  reject(
    first.kind !== "rebase_begin" ||
      first.protocol !== "task_compatibility_rebase_v1" ||
      !sha(first.binding_sha256) ||
      !sha(first.original_journal_sha256) ||
      first.original_uncertain_step !== 2 ||
      first.original_uncertain_execution !== "unknown" ||
      first.before?.compatibility_phase !== "before" ||
      hash(first.before) !== cfg.beforePreservationSha256 ||
      adopted.kind !== "state_adopted" ||
      adopted.semantics !== "observed_state_not_execution_claim" ||
      adopted.original_uncertain_execution !== "unknown" ||
      JSON.stringify(adopted.indices) !== "[0,1,2,3,4]" ||
      last.kind !== "interrupted" ||
      last.completed_steps !== 91 ||
      last.uncertain_step !== null,
    "not_a_completed_postcheck_failure",
  );
  const plan = buildTaskProvenancePlan(cfg.pristineSchema);
  reject(
    plan.forward_statements.length !== 96 ||
      !sha(cfg.forwardSha256) ||
      hash(plan.forward_statements) !== cfg.forwardSha256 ||
      plan.schema_sha256 !== cfg.schemaSha256,
    "original_forward_changed",
  );
  for (let index = 5; index < 96; index++) {
    const offset = 2 + (index - 5) * 2;
    for (const [delta, kind] of [
      [0, "started"],
      [1, "verified"],
    ]) {
      const row = records[offset + delta];
      reject(
        row.kind !== kind ||
          row.index !== index ||
          row.sha256 !== digest(plan.forward_statements[index]),
        "statement_receipt_changed",
      );
    }
  }
  return Object.freeze({
    status: "completed_statement_receipts_verified",
    completed_statements: 91,
    executed_statements: 0,
    original_terminal_kind: "interrupted",
    uncertain_step: null,
    journal_sha256: cfg.journalSha256,
    before: structuredClone(first.before),
    before_preservation_sha256: cfg.beforePreservationSha256,
    can_purge: false,
  });
}

// The independent caller captures real readers/fences, not booleans in an operation JSON.
// There is deliberately no query/executeMigration/DDL capability in this policy.
export function createCompletedTaskCompatibilityVerifier(policy, options) {
  const methods = [
    "authorize",
    "readOriginalJournal",
    "assertWritersStopped",
    "verifyDefinitions",
    "verifyOwnership",
    "verifyHistory",
    "captureAfter",
  ];
  reject(
    !policy || methods.some((name) => typeof policy[name] !== "function"),
    "independent_policy_required",
  );
  const calls = Object.fromEntries(methods.map((name) => [name, policy[name].bind(policy)]));
  const cfg = structuredClone(options);
  let attempted = false;
  return Object.freeze({
    async verify(db) {
      reject(attempted, "no_automatic_replay");
      attempted = true;
      const check = async () => {
        await calls.authorize();
        return inspectCompletedTaskCompatibilityJournal(await calls.readOriginalJournal(), cfg);
      };
      const before = await check();
      await calls.assertWritersStopped(db);
      await calls.verifyDefinitions(db);
      await calls.verifyOwnership(db);
      await calls.verifyHistory(db);
      await check();
      const after = await calls.captureAfter(db);
      const preservation = compareTaskCompatibilityPreservation(before.before, after);
      await calls.verifyDefinitions(db);
      await calls.verifyOwnership(db);
      await calls.verifyHistory(db);
      await calls.assertWritersStopped(db);
      await check();
      return {
        status: "completed_compatibility_verified",
        completed_statements: 91,
        executed_statements: 0,
        original_terminal_kind: "interrupted",
        uncertain_step: null,
        journal_sha256: cfg.journalSha256,
        before_preservation_sha256: cfg.beforePreservationSha256,
        preservation,
        can_purge: false,
      };
    },
  });
}
