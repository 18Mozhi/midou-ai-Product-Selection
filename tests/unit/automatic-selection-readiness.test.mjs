import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const source = await readFile("apps/web/src/automatic-selection-readiness.ts", "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const {
  loadAutomaticSelectionReadiness,
  resolveAutomaticSelectionReadiness,
  unavailableAutomaticSelectionReadiness,
} = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);

const activeScoreRule = {
  status: "active",
  dimensions: [
    { code: "market_demand", weight: 30, evidence_group: "market" },
    { code: "competition", weight: 20, evidence_group: "competition" },
    { code: "profit", weight: 30, evidence_group: "cost" },
    { code: "risk", weight: 20, evidence_group: "other" },
  ],
};
const activeCostRule = {
  status: "active",
  platform: "amazon",
  market: "US",
  fee_lines: [{ type: "logistics", currency: "USD" }],
  conversion_rates: [{ base_currency: "CNY", quote_currency: "USD" }],
  automatic_scope: { product_family: "phone_case" },
};

test("automatic selection readiness exposes every missing initial rule without defaults", () => {
  const result = resolveAutomaticSelectionReadiness([], []);
  assert.equal(result.available, true);
  assert.equal(result.readyCount, 0);
  assert.equal(result.allReady, false);
  assert.deepEqual(
    result.steps.map((step) => [step.code, step.ready]),
    [
      ["score", false],
      ["market", false],
      ["competition", false],
      ["cost", false],
      ["risk", false],
    ],
  );
  assert.equal(result.steps[0].route, "/opportunities/scoring-rules");
  assert.equal(result.steps[3].route, "/sourcing/cost-rules");
});

test("automatic selection readiness requires score evidence dimensions and applicable costs without monitoring rules", () => {
  const incomplete = resolveAutomaticSelectionReadiness([activeScoreRule], [{ status: "draft" }]);
  assert.equal(incomplete.readyCount, 4);
  assert.equal(incomplete.steps.find((step) => step.code === "competition")?.ready, true);
  assert.equal(incomplete.steps.find((step) => step.code === "cost")?.ready, false);

  const complete = resolveAutomaticSelectionReadiness([activeScoreRule], [activeCostRule]);
  assert.equal(complete.readyCount, 5);
  assert.equal(complete.allReady, true);
});

test("readiness only reports markets whose own phone case fee policy is configured", () => {
  const result = resolveAutomaticSelectionReadiness(
    [activeScoreRule],
    [
      { ...activeCostRule, market: "GLOBAL", fee_lines: [] },
      { ...activeCostRule, market: undefined },
      activeCostRule,
    ],
  );
  const cost = result.steps.find((step) => step.code === "cost");
  assert.equal(cost.ready, true);
  assert.match(cost.description, /仅覆盖 US 的 Amazon 手机壳/);
  assert.match(cost.description, /范围外仍可按真实证据评分/);
  assert.doesNotMatch(cost.description, /GLOBAL/);
});

test("automatic selection readiness reports an independent read failure", () => {
  assert.deepEqual(unavailableAutomaticSelectionReadiness(), {
    available: false,
    readyCount: 0,
    allReady: false,
    steps: [],
  });
});

test("cost readiness never combines logistics and conversion facts across markets", () => {
  const result = resolveAutomaticSelectionReadiness(
    [activeScoreRule],
    [
      { ...activeCostRule, conversion_rates: [] },
      { ...activeCostRule, market: "DE", fee_lines: [] },
      { ...activeCostRule, market: "GLOBAL" },
      { ...activeCostRule, market: undefined },
    ],
  );
  assert.equal(result.steps.find((step) => step.code === "cost").ready, false);
  assert.equal(result.allReady, false);
});

test("cost readiness names and deduplicates only independently configured markets", () => {
  const result = resolveAutomaticSelectionReadiness(
    [activeScoreRule],
    [
      { ...activeCostRule, market: "DE" },
      activeCostRule,
      activeCostRule,
      { ...activeCostRule, market: "JP", conversion_rates: [] },
    ],
  );
  const cost = result.steps.find((step) => step.code === "cost");
  assert.equal(cost.ready, true);
  assert.match(cost.description, /仅覆盖 DE、US/);
  assert.doesNotMatch(cost.description, /JP/);
});

test("malformed successful reads are unavailable rather than empty configuration", async () => {
  for (const payload of [null, {}, "not-a-list"]) {
    const result = await loadAutomaticSelectionReadiness(async () => ({ data: payload }));
    assert.deepEqual(result, unavailableAutomaticSelectionReadiness());
  }
});

test("automatic selection readiness loads only scoring and cost configuration and fails closed", async () => {
  const paths = [];
  const loaded = await loadAutomaticSelectionReadiness(async (path) => {
    paths.push(path);
    if (path === "/opportunity-score-rules") return { data: [activeScoreRule] };
    if (path === "/cost-rules") return { data: [activeCostRule] };
    throw new Error("legacy monitoring configuration must not be requested");
  });
  assert.deepEqual(paths.sort(), ["/cost-rules", "/opportunity-score-rules"]);
  assert.equal(loaded.allReady, true);

  const unavailable = await loadAutomaticSelectionReadiness(async (path) => {
    if (path === "/cost-rules") throw new Error("cost rules unavailable");
    return { data: [] };
  });
  assert.equal(unavailable.available, false);
});

test("automatic selection readiness forwards the page read cancellation signal", async () => {
  const controller = new AbortController();
  const signals = [];
  await loadAutomaticSelectionReadiness(async (_path, options = {}) => {
    signals.push(options.signal);
    return { data: [] };
  }, controller.signal);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal === controller.signal));
});
