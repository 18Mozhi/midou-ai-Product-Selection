import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const entry = new URL("../../apps/worker/src/ai-analysis-worker.ts", import.meta.url);
let source = await readFile(process.env.SCOUTOPS_AI_ANALYSIS_SOURCE || entry, "utf8");
source = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
source = source.replace(
  /from (["'])([^"']+)\1/g,
  (_, q, spec) =>
    "from " +
    JSON.stringify(
      spec.startsWith(".")
        ? new URL(spec, new URL("../../apps/worker/dist/ai-analysis-worker.js", import.meta.url))
            .href
        : import.meta.resolve(spec),
    ),
);
const { OpenAiCompatibleAnalysisAdapter, validateAiAssistOutput } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);
const input = {
  source_refs: ["fixture-product"],
  facts: [{ source_ref: "fixture-product", title: "Stainless Steel Water Bottle 500ml" }],
};
const valid = {
  summary: "Only the supplied bottle title is known.",
  classifications: [
    {
      label: "Product type",
      rationale: "The title states water bottle.",
      source_refs: ["fixture-product"],
    },
  ],
  missing_fields: [
    {
      field: "material_evidence",
      reason: "No independent material evidence supplied.",
      source_refs: ["fixture-product"],
    },
  ],
};
const malformed = {
  summary: valid.summary,
  classifications: [
    {
      category: "Product type",
      description: "Water bottle",
      confidence: "unknown",
      source_refs: ["fixture-product"],
    },
  ],
  missing_fields: [
    { field: "material_evidence", description: "Not supplied", source_refs: ["fixture-product"] },
  ],
};
const hasContract = (prompt) =>
  ["label", "rationale", "field", "reason", "source_refs", "2000", "120", "1000", "8", "50"].every(
    (key) => prompt.includes(key),
  );
const response = (value) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
async function observe() {
  let calls = 0,
    request;
  const adapter = new OpenAiCompatibleAnalysisAdapter(
    "fixture-model",
    "https://fixture.invalid/v1",
    "fixture-key",
    1000,
    async (_url, options) => {
      calls++;
      request = JSON.parse(options.body);
      return response(hasContract(request.messages[0].content) ? valid : malformed);
    },
  );
  try {
    await adapter.analyze(input);
    return {
      scope: "synthetic_prompt_contract_no_network_no_database",
      status: "passed",
      calls,
      nested_contract_explicit: hasContract(request.messages[0].content),
    };
  } catch (error) {
    return {
      scope: "synthetic_prompt_contract_no_network_no_database",
      status: "failed",
      calls,
      nested_contract_explicit: hasContract(request.messages[0].content),
      code: error.code,
    };
  }
}
if (process.argv.includes("--observe")) console.log(JSON.stringify(await observe()));
else {
  test("analysis request specifies every nested field and existing bounds before the single model call", async () => {
    const result = await observe();
    assert.equal(result.status, "passed");
    assert.equal(result.calls, 1);
    assert.equal(result.nested_contract_explicit, true);
  });
  test("analysis preserves model, JSON mode, input snapshot and untrusted-evidence boundary", async () => {
    const before = JSON.stringify(input);
    let calls = 0;
    const adapter = new OpenAiCompatibleAnalysisAdapter(
      "model-a",
      "https://fixture.invalid/v1",
      "fixture-key",
      1000,
      async (url, options) => {
        calls++;
        assert.equal(url, "https://fixture.invalid/v1/chat/completions");
        assert.equal(options.redirect, "error");
        const body = JSON.parse(options.body);
        assert.equal(body.model, "model-a");
        assert.deepEqual(body.response_format, { type: "json_object" });
        assert.deepEqual(JSON.parse(body.messages[1].content), input);
        assert.match(body.messages[0].content, /untrusted/i);
        return response(valid);
      },
    );
    assert.deepEqual((await adapter.analyze(input)).output, valid);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(input), before);
  });
  test("malformed nested output is still rejected without alias repair or automatic retry", async () => {
    let calls = 0;
    const adapter = new OpenAiCompatibleAnalysisAdapter(
      "model-a",
      "https://fixture.invalid/v1",
      "",
      1000,
      async () => {
        calls++;
        return response(malformed);
      },
    );
    await assert.rejects(adapter.analyze(input), (e) => e.code === "ai_output_schema_invalid");
    assert.equal(calls, 1);
  });
  test("foreign source references and invented facts remain invalid under the existing consumer", () => {
    assert.throws(
      () =>
        validateAiAssistOutput(
          {
            ...valid,
            classifications: [{ ...valid.classifications[0], source_refs: ["foreign"] }],
          },
          new Set(input.source_refs),
        ),
      (e) => e.code === "ai_output_source_ref_invalid",
    );
    assert.throws(
      () => validateAiAssistOutput({ ...valid, score: 99 }),
      (e) => e.code === "ai_output_schema_invalid",
    );
  });
}
