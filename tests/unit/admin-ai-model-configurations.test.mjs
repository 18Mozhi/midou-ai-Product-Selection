import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { AiProviderSettingsStore } from "../../packages/credentials/dist/index.js";
import { registerAiProviderRoutes } from "../../apps/api/dist/ai-provider-routes.js";

const fallback = {
  provider: "environment",
  baseUrl: "http://192.168.80.10/v1",
  model: "old-model",
  apiKey: "fixture-old-secret",
  timeoutMs: 30000,
};
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "scoutops-model-configurations-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const active = new AiProviderSettingsStore(
    join(root, "ai.json"),
    "fixture-master-".repeat(5),
    "v1",
    fallback,
  );
  return { active, registry: active.configurations() };
}
const draft = (extra = {}) => ({
  name: "配置A",
  provider: "supplier A",
  baseUrl: "http://192.168.80.11/v1",
  model: "a-model",
  apiKey: "fixture-a-secret",
  clearApiKey: false,
  timeoutMs: 30000,
  chinaProcessingConfirmed: true,
  expectedVersion: 0,
  expectedRevision: 0,
  ...extra,
});
function two(t) {
  const f = fixture(t);
  const a = f.registry.save(draft(), "admin", "audit-a");
  const b = f.registry.save(
    draft({
      name: "配置B",
      provider: "supplier B",
      baseUrl: "http://192.168.80.12/v1",
      model: "b-model",
      apiKey: "fixture-b-secret",
      expectedRevision: 1,
    }),
    "admin",
    "audit-b",
  );
  return { ...f, a: a.id, b: b.id };
}

test("named configurations are independent, encrypted, masked and saving does not activate", (t) => {
  const f = two(t),
    list = f.registry.list();
  assert.equal(list.configurations.length, 2);
  assert.equal(list.revision, 2);
  assert.equal(list.activeConfigurationId, null);
  assert.equal(existsSync(f.active.file), false);
  assert.equal(f.active.read().model, "old-model");
  for (const secret of ["fixture-a-secret", "fixture-b-secret", "a-model", "配置A"])
    assert.equal(readFileSync(f.registry.file, "utf8").includes(secret), false);
  assert.equal(JSON.stringify(list).includes("fixture-a-secret"), false);
  assert.equal(JSON.stringify(list).includes("apiKey"), false);
  assert.deepEqual(f.active.configurations().list(), list);
});
test("one click uses a saved configuration, switches its own key and exposes exactly one active card", (t) => {
  const f = two(t);
  const a = f.registry.activate(f.a, 2, 0, "admin", "use-a");
  assert.equal(a.current.model, "a-model");
  assert.equal(f.active.read().apiKey, "fixture-a-secret");
  const b = f.registry.activate(f.b, 3, 1, "admin", "use-b");
  assert.equal(b.current.model, "b-model");
  assert.equal(f.active.read().apiKey, "fixture-b-secret");
  assert.equal(b.activeConfigurationId, f.b);
  assert.equal(b.configurations.filter((x) => x.active).length, 1);
  assert.equal(b.configurations.length, 2);
  assert.equal(
    f.active.history().length,
    1,
    "normal switches must not create a configuration-history collection",
  );
});
test("editing a nonactive configuration retains only its own bound key without switching", (t) => {
  const f = two(t);
  f.registry.activate(f.a, 2, 0, "admin", "use-a");
  const activeBytes = readFileSync(f.active.file);
  f.registry.save(
    draft({
      id: f.b,
      name: "B edited",
      provider: "supplier B",
      baseUrl: "http://192.168.80.12/v1",
      model: "b-new",
      apiKey: "",
      expectedRevision: 3,
      expectedVersion: 1,
    }),
    "admin",
    "edit-b",
  );
  const request = {
    ...draft({ baseUrl: "http://192.168.80.12/v1", apiKey: "", expectedVersion: 1 }),
  };
  delete request.name;
  delete request.expectedRevision;
  assert.equal(f.registry.preview(f.b, 4, request).apiKey, "fixture-b-secret");
  assert.deepEqual(readFileSync(f.active.file), activeBytes);
  assert.throws(
    () => f.registry.preview(f.b, 4, { ...request, baseUrl: "http://192.168.80.13/v1" }),
    /key_confirmation/,
  );
});
test("a saved anonymous configuration never borrows an active key even on the same endpoint", (t) => {
  const f = fixture(t);
  const created = f.registry.save(
    draft({ baseUrl: fallback.baseUrl, apiKey: "", clearApiKey: true }),
    "admin",
    "anonymous",
  );
  const request = { ...draft({ baseUrl: fallback.baseUrl, apiKey: "" }) };
  delete request.name;
  delete request.expectedRevision;
  assert.equal(f.registry.preview(created.id, 1, request).apiKey, "");
  assert.equal(f.active.read().apiKey, fallback.apiKey);
});
test("stale registry/version and endpoint/key errors fail without replacing either file", (t) => {
  const f = two(t),
    bytes = readFileSync(f.registry.file);
  for (const action of [
    () => f.registry.activate(f.a, 0, 0, "admin", "stale"),
    () => f.registry.activate(f.a, 2, 1, "admin", "stale"),
    () =>
      f.registry.save(
        draft({ id: f.b, baseUrl: "http://192.168.80.99/v1", apiKey: "", expectedRevision: 2 }),
        "admin",
        "bad",
      ),
    () =>
      f.registry.save(
        draft({ expectedRevision: 2, chinaProcessingConfirmed: false }),
        "admin",
        "bad",
      ),
  ])
    assert.throws(action);
  assert.equal(existsSync(f.active.file), false);
  assert.deepEqual(readFileSync(f.registry.file), bytes);
  assert.equal(existsSync(f.registry.file + ".lock"), false);
});
test("a post-switch registry failure is reported as uncertain; actual current config remains readable", (t) => {
  const f = two(t);
  f.registry.write = () => {
    throw Error("fixture_registry_write_failed");
  };
  assert.throws(() => f.registry.activate(f.b, 2, 0, "admin", "partial"), /registry_write_failed/);
  assert.equal(f.active.read().model, "b-model");
  assert.equal(f.registry.list().activeConfigurationId, f.b);
  assert.equal(existsSync(f.registry.file + ".lock"), false);
});
test("corrupt registry never becomes an empty list and cannot alter active settings", (t) => {
  const f = two(t);
  writeFileSync(f.registry.file, "invalid json");
  assert.throws(() => f.registry.list(), /unreadable/);
  assert.throws(() => f.registry.activate(f.a, 2, 0, "admin", "bad"), /unreadable/);
  assert.equal(existsSync(f.active.file), false);
});
test("configuration API saves without activation, then activates by stable id with audit and no key disclosure", async (t) => {
  const { active } = fixture(t),
    app = Fastify(),
    events = [];
  t.after(() => app.close());
  registerAiProviderRoutes(app, {
    store: active,
    auth: { authenticate: async () => ({ user: { id: "admin" } }) },
    authorization: { authorize: async () => {} },
    audit: { append: async (x) => events.push(x) },
    secureCookie: false,
    webOrigin: "https://scout.example.cn",
  });
  const request = (method, url, payload) =>
    app.inject({
      method,
      url,
      headers: {
        cookie: "scoutops_session=fixture",
        origin: "https://scout.example.cn",
        "x-request-id": "fixture",
        "x-trace-id": "fixture",
      },
      ...(payload ? { payload } : {}),
    });
  const saved = await request(
    "POST",
    "/api/v1/platform/ai-provider-settings/configurations",
    draft(),
  );
  assert.equal(saved.statusCode, 200);
  const created = saved.json().data;
  assert.equal(active.read().model, "old-model");
  assert.equal(created.configurations[0].name, "配置A");
  assert.equal(saved.body.includes("fixture-a-secret"), false);
  const used = await request(
    "POST",
    `/api/v1/platform/ai-provider-settings/configurations/${created.id}/use`,
    { expectedRevision: 1, expectedVersion: 0 },
  );
  assert.equal(used.statusCode, 200);
  assert.equal(used.json().data.current.model, "a-model");
  assert.equal(active.read().apiKey, "fixture-a-secret");
  assert.equal(used.body.includes("fixture-a-secret"), false);
  assert.equal(JSON.stringify(events).includes("fixture-a-secret"), false);
  assert.equal(events.length, 2);
  assert.equal(
    (await request("GET", "/api/v1/platform/ai-provider-settings/configurations")).json().data
      .activeConfigurationId,
    created.id,
  );
  assert.equal(
    (
      await request(
        "POST",
        `/api/v1/platform/ai-provider-settings/configurations/${created.id}/use`,
        { expectedRevision: 1, expectedVersion: 0 },
      )
    ).statusCode,
    409,
  );
});
test("all configuration operations retain superadmin and same-origin requirements", async (t) => {
  for (const allowed of [false, true]) {
    const { active } = fixture(t),
      app = Fastify();
    t.after(() => app.close());
    registerAiProviderRoutes(app, {
      store: active,
      auth: { authenticate: async () => ({ user: { id: "admin" } }) },
      authorization: {
        authorize: async () => {
          if (!allowed) {
            const e = Error("denied");
            e.statusCode = 403;
            throw e;
          }
        },
      },
      audit: { append: async () => {} },
      secureCookie: false,
      webOrigin: "https://scout.example.cn",
    });
    for (const [method, url] of [
      ["GET", "/api/v1/platform/ai-provider-settings/configurations"],
      ["POST", "/api/v1/platform/ai-provider-settings/configurations"],
      ["POST", "/api/v1/platform/ai-provider-settings/configurations/id/use"],
    ]) {
      const result = await app.inject({
        method,
        url,
        headers: {
          cookie: "scoutops_session=fixture",
          origin: allowed ? "https://other.example.cn" : "https://scout.example.cn",
        },
        ...(method === "POST" ? { payload: {} } : {}),
      });
      if (method === "GET" && allowed) assert.equal(result.statusCode, 200);
      else assert.equal(result.statusCode, 403);
    }
  }
});

test("new configuration requires its own secret or explicit no-key even on the active endpoint", (t) => {
  const f = fixture(t);
  assert.throws(
    () => f.registry.save(draft({ baseUrl: fallback.baseUrl, apiKey: "" }), "admin", "new"),
    /key_confirmation/,
  );
  assert.equal(existsSync(f.registry.file), false);
  assert.equal(f.active.read().apiKey, fallback.apiKey);
});

test("wx errors distinguish permissions, missing directory, contention and unknown results", async () => {
  const { aiSettingsLockError } =
    await import("../../packages/credentials/dist/ai-provider-settings.js");
  for (const prefix of ["ai_settings", "ai_configurations"])
    for (const [code, suffix] of [
      ["EACCES", "permission_denied"],
      ["EPERM", "permission_denied"],
      ["EEXIST", "busy"],
      ["ENOENT", "directory_missing"],
      ["EIO", "lock_failed"],
    ])
      assert.equal(aiSettingsLockError({ code }, prefix).code, prefix + "_" + suffix);
});

test("API reports a pre-lock permission error distinctly without secret or active changes", async (t) => {
  const { active } = fixture(t);
  const app = Fastify();
  t.after(() => app.close());
  const { aiSettingsLockError } =
    await import("../../packages/credentials/dist/ai-provider-settings.js");
  active.configurations = () => ({
    save() {
      throw aiSettingsLockError({ code: "EACCES" }, "ai_configurations");
    },
  });
  registerAiProviderRoutes(app, {
    store: active,
    auth: { authenticate: async () => ({ user: { id: "admin" } }) },
    authorization: { authorize: async () => {} },
    audit: { append: async () => {} },
    secureCookie: false,
    webOrigin: "https://scout.example.cn",
  });
  const reply = await app.inject({
    method: "POST",
    url: "/api/v1/platform/ai-provider-settings/configurations",
    headers: { cookie: "scoutops_session=fixture", origin: "https://scout.example.cn" },
    payload: draft(),
  });
  assert.equal(reply.statusCode, 503);
  assert.equal(reply.json().code, "ai_configurations_permission_denied");
  assert.match(reply.json().message, /没有配置目录写权限/);
  assert.equal(reply.body.includes("fixture-a-secret"), false);
  assert.equal(active.read().model, "old-model");
  assert.equal(existsSync(active.file), false);
});
