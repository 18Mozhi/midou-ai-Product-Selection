import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";

const now = Date.parse("2026-12-08T00:00:00.000Z");
const source = readFileSync(
  process.env.SCOUTOPS_OWNED_SOURCE_CENTER || "apps/web/src/components/CollectionSourceCenter.vue",
  "utf8",
);
const helper = transformSync(readFileSync("apps/web/src/source-1688-operator-action.ts", "utf8"), {
  loader: "ts",
  format: "cjs",
}).code;
const module = { exports: {} };
runInNewContext(helper, { module, exports: module.exports });
const stale = source.slice(source.indexOf("const stale ="), source.indexOf("function bucket("));
const reason = source.slice(
  source.indexOf("function reason("),
  source.indexOf("function clearTimer("),
);
assert.ok(stale.startsWith("const stale =") && reason.startsWith("function reason("));
const code = transformSync(stale + reason + "\nreason(input);", { loader: "ts" }).code;
const row = (age, extra = {}) => ({
  code: "1688_search",
  health_status: "ready",
  last_error_code: null,
  last_checked_at: new Date(now - age).toISOString(),
  runtime_last_error_code: null,
  runtime_circuit_opened_at: new Date(now - 900000).toISOString(),
  runtime_circuit_state: "open",
  runtime_recovery_gate_met: true,
  provider_status: "enabled",
  monitor_mode: "manual",
  ...extra,
});
const observe = (input) =>
  runInNewContext(code, {
    input,
    clock: { value: now },
    monitor: { value: { interval_ms: 300000 } },
    source1688OperatorAction: module.exports.source1688OperatorAction,
  });

if (process.argv.includes("--observe-source-freshness")) {
  console.log(
    JSON.stringify({
      scope: "local_source_reason_freshness_model",
      stale: observe(row(600000)),
      fresh: observe(row(0)),
      source_probes: 0,
      writes: 0,
    }),
  );
} else {
  test("expired 1688 recovery evidence cannot claim a current successful health check", () => {
    assert.equal(observe(row(600000)), "上次检查已过期，请重新检查后再确认恢复。");
    assert.equal(observe(row(300001)), "上次检查已过期，请重新检查后再确认恢复。");
  });
  test("fresh and exact-TTL evidence retain the original audited recovery instruction", () => {
    for (const age of [0, 300000])
      assert.equal(observe(row(age)), "健康检查已通过：到采集调度按审计流程解除 1688 熔断。");
  });
  test("configuration changes and future timestamps remain untrusted", () => {
    assert.equal(observe(row(0, { configuration_changed: true })), "配置变化后尚未完成新检查。");
    assert.equal(observe(row(-6000)), "检查时间晚于当前时间，不能当作有效通过。");
  });
  test("a current CAPTCHA still explains manual verification rather than expiring a failed probe", () => {
    assert.match(
      observe(
        row(0, {
          runtime_recovery_gate_met: false,
          health_status: "blocked",
          last_error_code: "captcha",
        }),
      ),
      /^需要人工过验证码：/,
    );
  });
}
