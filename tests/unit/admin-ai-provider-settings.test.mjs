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
