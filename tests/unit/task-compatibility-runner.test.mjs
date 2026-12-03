import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const entry = resolve("scripts/lib/task-compatibility-runner.mjs");
// Explicit orchestration adapter: MySQL metadata/DDL is modeled, not run in
// SQLite or called production evidence. The real DB/file fingerprint engine
// has its own actual-row/transaction/file tests, retained in the full gate.
const preservation = pathToFileURL(resolve("scripts/lib/task-cleanup-preservation.mjs")).href;
const adapter =
  "data:text/javascript;base64," +
  Buffer.from(
    `export {taskCompatibilityAddedColumns,captureTaskRebasePreservation} from ${JSON.stringify(preservation)};
export const captureTaskCompatibilityPreservation=(db,options)=>db.capture(options);
export const compareTaskCompatibilityPreservation=(a,b)=>{if(a.business!==b.business)throw Error('fixture original bytes changed');return {status:'matched'};};`,
  ).toString("base64");
let code = await readFile(process.env.SCOUTOPS_TASK_COMPATIBILITY_RUNNER_SOURCE || entry, "utf8");
code = code.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, rel) =>
    "from " +
    JSON.stringify(
      rel === "./task-cleanup-preservation.mjs" ? adapter : new URL(rel, pathToFileURL(entry)).href,
    ),
);
const {
  runTaskCompatibility,
  createTaskCompatibilityJournal,
  assertTaskCompatibilityMysql57Statement,
} = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
import { taskCompatibilityFixture as fixture } from "../helpers/task-compatibility-engine-fixture.mjs";
async function journalFixture(run) {
  const root = await mkdtemp(join(tmpdir(), "scoutops-compatibility-journal-"));
  let journal;
  try {
    journal = await createTaskCompatibilityJournal(join(root, "journal.jsonl"));
    await run(journal, root);
  } finally {
    await journal?.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("compatibility default verification checks pristine metadata and never executes DDL", async () => {
  const f = fixture();
  const result = await runTaskCompatibility(f.db, f.options);
  assert.equal(result.status, "verified_pristine_only");
  assert.equal(result.statements, f.plan.forward_statements.length);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(f.captures, ["before"]);
});
test("compatibility applies every exact compiled statement once with real durable journal and fresh step readbacks", async () =>
  journalFixture(async (journal) => {
    const f = fixture();
    const result = await runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal });
    assert.equal(result.status, "compatibility_verified");
    assert.deepEqual(f.writes, f.plan.forward_statements);
    assert.deepEqual(f.captures, ["before", "after"]);
    const records = await journal.read();
    assert.equal(records.length, f.plan.forward_statements.length * 2 + 2);
    assert.equal(records[0].kind, "begin");
    assert.equal(records.at(-1).kind, "complete");
    assert.equal(
      records.filter((x) => x.kind === "verified").length,
      f.plan.forward_statements.length,
    );
    const writes = f.writes.length;
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
      /refuse_replay/,
    );
    assert.equal(f.writes.length, writes);
  }));
for (const fault of ["partial", "collision", "graph", "lock", "active", "autocommit", "visibility"])
  test(`compatibility rejects ${fault} before the first DDL`, async () =>
    journalFixture(async (journal) => {
      const f = fixture({ [fault]: true });
      await assert.rejects(runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }));
      assert.equal(f.writes.length, 0);
      assert.equal((await journal.read()).length, 0);
    }));
for (const fault of ["noApply", "ackLost", "lostFence", "business", "lineage"])
  test(`compatibility stops on ${fault} without rollback claims or automatic retry`, async () =>
    journalFixture(async (journal) => {
      const f = fixture({ [fault]: true });
      await assert.rejects(
        runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
        (e) =>
          e.message === "task_compatibility_stopped_no_automatic_replay" &&
          Number.isInteger(e.completed_steps),
      );
      assert.equal(
        f.writes.length,
        ["business", "lineage"].includes(fault) ? f.plan.forward_statements.length : 1,
      );
      const records = await journal.read();
      assert.equal(records.at(-1).kind === "complete", false);
      await assert.rejects(
        runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
        /refuse_replay/,
      );
    }));
test("compatibility loss of DDL acknowledgement also refuses a new empty journal on the now-partial schema", async () =>
  journalFixture(async (journal) => {
    const f = fixture({ ackLost: true });
    await assert.rejects(runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }));
    await journalFixture(async (other) => {
      await assert.rejects(
        runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal: other }),
        /already_or_partially_installed/,
      );
      assert.equal(f.writes.length, 1);
    });
  }));
test("compatibility requires journal write/readback before DDL and does not overwrite existing files", async () =>
  journalFixture(async (journal, root) => {
    await assert.rejects(
      createTaskCompatibilityJournal(join(root, "journal.jsonl")),
      (e) => e.code === "EEXIST",
    );
    const f = fixture();
    const bad = { read: () => journal.read(), append: async () => {} };
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal: bad }),
      /stopped_no_automatic_replay/,
    );
    assert.equal(f.writes.length, 0);
  }));

test("compatibility refuses malformed real journal without truncating it or executing DDL", async () =>
  journalFixture(async (journal, root) => {
    const path = join(root, "journal.jsonl");
    await writeFile(path, "{incomplete\n", "utf8");
    const f = fixture();
    await assert.rejects(runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }));
    assert.equal(f.writes.length, 0);
    assert.equal(await readFile(path, "utf8"), "{incomplete\n");
  }));
test("compatibility failed verified receipt retains an uncertain started step and never re-executes it", async () =>
  journalFixture(async (journal) => {
    const f = fixture();
    const broken = {
      read: () => journal.read(),
      append: async (record) => {
        if (record.kind === "verified") throw Error("synthetic fsync failure");
        await journal.append(record);
      },
    };
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal: broken }),
      (e) => e.uncertain_step === 0 && e.completed_steps === 0,
    );
    assert.equal(f.writes.length, 1);
    assert.equal((await journal.read()).at(-1).kind, "started");
    await assert.rejects(
      runTaskCompatibility(f.db, { ...f.options, mode: "apply", journal }),
      /refuse_replay/,
    );
    assert.equal(f.writes.length, 1);
  }));

test("MySQL57 statement guard rejects mixed FK ALTER without executing SQL", () => {
  assert.throws(
    () =>
      assertTaskCompatibilityMysql57Statement(
        "ALTER TABLE `fixture` DROP FOREIGN KEY `fk`, ADD CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `parent` (`id`);",
      ),
    /mysql57_mixed_fk_alter_unsupported/,
  );
  assert.doesNotThrow(() =>
    assertTaskCompatibilityMysql57Statement("ALTER TABLE `fixture` DROP FOREIGN KEY `fk`;"),
  );
  assert.doesNotThrow(() =>
    assertTaskCompatibilityMysql57Statement(
      "ALTER TABLE `fixture` ADD CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `parent` (`id`);",
    ),
  );
});
