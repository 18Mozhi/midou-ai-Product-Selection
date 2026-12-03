import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const entry = new URL("../../scripts/lib/collection-task-provenance-plan.mjs", import.meta.url);
let source = await readFile(process.env.SCOUTOPS_TASK_FK_PLAN_SOURCE || entry, "utf8");
source = source.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, spec) => "from " + JSON.stringify(new URL(spec, entry).href),
);
const { buildTaskProvenancePlan } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);
const schema = JSON.parse(
  await readFile(
    new URL("../fixtures/collection-task-provenance-schema.json", import.meta.url),
    "utf8",
  ),
);
const plan = buildTaskProvenancePlan(schema);
// Narrow documented MySQL5.7 restriction model, NOT a real database/parser.
function observe(statements = plan.forward_statements) {
  let checked = 0;
  for (const [index, sql] of statements.entries()) {
    if (/DROP FOREIGN KEY/.test(sql) && /ADD CONSTRAINT/.test(sql))
      return {
        scope: "offline_mysql57_fk_checks_enabled_restriction_model",
        status: "rejected",
        index,
        completed: checked,
        reason: "mixed_drop_add_fk_requires_inplace_but_fk_checks_require_copy",
      };
    checked++;
  }
  return {
    scope: "offline_mysql57_fk_checks_enabled_restriction_model",
    status: "passed",
    completed: checked,
  };
}
if (process.argv.includes("--observe")) console.log(JSON.stringify(observe()));
else {
  test("forward and guarded inverse never combine drop/add foreign keys or disable checks", () => {
    for (const list of [plan.forward_statements, plan.pre_purge_inverse.statements]) {
      assert.equal(observe(list).status, "passed");
      assert.doesNotMatch(list.join("\n"), /FOREIGN_KEY_CHECKS|ALGORITHM\s*=\s*INPLACE/i);
    }
  });
  test("every forward FK drops, modifies, then recreates in separate ordered statements", () => {
    for (const link of plan.links) {
      const matches = (text) =>
        plan.forward_statements
          .map((sql, index) => ({ sql, index }))
          .filter(
            (x) => x.sql.startsWith(`ALTER TABLE \`${link.table}\` `) && x.sql.includes(text),
          );
      const drop = matches(`DROP FOREIGN KEY \`${link.constraint}\``),
        modify = matches(`MODIFY COLUMN \`${link.column}\``),
        add = matches(`ADD CONSTRAINT \`${link.constraint}\``);
      assert.equal(drop.length, 1);
      assert.equal(modify.length, 1);
      assert.equal(add.length, 1);
      assert.ok(drop[0].index < modify[0].index && modify[0].index < add[0].index);
      assert.match(add[0].sql, /ON DELETE SET NULL/);
    }
  });
  test("guarded inverse recreates original rules before removing history columns", () => {
    const sql = plan.pre_purge_inverse.statements;
    for (const link of plan.links) {
      const at = (fragment) =>
        sql.findIndex(
          (s) => s.startsWith(`ALTER TABLE \`${link.table}\` `) && s.includes(fragment),
        );
      const drop = at(`DROP FOREIGN KEY \`${link.constraint}\``),
        modify = at(`MODIFY COLUMN \`${link.column}\``),
        add = at(`ADD CONSTRAINT \`${link.constraint}\``),
        history = at(`DROP COLUMN \`${link.historical_column}\``);
      assert.ok(drop >= 0 && drop < modify && modify < add && add < history);
      assert.ok(sql[add].includes(`ON DELETE ${link.original_delete_rule}`));
      assert.ok(sql[modify].includes(link.original_nullable ? " NULL" : " NOT NULL"));
    }
    assert.ok(plan.pre_purge_inverse.after_purge.startsWith("refuse:"));
    assert.deepEqual(plan.deletion_statements, []);
  });
}
