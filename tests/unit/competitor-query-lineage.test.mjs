import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { build } from "esbuild";
import { competitorQueryFixture, linkId } from "../helpers/competitor-query-lineage-fixture.mjs";
import { ids, id } from "../helpers/evidence-lineage-query-fixture.mjs";
const entry = resolve("apps/api/src/mysql-competitor-repository.ts");
const b = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
  plugins: [
    {
      name: "owned-query-source",
      setup(b) {
        b.onLoad({ filter: /mysql-competitor-repository\.ts$/ }, async ({ path }) => ({
          contents: await readFile(
            process.env.SCOUTOPS_OWNED_COMPETITOR_REPOSITORY || path,
            "utf8",
          ),
          loader: "ts",
          resolveDir: dirname(path),
        }));
      },
    },
  ],
});
const code = b.outputFiles[0].text.replace(
  /from "(@scoutops\/[^\"]+)"/g,
  (_, s) => "from " + JSON.stringify(import.meta.resolve(s)),
);
const { MySqlCompetitorRepository } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
for (const deduplicated of [false, true])
  test(
    "competitor detail proof survives removed tasks with exact per-link context; deduplicated=" +
      deduplicated,
    async () => {
      const f = competitorQueryFixture({ deduplicated }),
        repo = new MySqlCompetitorRepository(f.db);
      try {
        const before = await repo.list({ accountId: ids.account });
        assert.equal(before.length, 1);
        assert.equal(before[0].latest_snapshot.detail_collected, true);
        f.removeAllTasks();
        assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM collection_tasks").get().n, 0);
        const after = await repo.list({ accountId: ids.account });
        assert.deepEqual(after, before);
        assert.equal(after[0].latest_snapshot.detail_collected, true);
        assert.equal(JSON.stringify(after).includes("projection_type"), false);
        assert.deepEqual(await repo.list({ accountId: ids.other }), []);
        console.log(
          "observed_detail_collected=1 deduplicated=" +
            deduplicated +
            " source_ref=" +
            after[0].latest_snapshot.source_ref_id,
        );
      } finally {
        f.close();
      }
    },
  );
for (const [name, mutation] of [
  [
    "foreign link owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_task_evidence_links'`,
  ],
  [
    "foreign linked query owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_subqueries' AND source_id='${id(105)}'`,
  ],
  [
    "wrong query projection",
    `UPDATE collection_task_evidence_links SET historical_subquery_target_json='{"projection_type":"not_detail"}'`,
  ],
  [
    "missing query context",
    "UPDATE collection_task_evidence_links SET historical_subquery_target_json=NULL",
  ],
  [
    "wrong historical task",
    `UPDATE collection_task_evidence_links SET historical_collection_task_id='${id(999)}'`,
  ],
  [
    "different normalized history chain",
    "UPDATE normalized_records SET history_chain=zeroblob(32)",
  ],
])
  test("removed-task detail refuses " + name, async () => {
    const f = competitorQueryFixture({ deduplicated: true }),
      repo = new MySqlCompetitorRepository(f.db);
    try {
      f.removeAllTasks();
      f.sql.exec(mutation);
      const r = await repo.list({ accountId: ids.account });
      assert.equal(r[0].latest_snapshot.detail_collected, false);
    } finally {
      f.close();
    }
  });
test("live changed query cannot fall through to its old snapshot", async () => {
  const f = competitorQueryFixture(),
    repo = new MySqlCompetitorRepository(f.db);
  try {
    f.sql
      .prepare("UPDATE collection_subqueries SET target_json=?")
      .run('{"projection_type":"not_detail"}');
    assert.equal(
      (await repo.list({ accountId: ids.account }))[0].latest_snapshot.detail_collected,
      false,
    );
  } finally {
    f.close();
  }
});
test("paused source retains historical detail facts without pretending the source is enabled", async () => {
  const f = competitorQueryFixture(),
    repo = new MySqlCompetitorRepository(f.db);
  try {
    f.removeAllTasks();
    f.sql.exec("UPDATE providers SET status='disabled'");
    const [row] = await repo.list({ accountId: ids.account });
    assert.equal(row.latest_snapshot.detail_collected, true);
    assert.equal(row.latest_snapshot.source_enabled, false);
  } finally {
    f.close();
  }
});
test("partial query history metadata fails closed before reading business rows", async () => {
  const f = competitorQueryFixture(),
    repo = new MySqlCompetitorRepository(f.db);
  try {
    f.setMetadata(f.metadata.filter((r) => r.COLUMN_NAME !== "historical_subquery_ordinal"));
    await assert.rejects(
      repo.list({ accountId: ids.account }),
      /competitor_query_history_schema_incomplete/,
    );
    assert.equal(f.calls.filter((c) => c.sql.includes("FROM competitors c")).length, 0);
  } finally {
    f.close();
  }
});
test("pre-migration native layout still uses original task-dependent proof", async () => {
  const f = competitorQueryFixture({ history: false }),
    repo = new MySqlCompetitorRepository(f.db);
  try {
    assert.equal(
      (await repo.list({ accountId: ids.account }))[0].latest_snapshot.detail_collected,
      true,
    );
    f.removeAllTasks();
    assert.equal(
      (await repo.list({ accountId: ids.account }))[0].latest_snapshot.detail_collected,
      false,
    );
  } finally {
    f.close();
  }
});
