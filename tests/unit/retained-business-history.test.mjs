import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { build } from "esbuild";
import { retainedBusinessFixture } from "../helpers/retained-business-history-fixture.mjs";
import { ids, id } from "../helpers/evidence-lineage-query-fixture.mjs";
async function load(rel, override) {
  const b = await build({
    entryPoints: [resolve(rel)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    logLevel: "silent",
    plugins: override
      ? [
          {
            name: "retained-source",
            setup(b) {
              b.onLoad(
                { filter: new RegExp(rel.split("/").at(-1).replaceAll(".", "\\.") + "$") },
                async ({ path }) => ({
                  contents: await readFile(process.env[override] || path, "utf8"),
                  loader: "ts",
                  resolveDir: dirname(path),
                }),
              );
            },
          },
        ]
      : [],
  });
  const code = b.outputFiles[0].text.replace(
    /from "(@scoutops\/[^\"]+)"/g,
    (_, s) => "from " + JSON.stringify(import.meta.resolve(s)),
  );
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}
const { MySqlSelectionJourneyRepository } = await load(
  "apps/api/src/mysql-selection-journey-repository.ts",
  "SCOUTOPS_OWNED_JOURNEY_REPOSITORY",
);
const { MySqlProviderSourceSampleRepository } = await load(
  "apps/api/src/mysql-provider-source-sample-repository.ts",
  "SCOUTOPS_OWNED_PARSER_SAMPLE_REPOSITORY",
);
const { MySqlProviderSourceSampleReviewRepository } = await load(
  "apps/api/src/mysql-provider-source-sample-review-repository.ts",
);
const { ProviderSourceService } = await load("apps/api/src/provider-source-service.ts");
const { buildApp } = await import("../../apps/api/dist/app.js");
const { SelectionJourneyService } =
  await import("../../apps/api/dist/selection-journey-service.js");
const { readInstalledTaskReferenceHistory, parserSampleJobId } = await load(
  "apps/api/src/retained-business-history.ts",
);
test("actual account journey history retains decision and evidence, not a deleted task status", async () => {
  const f = retainedBusinessFixture();
  try {
    const repo = new MySqlSelectionJourneyRepository(f.db, true),
      input = { journeyId: f.journey, accountId: ids.account };
    const before = await repo.getAccountHistory(input);
    assert.equal(before.task_status, "succeeded");
    assert.equal(before.decision.selected_raw_evidence_id, ids.evidence);
    f.removeTasks();
    const after = await repo.getAccountHistory(input);
    assert.deepEqual(after, { ...before, task_status: null });
    assert.equal(after.task_id, ids.task);
    assert.equal(await repo.getAccountHistory({ ...input, accountId: ids.other }), null);
  } finally {
    f.close();
  }
});
test("account API returns retained read-only history after deletion and still refuses foreign owners and writes", async () => {
  const f = retainedBusinessFixture();
  f.removeTasks();
  const start = f.calls.length;
  const app = buildApp({
    selectionJourneys: {
      accountReadRehearsal: true,
      secureCookie: false,
      webOrigin: "http://127.0.0.1",
      service: new SelectionJourneyService(new MySqlSelectionJourneyRepository(f.db, true), 180000),
      auth: {
        async authenticate(id) {
          return { user: { id, email_verified_at: new Date() } };
        },
      },
      authorization: {
        async resolveSession() {
          assert.fail("must not resolve retired legacy scope");
        },
      },
    },
  });
  try {
    const url = `/api/v1/selection-journeys/${f.journey}`,
      headers = { cookie: `scoutops_session=${ids.account}` };
    const response = await app.inject({ url, headers });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.task_status, null);
    assert.equal(response.json().data.task_id, ids.task);
    assert.equal(response.json().data.read_only, true);
    assert.equal(response.headers["cache-control"], "private, no-store");
    assert.equal(
      (await app.inject({ url, headers: { cookie: `scoutops_session=${ids.other}` } })).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          url: url + "/decisions",
          method: "POST",
          headers,
          payload: { action: "adopt" },
        })
      ).statusCode,
      404,
    );
    assert.equal(
      f.calls.slice(start).some((c) => /^\s*(INSERT|UPDATE|DELETE)/.test(c.sql)),
      false,
    );
  } finally {
    await app.close();
    f.close();
  }
});
test("actual parser samples keep original browser-job ID and stored replay inputs after task deletion", async () => {
  const f = retainedBusinessFixture();
  try {
    const repo = new MySqlProviderSourceSampleRepository(f.db, true);
    const overview = await repo.parserSampleOverview(ids.provider, ids.other),
      loaded = await repo.loadParserSample(ids.provider, f.sample);
    assert.equal(overview.samples[0].browser_job_id, f.job);
    assert.equal(overview.candidates.length, 0);
    f.removeTasks();
    assert.deepEqual(await repo.parserSampleOverview(ids.provider, ids.other), overview);
    assert.deepEqual(await repo.loadParserSample(ids.provider, f.sample), loaded);
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM browser_collection_jobs").get().n, 0);
  } finally {
    f.close();
  }
});
for (const [label, mutation] of [
  [
    "foreign journey owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='selection_journeys'`,
  ],
  [
    "foreign sealed task owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_tasks'`,
  ],
  ["conflicting live original ID", `UPDATE selection_journeys SET historical_task_id='${id(999)}'`],
])
  test("journey history rejects " + label, async () => {
    const f = retainedBusinessFixture();
    try {
      f.sql.exec(mutation);
      assert.equal(
        await new MySqlSelectionJourneyRepository(f.db, true).getAccountHistory({
          journeyId: f.journey,
          accountId: ids.account,
        }),
        null,
      );
    } finally {
      f.close();
    }
  });
test("a live foreign task cannot masquerade as a removed journey parent", async () => {
  const f = retainedBusinessFixture();
  try {
    f.removeTasks();
    f.insert("collection_tasks", { id: ids.task, account_id: ids.other, status: "succeeded" });
    assert.equal(
      await new MySqlSelectionJourneyRepository(f.db, true).getAccountHistory({
        journeyId: f.journey,
        accountId: ids.account,
      }),
      null,
    );
  } finally {
    f.close();
  }
});
test("sample review after task deletion keeps original identity and one audited receipt, no self review", async () => {
  const f = retainedBusinessFixture();
  try {
    f.removeTasks();
    const repo = new MySqlProviderSourceSampleReviewRepository(f.db);
    const input = {
      actorId: ids.other,
      route: "POST:/fixture/sample/review",
      idempotencyKey: "review-owned-fixture",
      sampleId: f.sample,
      providerId: ids.provider,
      decision: "approved",
      expectedVersion: 1,
      reason: "owned fixture approval",
      requestId: "review-request",
      traceId: "review-trace",
      now: new Date("2026-11-30T13:00:00Z"),
    };
    await assert.rejects(repo.reviewParserSample({ ...input, actorId: ids.account }), {
      code: "parser_sample_self_review_forbidden",
    });
    const reviewed = await repo.reviewParserSample(input);
    assert.equal(reviewed.browser_job_id, f.job);
    assert.equal(reviewed.reviewed_by, ids.other);
    assert.equal(reviewed.can_review, false);
    assert.deepEqual(await repo.reviewParserSample(input), reviewed);
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM platform_audit_events").get().n, 1);
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) n FROM provider_parser_sample_operations").get().n,
      2,
    );
    const audit = f.sql.prepare("SELECT * FROM platform_audit_events").get();
    assert.equal(audit.request_id, input.requestId);
    assert.equal(audit.trace_id, input.traceId);
  } finally {
    f.close();
  }
});
test("parser sample operation retry returns its original receipt without a new job or sample", async () => {
  const f = retainedBusinessFixture();
  try {
    f.removeTasks();
    const repo = new MySqlProviderSourceSampleRepository(f.db, true);
    const before = await repo.parserSampleByOperation(
      ids.account,
      "POST:/fixture/sample",
      "owned-fixture-key",
    );
    const command = {
      actorId: ids.account,
      route: "POST:/fixture/sample",
      idempotencyKey: "owned-fixture-key",
      browserJobId: f.job,
      providerId: ids.provider,
      name: "owned sample",
    };
    const start = f.calls.length;
    assert.deepEqual(await repo.createParserSample(command), before);
    assert.equal(
      f.calls.slice(start).some((c) => /^\s*(INSERT|UPDATE|DELETE)/.test(c.sql)),
      false,
    );
    await assert.rejects(repo.createParserSample({ ...command, browserJobId: id(999) }), {
      code: "parser_sample_replay_conflict",
    });
  } finally {
    f.close();
  }
});
test("sample service consumes original historical receipt without requiring a deleted browser job", async () => {
  const f = retainedBusinessFixture();
  try {
    const route = `/platform/provider-sources/${ids.provider}/parser-samples`;
    f.sql.prepare("UPDATE provider_parser_sample_operations SET route=?").run(route);
    f.removeTasks();
    const repository = new MySqlProviderSourceSampleRepository(f.db, true),
      service = new ProviderSourceService(repository);
    const result = await service.createParserSample(
      ids.provider,
      { browser_job_id: f.job, name: "owned sample" },
      {
        actorId: ids.account,
        idempotencyKey: "owned-fixture-key",
        requestId: "retry-request",
        traceId: "retry-trace",
      },
    );
    assert.equal(result.browser_job_id, f.job);
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM provider_parser_samples").get().n, 1);
    assert.equal(
      f.calls.some((c) => c.sql.includes("FROM browser_collection_jobs")),
      false,
    );
  } finally {
    f.close();
  }
});
test("installed reference metadata fails closed on missing/type drift; no fake NULL job identity", async () => {
  const f = retainedBusinessFixture();
  try {
    assert.equal(await readInstalledTaskReferenceHistory(f.db, true), true);
    const [metadata] = await f.db.query("SELECT COLUMN_TYPE FROM information_schema.COLUMNS");
    await assert.rejects(
      readInstalledTaskReferenceHistory(
        {
          async query() {
            return [metadata.map((r) => ({ ...r, COLUMN_TYPE: "varchar(36)" }))];
          },
        },
        true,
      ),
      /schema_incomplete/,
    );
    assert.equal(
      await readInstalledTaskReferenceHistory(
        {
          query() {
            throw Error("old schema must not probe");
          },
        },
        false,
      ),
      false,
    );
    await assert.rejects(
      readInstalledTaskReferenceHistory(
        {
          async query() {
            return [[]];
          },
        },
        true,
      ),
      /schema_incomplete/,
    );
    assert.throws(() => parserSampleJobId({ browser_job_id: null }), /history_missing/);
    assert.throws(
      () => parserSampleJobId({ browser_job_id: "new", historical_browser_job_id: "old" }),
      /history_conflict/,
    );
  } finally {
    f.close();
  }
});
