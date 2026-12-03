import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import ts from "typescript";
import mysql from "mysql2";

const root = fileURLToPath(new URL("../../", import.meta.url));
const source =
  process.env.SCORE_CLOCK_SOURCE || resolve(root, "apps/worker/src/opportunity-scoring-worker.ts");
async function observe(options) {
  const compiled = ts
    .transpileModule(readFileSync(source, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replace(
      /from "([^"\n]+)"/g,
      (_, specifier) =>
        "from " +
        JSON.stringify(
          specifier.startsWith(".")
            ? pathToFileURL(resolve(root, "apps/worker/dist", specifier)).href
            : import.meta.resolve(specifier),
        ),
    );
  const { MySqlOpportunityScoringWorker } = await import(
    "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
  );
  const start = new Date("2026-12-03T11:24:00.000Z"),
    expires = new Date(+start + 120000);
  const wire = (date) => mysql.format("?", [date]).slice(1, -1);
  const until = wire(expires);
  const job = {
    id: "job",
    opportunityId: "opportunity",
    ruleId: "rule",
    triggerTaskId: null,
    attemptCount: 3,
    organizationId: "",
    workspaceId: "",
  };
  let current = new Date(+start + (options.elapsed || 0) * 1000),
    phase = "calculate",
    affected = 0,
    fenceSql = "";
  const valid = (sql, params) => {
    const utc = new Date(current).toISOString().replace("T", " ").replace("Z", "");
    const comparison = sql.includes("UTC_TIMESTAMP(3)") ? utc : wire(params.at(-1));
    return options.ownerMatch !== false && options.attemptMatch !== false && until > comparison;
  };
  const c = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    query: async (sql, params = []) => {
      if (phase === "finish") {
        assert.ok(sql.startsWith("UPDATE opportunity_score_jobs"));
        assert.ok(
          sql.includes("lease_owner=?") &&
            sql.includes("attempt_count=?") &&
            sql.includes("status='leased'"),
        );
        affected = valid(sql, params) ? 1 : 0;
        return [{ affectedRows: affected }];
      }
      if (sql.startsWith("SELECT cut.primary_account_id"))
        return [[{ primary_account_id: "account", account_id: "account", reason: "shared" }]];
      if (sql.startsWith("SHOW COLUMNS FROM score_rules"))
        return [[{ Field: "account_id" }, { Field: "historical_context" }]];
      if (sql.startsWith("SHOW COLUMNS FROM opportunities")) return [[{ Field: "account_id" }]];
      if (sql.startsWith("SELECT version_code")) {
        if (options.lockDelay) current = new Date(+current + options.lockDelay * 1000);
        return [[{ version_code: "v1", dimensions_json: "[]", thresholds_json: "{}" }]];
      }
      if (sql.startsWith("SELECT id,owner_id FROM opportunities"))
        return [[{ id: "opportunity", owner_id: null }]];
      if (sql.startsWith("SELECT id FROM opportunity_score_jobs")) {
        assert.ok(
          sql.includes("trigger_task_id <=> ?") &&
            sql.includes("lease_owner=?") &&
            sql.includes("attempt_count=?") &&
            sql.includes("status='leased'"),
        );
        assert.deepEqual(params.slice(0, 6), ["job", "opportunity", "rule", null, "worker", 3]);
        fenceSql = sql;
        return [valid(sql, params) ? [{ id: "job" }] : []];
      }
      if (sql.startsWith("SELECT account_id FROM account_owned_records"))
        throw Error("fixture_stop_after_valid_lease");
      throw Error("unexpected_fixture_sql");
    },
  };
  const worker = new MySqlOpportunityScoringWorker(
    { getConnection: async () => c },
    "worker",
    120,
    () => new Date(current),
  );
  let admitted = false;
  try {
    await worker.calculate(job);
  } catch (e) {
    if (e.message === "fixture_stop_after_valid_lease") admitted = true;
    else if (e.code !== "opportunity_score_lease_lost") throw e;
  }
  phase = "finish";
  current = new Date(+start + (options.elapsed || 0) * 1000);
  const finisher = new MySqlOpportunityScoringWorker(
    {
      getConnection: async () => {
        if (options.lockDelay) current = new Date(+current + options.lockDelay * 1000);
        return c;
      },
    },
    "worker",
    120,
    () => new Date(current),
  );
  await finisher.finish(job, "scheduled", "opportunity_score_lease_lost");
  return {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    stored_expiry: until,
    calculate_lease_admitted: admitted,
    finish_affected_rows: affected,
    owner_and_attempt_fences_preserved: true,
    uses_bound_clock: !fenceSql.includes("UTC_TIMESTAMP(3)"),
  };
}
if (process.argv[2] === "--observe") {
  console.log(JSON.stringify(await observe(JSON.parse(process.argv[3] || "{}"))));
} else {
  for (const timezone of ["UTC", "America/New_York", "Asia/Shanghai"])
    for (const [name, options, expected] of [
      ["valid lease", {}, true],
      ["expired lease", { elapsed: 180 }, false],
      ["fresh clock after lock/pool wait", { lockDelay: 180 }, false],
      ["wrong owner", { ownerMatch: false }, false],
      ["wrong attempt", { attemptMatch: false }, false],
    ])
      test(`${timezone}: ${name}`, () => {
        const p = spawnSync(
          process.execPath,
          [fileURLToPath(import.meta.url), "--observe", JSON.stringify(options)],
          { cwd: root, encoding: "utf8", env: { ...process.env, TZ: timezone } },
        );
        assert.equal(p.status, 0, p.stderr);
        const result = JSON.parse(p.stdout);
        assert.equal(result.calculate_lease_admitted, expected, JSON.stringify(result));
        assert.equal(result.finish_affected_rows, expected ? 1 : 0, JSON.stringify(result));
        assert.equal(result.owner_and_attempt_fences_preserved, true);
        assert.equal(result.uses_bound_clock, true);
      });
}
