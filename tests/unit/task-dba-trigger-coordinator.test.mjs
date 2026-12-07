import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { taskDbaFixture } from "../helpers/task-dba-trigger-fixture.mjs";
import {
  createSequentialTaskDbaTriggerCoordinator,
  inspectTaskDbaIdentity,
} from "../../scripts/lib/task-dba-trigger-coordinator.mjs";
import { assertTaskCleanupStoppedBoundary } from "../../scripts/serve-task-cleanup-node-only.mjs";
const schema = JSON.parse(
  await readFile(
    new URL("../fixtures/collection-task-provenance-schema.json", import.meta.url),
    "utf8",
  ),
);
async function fixture(run, fault = {}) {
  const root = await mkdtemp(join(tmpdir(), "scoutops-dba-local-"));
  let f;
  try {
    f = await taskDbaFixture({ root, schema, fault });
    await run(f);
  } finally {
    await f?.journal.close();
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    await rm(root, { recursive: true, force: true });
  }
}
test("26 compiler-only triggers execute sequentially with explicit business definer and 26 separately closed DBA connections", () =>
  fixture(async (f) => {
    for (const step of f.triggerSteps)
      await f.coordinator.execute(f.db, { ...step, binding: f.binding });
    const complete = f.coordinator.assertComplete(f.db, f.binding);
    await assert.rejects(
      f.coordinator.assertComplete(f.db, f.binding),
      /all_triggers_not_verified/,
    );
    assert.equal((await complete).verified_triggers, 26);
    assert.equal(f.state.connections, 26);
    assert.equal(f.state.ends, 26);
    assert.equal(f.state.businessMutations.length, 0);
    assert.ok(
      f.state.executions.every((sql) =>
        sql.startsWith("CREATE DEFINER='product_scout'@'localhost' TRIGGER "),
      ),
    );
    const records = await f.journal.read();
    assert.equal(records.filter((x) => x.phase === "verified").length, 26);
    assert.equal(records.at(-1).phase, "all_triggers_verified");
    await assert.rejects(
      f.coordinator.assertComplete(f.db, f.binding),
      /all_triggers_not_verified/,
    );
    await assert.rejects(
      f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding }),
      /no_retry_or_parallel/,
    );
    assert.deepEqual(await f.journal.read(), records);
    assert.equal(JSON.stringify(records).includes("password"), false);
  }));
for (const fault of [
  "root",
  "server",
  "trust",
  "binlogFormat",
  "mode",
  "privilege",
  "extra",
  "lock",
  "writer",
  "stale",
  "revoke",
  "columns",
  "existing",
  "businessSuper",
])
  test("rejects " + fault + " without executing or retrying DBA DDL", () =>
    fixture(
      async (f) => {
        await assert.rejects(
          f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding }),
          /stopped_no_automatic_replay/,
        );
        assert.equal(f.state.executions.length, 0);
        assert.equal(f.state.open, false);
        await assert.rejects(
          f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding }),
          /no_retry/,
        );
      },
      { [fault]: true },
    ),
  );
for (const fault of ["ack", "definer", "close", "businessCidChanged"])
  test("lost or changed " + fault + " outcome stays unknown and never automatically repeats", () =>
    fixture(
      async (f) => {
        await assert.rejects(
          f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding }),
          /stopped_no_automatic_replay/,
        );
        assert.equal(f.state.executions.length, 1);
        assert.equal(f.state.open, false);
        assert.equal((await f.journal.read()).at(-1).execution, "unknown");
        await assert.rejects(
          f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding }),
          /no_retry/,
        );
        assert.equal(f.state.executions.length, 1);
      },
      { [fault]: true },
    ),
  );
test("root or missing DBA identity cannot create a capability", () =>
  fixture(async (f) => {
    for (const dbaAccount of [undefined, "root@localhost", "product_scout@localhost"])
      assert.throws(
        () => createSequentialTaskDbaTriggerCoordinator(f.policy, { ...f.cfg, dbaAccount }),
        /non_root/,
      );
    await assert.rejects(
      inspectTaskDbaIdentity(f.admin, {
        expectedAccount: "root@localhost",
        expectedServerUuid: f.cfg.serverUuid,
      }),
      /non_root/,
    );
  }));
for (const change of ["sql", "order", "binding"])
  test("cannot replace compiler SQL, skip order or change the pinned operation: " + change, () =>
    fixture(async (f) => {
      const step = { ...f.triggerSteps[change === "order" ? 1 : 0], binding: { ...f.binding } };
      if (change === "sql") step.sql += " DROP TABLE product_scout.tasks";
      if (change === "binding") step.binding.build_sha = "f".repeat(40);
      await assert.rejects(f.coordinator.execute(f.db, step), /stopped_no_automatic_replay/);
      assert.equal(f.state.connections, 0);
    }),
  );
test("a new core binding cannot reuse an already verified DBA audit", () =>
  fixture(async (f) => {
    await f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding });
    await assert.rejects(
      f.coordinator.execute(f.db, {
        ...f.triggerSteps[1],
        binding: { ...f.binding, new_journal_path: join(f.journal.path, "other") },
      }),
      /stopped_no_automatic_replay/,
    );
    assert.equal(f.state.executions.length, 1);
  }));
test("ordinary stopped-writer fence still rejects the one extra session even when the DBA process proof is valid", () =>
  fixture(async (f) => {
    assert.throws(
      () => assertTaskCleanupStoppedBoundary(f.observation(), f.cfg.boundary),
      /writers_not_drained/,
    );
  }));
for (const i of [0, 1])
  test("each prior unknown journal is byte-bound before any connection: " + i, () =>
    fixture(async (f) => {
      await writeFile(f.cfg.priorJournals[i].path, '{"kind":"complete"}\n');
      await assert.rejects(
        f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding }),
        /stopped_no_automatic_replay/,
      );
      assert.equal(f.state.connections, 0);
      assert.equal(f.state.executions.length, 0);
    }),
  );
test("same coordinator cannot overlap DBA operations", () =>
  fixture(async (f) => {
    const first = f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding });
    await assert.rejects(
      f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding }),
      /no_retry_or_parallel/,
    );
    await first;
    assert.equal(f.state.executions.length, 1);
  }));
test("captured policy methods cannot be replaced through later input mutation", () =>
  fixture(async (f) => {
    f.policy.connectDba = async () => {
      throw Error("must not use replaced connector");
    };
    await f.coordinator.execute(f.db, { ...f.triggerSteps[0], binding: f.binding });
    assert.equal(f.state.executions.length, 1);
  }));
