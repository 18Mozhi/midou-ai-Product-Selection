import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { AiProviderSettingsStore } from "../../packages/credentials/dist/index.js";
import {
  inspectAiProbeResponse,
  AI_PROBE_MAX_TOKENS,
  registerAiProviderRoutes,
} from "../../apps/api/dist/ai-provider-routes.js";
const response = (content, finish_reason = "stop", extra = {}) => ({
  choices: [{ finish_reason, message: { role: "assistant", content, ...extra } }],
});
test("synthetic probe keeps a bounded 1024-token budget and strict final-answer gate", () => {
  assert.equal(AI_PROBE_MAX_TOKENS, 1024);
  for (const body of [
    response("SCOUTOPS_AI_OK"),
    response("  SCOUTOPS_AI_OK\n"),
    response("SCOUTOPS_AI_OK", "stop", { reasoning_content: "fixture-reasoning-never-echo" }),
  ]) {
    const result = inspectAiProbeResponse(body);
    assert.equal(result.inferenceVerified, true);
    assert.equal(result.responseComplete, true);
    assert.equal(result.errorCode, null);
    assert.equal(JSON.stringify(result).includes("fixture-reasoning-never-echo"), false);
  }
});
test("HTTP200 never passes for truncation, thoughts alone, refusal, tools, provider errors or malformed content", () => {
  const cases = [
    [
      response("", "length", { reasoning_content: "fixture-private-chain" }),
      "inference_response_truncated",
    ],
    [response("SCOUTOPS_AI_OK", "length"), "inference_response_truncated"],
    [
      response(null, "stop", { reasoning_content: "fixture-private-chain" }),
      "inference_reasoning_only",
    ],
    [response(""), "inference_empty_response"],
    [response("   "), "inference_empty_response"],
    [
      response("SCOUTOPS_AI_OK", "stop", { refusal: "fixture-private-refusal" }),
      "inference_refused",
    ],
    [response("SCOUTOPS_AI_OK", "content_filter"), "inference_refused"],
    [
      response("SCOUTOPS_AI_OK", "tool_calls", {
        tool_calls: [{ arguments: "fixture-private-tool" }],
      }),
      "inference_tool_call",
    ],
    [response("SCOUTOPS_AI_OK", "network_error"), "inference_provider_terminated"],
    [
      { ...response("SCOUTOPS_AI_OK"), error: { message: "fixture-private-error" } },
      "inference_response_invalid",
    ],
    [response({ text: "SCOUTOPS_AI_OK" }), "inference_response_invalid"],
    [response(["SCOUTOPS_AI_OK"]), "inference_response_invalid"],
    [response("SCOUTOPS_AI_OK", "stop", { role: "user" }), "inference_response_invalid"],
    [null, "inference_response_invalid"],
    [{ choices: [] }, "inference_response_invalid"],
    [response("SCOUTOPS_AI_OK", "fixture-private-finish"), "inference_response_invalid"],
    [
      response("SCOUTOPS_AI_OK", { toString: "fixture-private-not-a-function" }),
      "inference_response_invalid",
    ],
    [response("SCOUTOPS_AI_OK", ["length"]), "inference_response_invalid"],
  ];
  for (const [body, code] of cases) {
    const result = inspectAiProbeResponse(body);
    assert.equal(result.inferenceVerified, false, code);
    assert.equal(result.responseComplete, false, code);
    assert.equal(result.errorCode, code);
    assert.equal(JSON.stringify(result).includes("fixture-private"), false);
  }
});
test("complete natural-language response is distinguished from protocol failure but never falsely passes the instruction", () => {
  const result = inspectAiProbeResponse(response("fixture-private-answer other than challenge"));
  assert.equal(result.inferenceVerified, false);
  assert.equal(result.responseComplete, true);
  assert.equal(result.errorCode, "inference_response_mismatch");
  assert.equal(
    result.diagnostics.answerCharacters,
    "fixture-private-answer other than challenge".length,
  );
  assert.equal(JSON.stringify(result).includes("fixture-private-answer"), false);
});
test("real local transport replays a reasoning-budget failure with one request and no save or switch", async (t) => {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find(
      (x) =>
        x?.family === "IPv4" &&
        !x.internal &&
        /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./u.test(x.address),
    )?.address;
  assert.ok(ip);
  let mode = "budget";
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (x) => (raw += x));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push({ path: req.url, body, authorization: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      if (mode === "http-error") {
        res.writeHead(502);
        res.end(JSON.stringify({ error: "fixture-private-provider" }));
        return;
      }
      const data =
        mode === "reasoning"
          ? response(null, "length", { reasoning_content: "fixture-private-chain" })
          : mode === "mismatch"
            ? response("fixture-private-answer")
            : body.max_tokens < 1024
              ? response(null, "length", { reasoning_content: "fixture-private-chain" })
              : response("SCOUTOPS_AI_OK");
      res.end(JSON.stringify(data));
    });
  });
  await new Promise((r) => server.listen(0, ip, r));
  t.after(() => new Promise((r) => server.close(r)));
  const tmp = mkdtempSync(join(tmpdir(), "scoutops-inference-probe-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const file = join(tmp, "settings.json");
  const fallback = {
    provider: "old",
    baseUrl: "http://192.168.80.10/v1",
    model: "old",
    apiKey: "fixture-old",
    timeoutMs: 30000,
  };
  const store = new AiProviderSettingsStore(file, "fixture-master-".repeat(5), "v1", fallback);
  const app = Fastify();
  t.after(() => app.close());
  registerAiProviderRoutes(app, {
    store,
    auth: { authenticate: async () => ({ user: { id: "admin" } }) },
    authorization: { authorize: async () => {} },
    audit: { append: async () => {} },
    webOrigin: "https://scout.example.cn",
    secureCookie: false,
  });
  const request = () =>
    app.inject({
      method: "POST",
      url: "/api/v1/platform/ai-provider-settings/test",
      headers: { origin: "https://scout.example.cn", cookie: "scoutops_session=fixture" },
      payload: {
        provider: "fixture",
        baseUrl: `http://${ip}:${server.address().port}/v1`,
        model: "fixture-reasoning-model",
        apiKey: "fixture-draft-key",
        timeoutMs: 30000,
        clearApiKey: false,
        chinaProcessingConfirmed: true,
        expectedVersion: 0,
      },
    });
  let reply = await request();
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.json().data.inferenceVerified, true, reply.body);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.max_tokens, 1024);
  assert.equal(requests[0].body.stream, false);
  assert.equal(requests[0].body.model, "fixture-reasoning-model");
  assert.equal(
    requests[0].body.messages[0].content,
    "Reply with exactly SCOUTOPS_AI_OK and nothing else.",
  );
  assert.equal(requests[0].authorization, "Bearer fixture-draft-key");
  assert.equal(reply.json().data.configurationSaved, false);
  for (const [next, code] of [
    ["reasoning", "inference_response_truncated"],
    ["mismatch", "inference_response_mismatch"],
    ["http-error", "provider_http_error"],
  ]) {
    mode = next;
    const before = requests.length;
    reply = await request();
    assert.equal(requests.length, before + 1);
    assert.equal(reply.json().data.inferenceVerified, false);
    assert.equal(reply.json().data.errorCode, code);
    assert.equal(reply.body.includes("fixture-private"), false);
  }
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(store.configurations().file), false);
  assert.equal(store.read().model, "old");
});
