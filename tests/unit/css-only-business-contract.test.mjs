import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { parse } from "@vue/compiler-sfc";
import {
  preflightBusinessTaskRollback,
  preflightCompetitorRollback,
  splitSqlStatements,
} from "../../scripts/apply-deployment-migrations.mjs";
const parent = "3571a0a7b17042c4c7b9cec8deb119c526058d6e";
const previous = (file) =>
  execFileSync("git", ["show", `${parent}:${file}`], { encoding: "utf8" }).replaceAll("\r\n", "\n");
test("CSS regression repairs leave current AI, Cookie, intake, task and source business code and DOM unchanged", async () => {
  for (const name of [
    "AdminAiPortal",
    "AdminAiSettingsPage",
    "AiProviderSettings",
    "AmazonCookieSessionControl",
    "CollectionIntakeControl",
    "CollectionSourceCenter",
    "CollectionTaskCenter",
    "CollectionVerificationCenter",
    "Source1688Operations",
  ]) {
    const file = `apps/web/src/components/${name}.vue`;
    const before = parse(previous(file)).descriptor;
    const after = parse((await readFile(file, "utf8")).replaceAll("\r\n", "\n")).descriptor;
    assert.equal(
      after.scriptSetup?.content,
      before.scriptSetup?.content,
      name + " business script",
    );
    assert.equal(after.template?.content, before.template?.content, name + " business template");
  }
});
test("frontend budget and formatter policies are exactly the unchanged committed policies", async () => {
  for (const file of ["scripts/verify-frontend-budget.mjs", ".prettierrc.json"])
    assert.equal((await readFile(file, "utf8")).replaceAll("\r\n", "\n"), previous(file), file);
});
test("CRLF rollback guards still reject every non-line-ending contract mutation before any query", async () => {
  for (const [name, run] of [
    ["0193_business_task_account_scope.down.sql", preflightBusinessTaskRollback],
    ["0194_competitor_account_scope.down.sql", preflightCompetitorRollback],
  ]) {
    const source = (await readFile("database/migrations/" + name, "utf8")).replaceAll("\r\n", "\n");
    const statements = splitSqlStatements(
      source
        .replace("SELECT 1 WHERE DATABASE()", "SELECT 1 WHERE CURRENT_USER()")
        .replaceAll("\n", "\r\n"),
    );
    let queries = 0;
    await assert.rejects(
      run(
        {
          query: async () => {
            queries++;
          },
        },
        [{ name, statements }],
      ),
      /rollback_guard_changed/,
    );
    assert.equal(queries, 0);
  }
});
