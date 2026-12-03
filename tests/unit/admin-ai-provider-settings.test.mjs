import test from "node:test";
import { createServer, request as nativeRequest } from "node:http";
import { networkInterfaces } from "node:os";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import {
  AiProviderSettingsStore,
  aiProviderSettingsFile,
  publicAiSettings,
  resolveAiEndpoint,
  aiProviderFetch,
  pinnedAiLookup,
  sealCredential,
} from "../../packages/credentials/dist/index.js";
import {
  configuredIntelligenceClassifier,
  configuredAnalysisAdapter,
} from "../../apps/worker/dist/configured-ai-provider.js";
import { registerAiProviderRoutes } from "../../apps/api/dist/ai-provider-routes.js";
const fallback = {
  provider: "原服务",
  baseUrl: "http://192.168.1.203:8588/v1",
  model: "old-model",
  apiKey: "old-private-key",
  timeoutMs: 30000,
};
const draft = (extra = {}) => ({
  provider: "新服务",
  baseUrl: fallback.baseUrl,
  model: "new-model",
  apiKey: "",
  clearApiKey: false,
  timeoutMs: 20000,
  expectedVersion: 0,
  chinaProcessingConfirmed: true,
  ...extra,
});
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "scoutops-ai-settings-unit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "ai.json");
  return {
    file,
    store: new AiProviderSettingsStore(file, "test-master-key-".repeat(4), "v1", fallback),
  };
}
test("missing override uses environment; administrator save is encrypted and masked", (t) => {
  const { file, store } = fixture(t);
  assert.equal(store.read().source, "environment");
  const saved = store.save(draft(), "admin-1");
  assert.equal(saved.version, 1);
  assert.equal(saved.apiKey, fallback.apiKey);
  const disk = readFileSync(file, "utf8");
  for (const text of [fallback.apiKey, "new-model", "新服务"]) assert.ok(!disk.includes(text));
  const masked = publicAiSettings(saved);
  assert.equal(masked.keyConfigured, true);
  assert.ok(!("apiKey" in masked));
  assert.equal(store.read().updatedBy, "admin-1");
});
test("optimistic version, explicit key clearance and endpoint binding", (t) => {
  const { store } = fixture(t);
  assert.throws(
    () => store.save(draft({ baseUrl: "https://models.example.cn/v1" }), "admin"),
    /key_confirmation/,
  );
  store.save(draft({ apiKey: "new-secret", baseUrl: "https://models.example.cn/v1" }), "admin");
  assert.throws(() => store.save(draft(), "admin"), /version_conflict/);
  const next = store.save(draft({ expectedVersion: 1, clearApiKey: true }), "admin");
  assert.equal(next.apiKey, "");
  assert.equal(next.version, 2);
});
test("validation never mutates active configuration", (t) => {
  const { store, file } = fixture(t);
  for (const extra of [
    { chinaProcessingConfirmed: false },
    { timeoutMs: 0 },
    { provider: "" },
    { model: "x\n" },
    { baseUrl: "https://user:pass@example.cn/v1" },
    { apiKey: "secret\n" },
    { clearApiKey: true, apiKey: "secret" },
    { unknown: true },
  ])
    assert.throws(() => store.save(draft(extra), "admin"));
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(file + ".lock"), false);
});
test("tampering, wrong master and invalid ciphertext fail closed, not environment fallback", (t) => {
  const { store, file } = fixture(t);
  store.save(draft(), "admin");
  const original = readFileSync(file, "utf8");
  const envelope = JSON.parse(original);
  envelope.version++;
  writeFileSync(file, JSON.stringify(envelope));
  assert.throws(() => store.read(), /unreadable/);
  writeFileSync(file, original);
  assert.throws(
    () => new AiProviderSettingsStore(file, "wrong-key".repeat(8), "v1", fallback).read(),
    /unreadable/,
  );
  writeFileSync(file, "broken");
  assert.throws(() => store.read(), /unreadable/);
});
test("occupied writer lock is not removed and configuration remains pristine", (t) => {
  const { store, file } = fixture(t);
  writeFileSync(file + ".lock", "other-writer");
  assert.throws(() => store.save(draft(), "admin"), /busy/);
  assert.equal(readFileSync(file + ".lock", "utf8"), "other-writer");
  assert.equal(store.read().version, 0);
});
test("new jobs select new provider while in-flight classifier and analysis snapshots remain pinned", (t) => {
  const { store } = fixture(t);
  const classifier = configuredIntelligenceClassifier(store, 12000),
    adapter = configuredAnalysisAdapter(store);
  const inFlight = classifier.snapshot(),
    analysisInFlight = adapter.snapshot();
  store.save(
    draft({ model: "model-b", apiKey: "provider-b-key", baseUrl: "https://models.example.cn/v1" }),
    "admin",
  );
  const next = classifier.snapshot();
  assert.equal(inFlight.model, "old-model");
  assert.equal(analysisInFlight.model, "old-model");
  assert.equal(next.model, "model-b");
  assert.equal(next.baseUrl, "https://models.example.cn/v1");
  assert.equal(next.apiKey, "provider-b-key");
  assert.equal(next.timeoutMs, 12000);
  assert.equal(adapter.snapshot().model, "model-b");
});
test("deny control-plane/metadata/IPv6/cleartext public endpoints before network", async () => {
  for (const url of [
    "http://127.0.0.1/v1",
    "http://169.254.169.254/v1",
    "http://[::1]/v1",
    "http://8.8.8.8/v1",
    "https://user:pass@192.168.1.203/v1",
  ])
    await assert.rejects(resolveAiEndpoint(new URL(url)), /forbidden|https_required/);
  await assert.rejects(aiProviderFetch("http://127.0.0.1/v1/models"), /forbidden/);
  assert.equal((await resolveAiEndpoint(new URL(fallback.baseUrl))).address, "192.168.1.203");
});
test("production settings path cannot be redirected", () => {
  assert.throws(
    () =>
      aiProviderSettingsFile({ NODE_ENV: "production", AI_PROVIDER_SETTINGS_FILE: "/tmp/ai.json" }),
    /path_invalid/,
  );
});
async function apiFixture(t, authorized = true) {
  const f = fixture(t),
    app = Fastify(),
    audits = [];
  t.after(() => app.close());
  app.setErrorHandler((error, _r, reply) =>
    reply.code(error.statusCode ?? 500).send({ error: { code: error.code } }),
  );
  registerAiProviderRoutes(app, {
    store: f.store,
    audit: { append: async (x) => audits.push(x) },
    auth: { authenticate: async () => ({ user: { id: "admin" } }) },
    authorization: {
      authorize: async (input) => {
        assert.equal(input.capability, "platform:superadmin");
        if (!authorized) throw Object.assign(new Error("forbidden"), { statusCode: 403 });
      },
    },
    secureCookie: false,
    webOrigin: "http://localhost:5173",
  });
  const headers = {
    cookie: "scoutops_session=test",
    origin: "http://localhost:5173",
    "x-request-id": "test-request",
    "x-trace-id": "test-trace",
  };
  return { ...f, app, headers, audits };
}
test("admin API saves and reads masked actual receipt; audit contains no key", async (t) => {
  const { app, headers, store, audits } = await apiFixture(t);
  const response = await app.inject({
    method: "PUT",
    url: "/api/v1/platform/ai-provider-settings",
    headers,
    payload: draft(),
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().data.version, 1);
  assert.equal(store.read().model, "new-model");
  assert.ok(!response.body.includes(fallback.apiKey));
  assert.ok(!JSON.stringify(audits).includes(fallback.apiKey));
  const read = await app.inject({ url: "/api/v1/platform/ai-provider-settings", headers });
  assert.equal(read.headers["cache-control"], "private, no-store");
  assert.ok(!("apiKey" in read.json().data));
});
test("non-admin and cross-origin cannot save", async (t) => {
  const { app, headers, store } = await apiFixture(t, false);
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: "/api/v1/platform/ai-provider-settings",
        headers,
        payload: draft(),
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ url: "/api/v1/platform/ai-provider-settings", headers })).statusCode,
    403,
  );
  assert.equal(store.read().version, 0);
});
test("cross-origin admin request rejected before audit and file write", async (t) => {
  const { app, headers, store, audits } = await apiFixture(t);
  assert.equal(
    (
      await app.inject({
        method: "PUT",
        url: "/api/v1/platform/ai-provider-settings",
        headers: { ...headers, origin: "https://evil.example" },
        payload: draft(),
      })
    ).statusCode,
    403,
  );
  assert.equal(store.read().version, 0);
  assert.equal(audits.length, 0);
});

test("actual local HTTP transport sends selected provider model/key and preserves in-flight snapshot", async (t) => {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find(
      (x) =>
        x &&
        x.family === "IPv4" &&
        !x.internal &&
        /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./u.test(x.address),
    )?.address;
  assert.ok(ip, "local RFC1918 adapter required for guarded transport proof");
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (part) => (raw += part));
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push({ model: body.model, key: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "fixture",
                  classifications: [],
                  missing_fields: [],
                }),
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { store } = fixture(t);
  const baseUrl = `http://${ip}:${server.address().port}/v1`;
  store.save(draft({ baseUrl, apiKey: "fixture-a", model: "model-a" }), "admin");
  const adapter = configuredAnalysisAdapter(store),
    inFlight = adapter.snapshot();
  store.save(
    draft({ baseUrl, apiKey: "fixture-b", model: "model-b", expectedVersion: 1 }),
    "admin",
  );
  await inFlight.analyze({ source_refs: [] });
  await adapter.snapshot().analyze({ source_refs: [] });
  assert.deepEqual(requests, [
    { model: "model-a", key: "Bearer fixture-a" },
    { model: "model-b", key: "Bearer fixture-b" },
  ]);
});

test("pinned DNS callback supports Node20 all-address lookup and one-address lookup", () => {
  const lookup = pinnedAiLookup("192.168.1.203");
  let all, one;
  lookup("fixture.invalid", { all: true }, (error, address, family) => {
    assert.equal(error, null);
    all = { address, family };
  });
  lookup("fixture.invalid", { all: false }, (error, address, family) => {
    assert.equal(error, null);
    one = { address, family };
  });
  assert.deepEqual(all, { address: [{ address: "192.168.1.203", family: 4 }], family: undefined });
  assert.deepEqual(one, { address: "192.168.1.203", family: 4 });
});

test("actual native HTTP all-address lookup uses the pinned address without DNS re-resolution", async (t) => {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find(
      (x) =>
        x &&
        x.family === "IPv4" &&
        !x.internal &&
        /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./u.test(x.address),
    )?.address;
  assert.ok(ip);
  const server = createServer((_req, res) => res.end("fixture-ok"));
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const value = await new Promise((resolve, reject) => {
    const request = nativeRequest(
      `http://fixture.invalid:${server.address().port}/`,
      { lookup: pinnedAiLookup(ip), autoSelectFamily: true },
      (response) => {
        let body = "";
        response.on("data", (part) => (body += part));
        response.on("end", () => resolve(body));
      },
    );
    request.on("error", reject);
    request.end();
  });
  assert.equal(value, "fixture-ok");
});

test("history persists encrypted supplier/model keys; switching appends a version without overwriting", (t) => {
  const { store, file } = fixture(t);
  store.save(
    draft({ provider: "supplier-a", apiKey: "history-secret-a", model: "model-a" }),
    "admin-a",
  );
  store.save(
    draft({
      provider: "supplier-b",
      baseUrl: "https://b.example.cn/v1",
      apiKey: "history-secret-b",
      model: "model-b",
      expectedVersion: 1,
    }),
    "admin-b",
  );
  const history = store.history();
  assert.deepEqual(
    history.map((x) => x.version),
    [2, 1, 0],
  );
  assert.ok(!JSON.stringify(history).includes("history-secret"));
  assert.ok(!readFileSync(file, "utf8").includes("history-secret"));
  const reopened = new AiProviderSettingsStore(file, "test-master-key-".repeat(4), "v1", fallback);
  const saved = reopened.restore(1, 2, "admin-switch", true);
  assert.equal(saved.version, 3);
  assert.equal(saved.apiKey, "history-secret-a");
  assert.equal(saved.provider, "supplier-a");
  assert.equal(saved.model, "model-a");
  assert.deepEqual(
    reopened.history().map((x) => x.version),
    [3, 2, 1, 0],
  );
  const bytes = readFileSync(file);
  assert.throws(() => reopened.restore(2, 2, "stale", true), /conflict/);
  assert.deepEqual(readFileSync(file), bytes);
  assert.throws(() => reopened.restore(2, 3, "admin", false), /input/);
  assert.throws(() => reopened.restore(999, 3, "admin", true), /not_found/);
});

test("draft preview preserves active bytes and does not reuse a key for another endpoint", (t) => {
  const { store, file } = fixture(t);
  store.save(draft(), "admin");
  const before = readFileSync(file);
  assert.equal(store.preview(draft({ expectedVersion: 1 })).apiKey, fallback.apiKey);
  assert.throws(
    () => store.preview(draft({ expectedVersion: 1, baseUrl: "https://other.example.cn/v1" })),
    /key_confirmation/,
  );
  assert.deepEqual(readFileSync(file), before);
  assert.equal(store.read().version, 1);
});

test("history and explicit restore API are masked, audited and version guarded", async (t) => {
  const { store, app, headers, audits, file } = await apiFixture(t);
  store.save(draft({ apiKey: "archive-secret" }), "admin");
  store.save(draft({ model: "second-model", expectedVersion: 1 }), "admin");
  const history = await app.inject({
    url: "/api/v1/platform/ai-provider-settings/history",
    headers,
  });
  assert.equal(history.statusCode, 200);
  assert.ok(!history.body.includes("archive-secret"));
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/platform/ai-provider-settings/restore",
    headers,
    payload: { version: 1, expectedVersion: 2, chinaProcessingConfirmed: true },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().data.version, 3);
  assert.equal(store.read().apiKey, "archive-secret");
  assert.equal(store.read().model, "new-model");
  assert.ok(!JSON.stringify(audits).includes("archive-secret"));
  const before = readFileSync(file);
  const stale = await app.inject({
    method: "POST",
    url: "/api/v1/platform/ai-provider-settings/restore",
    headers,
    payload: { version: 2, expectedVersion: 2, chinaProcessingConfirmed: true },
  });
  assert.equal(stale.statusCode, 409);
  assert.deepEqual(readFileSync(file), before);
});

test("new history/probe endpoints retain superadmin and same-origin gates", async (t) => {
  const { app, headers } = await apiFixture(t, false);
  assert.equal(
    (await app.inject({ url: "/api/v1/platform/ai-provider-settings/history", headers }))
      .statusCode,
    403,
  );
  for (const endpoint of ["restore", "models", "test"]) {
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/platform/ai-provider-settings/${endpoint}`,
          headers,
          payload: draft(),
        })
      ).statusCode,
      403,
    );
  }
  const authorized = await apiFixture(t, true);
  for (const endpoint of ["restore", "models", "test"]) {
    assert.equal(
      (
        await authorized.app.inject({
          method: "POST",
          url: `/api/v1/platform/ai-provider-settings/${endpoint}`,
          headers: { ...authorized.headers, origin: "https://other.invalid" },
          payload: draft(),
        })
      ).statusCode,
      403,
    );
  }
});

test("real local provider model discovery and synthetic inference use draft config without saving", async (t) => {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find(
      (x) =>
        x?.family === "IPv4" &&
        !x.internal &&
        /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./u.test(x.address),
    )?.address;
  assert.ok(ip);
  let mode = "ok";
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (x) => (raw += x));
    req.on("end", () => {
      requests.push({
        url: req.url,
        authorization: req.headers.authorization,
        body: raw ? JSON.parse(raw) : null,
      });
      res.setHeader("content-type", "application/json");
      if (mode === "unauthorized") {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "fixture-private-response-never-echo" }));
        return;
      }
      if (req.url === "/v1/models") {
        res.end(
          JSON.stringify(
            mode === "bad-list"
              ? { wrong: [] }
              : {
                  data: [
                    { id: "model-a" },
                    { id: "model-a" },
                    { id: "model-b" },
                    { id: "bad\nmodel" },
                  ],
                },
          ),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { content: mode === "wrong-answer" ? "wrong" : "SCOUTOPS_AI_OK" } }],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "0.0.0.0", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { app, headers, store, file } = await apiFixture(t);
  const body = draft({
    provider: "draft supplier",
    baseUrl: `http://${ip}:${server.address().port}/v1`,
    model: "model-b",
    apiKey: "draft-secret",
  });
  const models = await app.inject({
    method: "POST",
    url: "/api/v1/platform/ai-provider-settings/models",
    headers,
    payload: { ...body, model: "" },
  });
  assert.equal(models.statusCode, 200, models.body);
  assert.deepEqual(models.json().data.models, [{ id: "model-a" }, { id: "model-b" }]);
  const tested = await app.inject({
    method: "POST",
    url: "/api/v1/platform/ai-provider-settings/test",
    headers,
    payload: body,
  });
  assert.equal(tested.json().data.inferenceVerified, true, tested.body);
  assert.equal(tested.json().data.configurationSaved, false);
  assert.equal(requests[0].authorization, "Bearer draft-secret");
  assert.equal(requests[1].body.model, "model-b");
  assert.equal(
    requests[1].body.messages[0].content,
    "Reply with exactly SCOUTOPS_AI_OK and nothing else.",
  );
  assert.equal(requests[1].body.max_tokens, 1024);
  assert.ok(!tested.body.includes("draft-secret"));
  mode = "wrong-answer";
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/platform/ai-provider-settings/test",
        headers,
        payload: body,
      })
    ).json().data.inferenceVerified,
    false,
  );
  mode = "unauthorized";
  const failed = await app.inject({
    method: "POST",
    url: "/api/v1/platform/ai-provider-settings/test",
    headers,
    payload: body,
  });
  assert.equal(failed.json().data.status, 401);
  assert.ok(!failed.body.includes("fixture-private-response"));
  mode = "bad-list";
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/platform/ai-provider-settings/models",
        headers,
        payload: body,
      })
    ).json().data.reachable,
    false,
  );
  assert.equal(store.read().version, 0);
  assert.equal(existsSync(file), false);
  assert.equal(requests.length, 5);
});

test("legacy single-version encrypted payload remains readable without fabricated older history", (t) => {
  const { store, file } = fixture(t);
  const value = {
    ...fallback,
    version: 5,
    source: "administrator",
    updatedAt: new Date().toISOString(),
    updatedBy: "legacy-admin",
    chinaProcessingConfirmed: true,
  };
  const sealed = sealCredential(
    { encoding: "utf8", value: JSON.stringify(value) },
    "test-master-key-".repeat(4),
    { assetId: "platform-ai-provider", assetVersion: 5, kind: "ai_provider", keyVersion: "v1" },
  );
  writeFileSync(
    file,
    JSON.stringify({
      schema: 1,
      version: 5,
      keyVersion: "v1",
      nonce: sealed.nonce.toString("base64"),
      tag: sealed.authTag.toString("base64"),
      ciphertext: sealed.ciphertext.toString("base64"),
    }),
    { mode: 0o600 },
  );
  assert.deepEqual(
    store.history().map((x) => x.version),
    [5],
  );
  store.save(draft({ expectedVersion: 5 }), "new-admin");
  assert.deepEqual(
    store.history().map((x) => x.version),
    [6, 5],
  );
});

test("history above the old32KiB limit stays encrypted and is not silently truncated", (t) => {
  const { store, file } = fixture(t);
  for (let i = 0; i < 14; i++)
    store.save(
      draft({
        expectedVersion: i,
        apiKey: "fixture-secret-" + "x".repeat(3000),
        model: "model-" + i,
      }),
      "admin",
    );
  assert.ok(readFileSync(file).length > 32768);
  assert.equal(store.history().length, 15);
  assert.equal(store.history().at(-1).version, 0);
  assert.ok(!readFileSync(file, "utf8").includes("fixture-secret"));
});

test("history writes use v2 envelopes so legacy v1-only writers fail closed instead of erasing history", (t) => {
  const { store, file } = fixture(t);
  store.save(draft(), "admin");
  const envelope = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(envelope.schema, 2);
  assert.notEqual(envelope.schema, 1);
  assert.equal(store.read().version, 1);
  assert.deepEqual(
    store.history().map((x) => x.version),
    [1, 0],
  );
  envelope.schema = 99;
  writeFileSync(file, JSON.stringify(envelope));
  assert.throws(() => store.read(), /unreadable/);
});
