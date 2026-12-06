import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { resolve, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { taskCompatibilityFixture } from "../helpers/task-compatibility-engine-fixture.mjs";
import { taskRebaseFixture } from "../helpers/task-rebase-fixture.mjs";
import { taskDbaFixture } from "../helpers/task-dba-trigger-fixture.mjs";
const entry = resolve("scripts/lib/task-compatibility-runner.mjs");
const preservation = pathToFileURL(resolve("scripts/lib/task-cleanup-preservation.mjs")).href;
const adapter =
  "data:text/javascript;base64," +
  Buffer.from(
    `export {taskCompatibilityAddedColumns} from ${JSON.stringify(preservation)};
export const captureTaskRebasePreservation=(db,o)=>db.capture({...o,stage:'before'});
export const captureTaskCompatibilityPreservation=(db,o)=>db.capture(o);
export const compareTaskCompatibilityPreservation=(a,b)=>{if(a.business!==b.business)throw Error('synthetic_original_bytes_changed');return {status:'matched'};};`,
  ).toString("base64");
let code = await readFile(process.env.SCOUTOPS_TASK_REBASE_EXECUTOR_SOURCE || entry, "utf8");
code = code.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, s) =>
    "from " +
    JSON.stringify(
      s === "./task-cleanup-preservation.mjs" ? adapter : new URL(s, pathToFileURL(entry)).href,
    ),
);
const {
  createTaskCompatibilityRebaseExecutor,
  createTaskCompatibilityDbaRebaseExecutor,
  createTaskCompatibilityJournal,
} = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
const hash = (v) =>
  createHash("sha256")
    .update(typeof v === "string" || Buffer.isBuffer(v) ? v : JSON.stringify(v))
    .digest("hex");
async function fixture(run, fault = {}) {
  const f = taskCompatibilityFixture(fault),
    r = taskRebaseFixture(),
    old = Buffer.from(r.reconciliationInput.journalBytes),
    root = await mkdtemp(join(tmpdir(), "scoutops-rebase-executor-"));
  let journal;
  try {
    const x = r.reconciliationInput.observedCatalog.columns.find(
      (x) => x.name === "historical_last_task_id",
    );
    f.data.columns.push({
      table_name: x.table,
      column_name: x.name,
      column_type: x.type,
      is_nullable: x.nullable,
      collation_name: x.collation,
      extra: x.extra,
      generation_expression: x.generation,
    });
    const query = f.db.query.bind(f.db);
    f.db.query = async (sql, args) => {
      if (sql.startsWith("SELECT COUNT(*) mismatches FROM automatic_source_schedules")) {
        assert.match(
          sql,
          /CAST\(last_task_id AS BINARY\).*CAST\(historical_last_task_id AS BINARY\)/,
        );
        return [[{ mismatches: fault.history || (fault.historyAfter && f.writes.length) ? 1 : 0 }]];
      }
      return query(sql, args);
    };
    const calls = [];
    let owners = 0,
      authorized = 0;
    const policy = {
      authorize: async (db, binding) => {
        assert.equal(db, f.db);
        assert.ok(Object.isFrozen(binding));
        assert.equal(binding.action, "task_compatibility_rebase");
        authorized++;
        calls.push("authorize");
        return {
          status: fault.authorization ? "denied" : "authorized",
          binding_sha256: hash(binding),
        };
      },
      assertWritersStopped: async (db) => {
        assert.equal(db, f.db);
        calls.push("writers");
        if (fault.writer) throw Error("synthetic_writer_active");
      },
      verifyOwnership: async (db) => {
        assert.equal(db, f.db);
        calls.push("ownership");
        owners++;
        return {
          status:
            fault.ownership || (fault.ownershipAfter && owners > 2)
              ? "unverified"
              : "runtime_ownership_verified",
        };
      },
      verifyDefinitions: async (db, { phase, expected_sha256 }) => {
        assert.equal(db, f.db);
        calls.push("definitions_" + phase);
        return {
          status: "complete_definitions_verified",
          sha256: fault["definitions_" + phase] ? "0".repeat(64) : expected_sha256,
        };
      },
      readOriginalJournal: async (db) => {
        assert.equal(db, f.db);
        return fault.oldJournalAfter && f.writes.length ? Buffer.from("changed") : Buffer.from(old);
      },
    };
    journal = await createTaskCompatibilityJournal(join(root, "new-rebase.jsonl"));
    const output = fault.journalReadback
      ? {
          path: journal.path,
          append: (r) => journal.append(r),
          read: async () => {
            const rows = await journal.read();
            return rows.length ? [] : rows;
          },
        }
      : journal;
    const options = {
      ...f.options,
      evidenceRoot: root,
      buildSha: "b".repeat(40),
      reconciliationInput: r.reconciliationInput,
      expectedReplacementForwardSha256: r.expectedReplacementForwardSha256,
      expectedBeforeDefinitionsSha256: "4".repeat(64),
      expectedAfterDefinitionsSha256: "5".repeat(64),
      journal: output,
    };
    await run({
      ...f,
      policy,
      options,
      journal,
      calls,
      old,
      root,
      readOriginal: () => policy.readOriginalJournal(f.db, {}),
      authorizeCount: () => authorized,
    });
  } finally {
    await journal?.close();
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    await rm(root, { recursive: true, force: true });
  }
}
async function observe() {
  if (typeof createTaskCompatibilityRebaseExecutor !== "function")
    return {
      scope: "synthetic_rebase_executor_no_network_no_database",
      capability: "unavailable",
      executed_statements: 0,
    };
  let out;
  await fixture(async (f) => {
    const before = Buffer.from(f.old);
    const result = await createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options);
    out = {
      scope: "synthetic_rebase_executor_no_network_no_database",
      capability: "modeled_executor",
      status: result.status,
      executed_statements: result.executed_statements,
      old_journal_unchanged: Buffer.compare(before, await f.readOriginal()) === 0,
      original_uncertain_execution: result.original_uncertain_execution,
      can_purge: result.can_purge,
    };
  });
  return out;
}
async function dbaRun(f, fault = {}) {
  const apply = f.db.query.bind(f.db);
  const dba = await taskDbaFixture({
    root: f.root,
    schema: f.options.pristineSchema,
    buildSha: f.options.buildSha,
    businessDb: f.db,
    columns: (table) =>
      f.data.columns.filter((c) => c.table_name === table).map((c) => ({ name: c.column_name })),
    apply,
    fault,
  });
  try {
    const result = await createTaskCompatibilityDbaRebaseExecutor(f.policy, dba.coordinator)(
      f.db,
      f.options,
    );
    return {
      result,
      dbaExecutions: dba.state.executions.length,
      businessMutations: dba.state.businessMutations,
      records: await dba.journal.read(),
      priorJournalsUnchanged: (
        await Promise.all(
          dba.cfg.priorJournals.map(async (p) => hash(await readFile(p.path)) === p.sha256),
        )
      ).every(Boolean),
    };
  } finally {
    await dba.journal.close();
  }
}
async function observeDba() {
  if (typeof createTaskCompatibilityDbaRebaseExecutor !== "function")
    return { scope: "local_real_executor_modeled_dual_database", capability: "unavailable" };
  let output;
  await fixture(async (f) => {
    const x = await dbaRun(f);
    output = {
      scope: "local_real_executor_modeled_dual_database",
      executed_statements: x.result.executed_statements,
      DBA_triggers: x.dbaExecutions,
      prior_unknown_journals_unchanged: x.priorJournalsUnchanged,
      business_steps: x.businessMutations.length,
      old_journal_unchanged: Buffer.compare(f.old, await f.readOriginal()) === 0,
      original_uncertain_execution: x.result.original_uncertain_execution,
      can_purge: x.result.can_purge,
    };
  });
  return output;
}
if (process.argv.includes("--observe-dba")) console.log(JSON.stringify(await observeDba()));
else if (process.argv.includes("--observe")) console.log(JSON.stringify(await observe()));
else {
  test("DBA factory preserves the original independent policy receiver, including mutable revocation state", () =>
    fixture(async (f) => {
      for (const name of [
        "authorize",
        "assertWritersStopped",
        "verifyOwnership",
        "verifyDefinitions",
        "readOriginalJournal",
      ]) {
        const original = f.policy[name];
        f.policy[name] = async function (...args) {
          assert.equal(this, f.policy);
          return original(...args);
        };
      }
      const x = await dbaRun(f);
      assert.equal(x.result.executed_statements, 91);
    }));
  test("explicit DBA factory executes real91step engine with26 scoped DBA triggers and65 business steps, keeping old unknown and preservation", () =>
    fixture(async (f) => {
      const x = await dbaRun(f);
      assert.equal(x.result.executed_statements, 91);
      assert.equal(x.dbaExecutions, 26);
      assert.equal(x.priorJournalsUnchanged, true);
      assert.equal(x.businessMutations.length, 65);
      assert.ok(x.businessMutations.every((sql) => !sql.startsWith("CREATE TRIGGER ")));
      assert.deepEqual(f.writes, f.plan.forward_statements.slice(5));
      assert.deepEqual(f.captures, ["before", "after"]);
      assert.equal(x.result.can_purge, false);
      assert.equal(x.result.original_uncertain_execution, "unknown");
      assert.equal(Buffer.compare(f.old, await f.readOriginal()), 0);
      assert.equal((await f.journal.read()).at(-1).kind, "complete");
      assert.equal(x.records.at(-1).phase, "all_triggers_verified");
    }));
  for (const fault of ["ack", "definer", "extra", "writer", "trust", "privilege"])
    test("dual-identity core stops on " + fault + " without completion, purge or retry", () =>
      fixture(async (f) => {
        await assert.rejects(dbaRun(f, { [fault]: true }), /stopped_no_automatic_replay/);
        const rows = await f.journal.read();
        assert.equal(
          rows.some((x) => x.kind === "complete"),
          false,
        );
        assert.equal(rows.at(-1).kind, "interrupted");
        assert.equal(rows.at(-1).uncertain_step, 5);
        assert.equal(f.writes.length, fault === "ack" || fault === "definer" ? 1 : 0);
        assert.equal(Buffer.compare(f.old, await f.readOriginal()), 0);
      }),
    );
  test("independent programmatic policy is mandatory; loaded booleans cannot authorize", () => {
    assert.throws(() => createTaskCompatibilityRebaseExecutor(), /independent_policy/);
    assert.throws(
      () => createTaskCompatibilityRebaseExecutor({ authorize: true, authorized: true }),
      /independent_policy/,
    );
  });
  test("new durable hash chain adopts state without success claims and executes exactly91 later statements", async () =>
    fixture(async (f) => {
      const result = await createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options);
      assert.equal(result.status, "rebase_compatibility_verified");
      assert.equal(result.executed_statements, 91);
      assert.equal(result.original_uncertain_execution, "unknown");
      assert.equal(result.can_purge, false);
      assert.deepEqual(f.writes, f.plan.forward_statements.slice(5));
      assert.deepEqual(f.captures, ["before", "after"]);
      assert.deepEqual(await f.readOriginal(), f.old);
      const rows = await f.journal.read();
      assert.equal(rows.length, 185);
      for (let i = 0; i < rows.length; i++) {
        assert.equal(rows[i].sequence, i);
        assert.equal(rows[i].previous_sha256, i ? hash(rows[i - 1]) : "0".repeat(64));
      }
      assert.equal(rows[0].kind, "rebase_begin");
      assert.equal(rows[1].kind, "state_adopted");
      assert.equal(rows[1].semantics, "observed_state_not_execution_claim");
      assert.equal(rows.at(-1).kind, "complete");
      assert.deepEqual(
        rows.filter((r) => r.kind === "verified").map((r) => r.index),
        Array.from({ length: 91 }, (_, i) => i + 5),
      );
      assert.ok(f.calls.indexOf("ownership") < f.calls.indexOf("definitions_after"));
      assert.ok(f.authorizeCount() > 91);
      const n = f.writes.length;
      await assert.rejects(
        createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options),
        /refuse_replay/,
      );
      assert.equal(f.writes.length, n);
    }));
  test("factory captures callback methods with their original receiver, not operation data", async () =>
    fixture(async (f) => {
      const original = f.policy.authorize;
      f.policy.authorize = function (...args) {
        assert.equal(this, f.policy);
        return original(...args);
      };
      const execute = createTaskCompatibilityRebaseExecutor(f.policy);
      f.policy.authorize = () => {
        throw Error("replacement_not_used");
      };
      const result = await execute(f.db, { ...f.options, policy: { authorized: true } });
      assert.equal(result.executed_statements, 91);
    }));
  test("loaded schema and original plan are snapshotted before asynchronous policy calls", async () =>
    fixture(async (f) => {
      const authorize = f.policy.authorize;
      let mutated = false;
      f.policy.authorize = async (...args) => {
        if (!mutated) {
          mutated = true;
          f.options.pristineSchema.columns[0].column_type = "changed_outside_executor";
          f.options.reconciliationInput.originalStatements[0] = "not the bound plan";
        }
        return authorize(...args);
      };
      const result = await createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options);
      assert.equal(result.executed_statements, 91);
    }));
  test("new audit path is immutable and independently bound; a different empty journal is not the same approval", async () =>
    fixture(async (f) => {
      let allowed;
      const original = f.policy.authorize;
      f.policy.authorize = async (db, binding) => {
        allowed ??= binding.new_journal_path;
        if (binding.new_journal_path !== allowed) return { status: "denied" };
        return original(db, binding);
      };
      assert.ok(Object.isFrozen(f.journal));
      const execute = createTaskCompatibilityRebaseExecutor(f.policy);
      await execute(f.db, f.options);
      const other = await createTaskCompatibilityJournal(join(f.root, "other-empty.jsonl"));
      try {
        await assert.rejects(
          execute(f.db, { ...f.options, journal: other }),
          /authorization_unverified/,
        );
        assert.equal((await other.read()).length, 0);
        assert.equal(f.writes.length, 91);
      } finally {
        await other.close();
      }
    }));
  for (const fault of [
    "authorization",
    "writer",
    "ownership",
    "definitions_before",
    "history",
    "lock",
    "autocommit",
    "active",
    "visibility",
  ])
    test(`rebase refuses ${fault} before state adoption or DDL`, async () =>
      fixture(
        async (f) => {
          await assert.rejects(
            createTaskCompatibilityRebaseExecutor(f.policy)(f.db, {
              ...f.options,
              authorized: true,
              fresh: true,
            }),
          );
          assert.equal(f.writes.length, 0);
          assert.equal((await f.journal.read()).length, 0);
          assert.deepEqual(await f.readOriginal(), f.old);
        },
        { [fault]: true },
      ));
  for (const fault of ["ackLost", "noApply", "oldJournalAfter"])
    test(`rebase ${fault} retains unknown step5 without retry`, async () =>
      fixture(
        async (f) => {
          await assert.rejects(
            createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options),
            (e) =>
              e.message === "task_rebase_stopped_no_automatic_replay" && e.uncertain_step === 5,
          );
          assert.equal(f.writes.length, 1);
          const rows = await f.journal.read();
          assert.ok(rows.some((r) => r.kind === "started" && r.index === 5));
          assert.ok(!rows.some((r) => r.kind === "complete"));
          await assert.rejects(
            createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options),
            /refuse_replay/,
          );
          assert.equal(f.writes.length, 1);
        },
        { [fault]: true },
      ));
  for (const fault of ["business", "definitions_after", "ownershipAfter", "historyAfter"])
    test(`post-execution ${fault} never produces complete or permits purge`, async () =>
      fixture(
        async (f) => {
          await assert.rejects(
            createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options),
            /stopped_no_automatic_replay/,
          );
          assert.equal(f.writes.length, 91);
          assert.ok(!(await f.journal.read()).some((r) => r.kind === "complete"));
          assert.deepEqual(await f.readOriginal(), f.old);
        },
        { [fault]: true },
      ));
  test("lost new-journal readback cannot execute DDL or fabricate a repair chain", async () =>
    fixture(
      async (f) => {
        await assert.rejects(
          createTaskCompatibilityRebaseExecutor(f.policy)(f.db, f.options),
          /stopped_no_automatic_replay/,
        );
        assert.equal(f.writes.length, 0);
        const rows = await f.journal.read();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].kind, "rebase_begin");
      },
      { journalReadback: true },
    ));
}
