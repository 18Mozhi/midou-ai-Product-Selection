import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { registerProviderAdapterRoutes } from "../../apps/api/dist/provider-adapter-routes.js";
import { createServer } from "node:http";
import {
  ProviderHealthMonitor,
  monitoredProviderCodes,
  providerHealthCandidateSql,
} from "../../apps/api/dist/provider-health-monitor.js";
import { ProviderAdapterService } from "../../apps/api/dist/provider-adapter-service.js";
import { MySqlProviderAdapterRepository } from "../../apps/api/dist/mysql-provider-adapter-repository.js";
import { PublicRssRecovery } from "../../apps/api/dist/public-rss-recovery.js";
import { CrawlerSchedulerRepository } from "../../apps/api/dist/crawler-scheduler-repository.js";
import { ProviderAdapterRegistry } from "../../packages/provider-adapters/dist/index.js";
import {
  createBuiltinSourceAdapters,
  FixedSyndicationFeedAdapter,
} from "../../packages/provider-sources/dist/index.js";
const id = "00000000-0000-4000-8000-000000000001",
  options = { enabled: true, actorId: id, pollMs: 1000, intervalMs: 300000 };
function poolFixture({ candidate = id, lock = 1, fail = false } = {}) {
  const calls = [];
  let released = 0;
  return {
    calls,
    released: () => released,
    pool: {
      getConnection: async () => ({
        release() {
          released++;
        },
        destroy() {},
        async query(q, p) {
          const sql = typeof q === "string" ? q : q.sql;
          calls.push({ sql, p });
          if (sql.includes("GET_LOCK")) return [[{ acquired: lock }]];
          if (sql.includes("RELEASE_LOCK")) return [[{ released: 1 }]];
          if (fail) throw Error("do-not-expose-cookie-url");
          assert.equal(sql, providerHealthCandidateSql);
          return [candidate ? [{ id: candidate }] : []];
        },
      }),
    },
  };
}
test("candidate policy covers public sources and preserves review, expiry and blocked-source guards", () => {
  assert.ok(monitoredProviderCodes.length > 130);
  assert.deepEqual(
    monitoredProviderCodes,
    createBuiltinSourceAdapters()
      .filter(
        (a) =>
          a.key !== "amazon_product" &&
          ["public_rss", "public_api", "public_page"].includes(a.accessMode),
      )
      .map((a) => a.key),
  );
  assert.equal(monitoredProviderCodes.includes("amazon_product"), false);
  assert.equal(monitoredProviderCodes.includes("1688_search"), false);
  assert.match(providerHealthCandidateSql, /terms_review_status='approved'/);
  assert.match(providerHealthCandidateSql, /terms_expires_at>\?/);
  assert.match(providerHealthCandidateSql, /health_status,'unknown'\)<>'blocked'/);
  assert.match(providerHealthCandidateSql, /ORDER BY COALESCE\(h.last_checked_at/);
  assert.equal(
    /collection_tasks|browser_collection_jobs|\bUPDATE\s|\bINSERT\s/i.test(
      providerHealthCandidateSql,
    ),
    false,
  );
});
test("monitor observes actual RSS over owned HTTP and parser, writes only health and never scans business history", async () => {
  let server,
    hits = [],
    records = [];
  const rss =
    "<rss><channel><item><guid>health-fixture</guid><title>Portable fan</title><link>https://techcrunch.com/example</link><description>Product</description><pubDate>Sun, 18 Oct 2026 02:00:00 GMT</pubDate></item></channel></rss>";
  try {
    server = createServer((req, res) => {
      hits.push(req.url);
      res.setHeader(
        "content-type",
        req.url === "/robots.txt" ? "text/plain" : "application/rss+xml",
      );
      res.end(req.url === "/robots.txt" ? "User-agent: *\nAllow: /feed/" : rss);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const registry = new ProviderAdapterRegistry({
      healthTimeoutMs: 1000,
      maxResponseBytes: 100000,
      maxItemsPerBatch: 100,
    });
    registry.register(
      new FixedSyndicationFeedAdapter(
        "feed_techcrunch",
        "https://techcrunch.com/feed/",
        "TechCrunch",
        async (url, init) => {
          assert.ok(String(url).startsWith("https://techcrunch.com/"));
          return fetch("http://127.0.0.1:" + server.address().port + new URL(url).pathname, init);
        },
      ),
    );
    const provider = {
      id,
      code: "feed_techcrunch",
      name: "TechCrunch",
      accessMode: "public_rss",
      targetUrl: "https://techcrunch.com/feed/",
      parserVersion: "syndication-feed-v1",
      timeoutMs: 1000,
      fields: [],
      status: "enabled",
      circuitFailureThreshold: 5,
    };
    const service = new ProviderAdapterService(
      {
        getProvider: async () => provider,
        findReplay: async () => null,
        recordHealth: async (i) => {
          records.push(i);
          return {
            providerId: id,
            healthStatus: i.signal.status,
            lastCheckedAt: i.now.toISOString(),
          };
        },
        runtimeWindow: () => assert.fail("history scan"),
        compatibilityMatrix: () => assert.fail("evidence scan"),
        runtimeCircuit: () => assert.fail("unneeded circuit query"),
      },
      registry,
    );
    const f = poolFixture();
    const monitor = new ProviderHealthMonitor(f.pool, service, options);
    assert.equal((await monitor.processOnce()).status, "ready");
    assert.deepEqual(hits, ["/robots.txt", "/feed/"]);
    assert.equal(records.length, 1);
    assert.equal(records[0].signal.status, "ready");
    assert.equal(f.released(), 1);
    assert.equal(f.calls.at(-1).sql.includes("RELEASE_LOCK"), true);
  } finally {
    if (server) await new Promise((r) => server.close(r));
  }
});
for (const v of [{ candidate: null }, { lock: 0 }, { fail: true }])
  test("idle/other owner/error does not leak or recover " + JSON.stringify(v), async () => {
    const f = poolFixture(v);
    let probes = 0;
    const m = new ProviderHealthMonitor(
      f.pool,
      {
        observe: async () => {
          probes++;
        },
      },
      options,
    );
    if (v.fail) {
      await assert.rejects(m.processOnce());
      assert.equal(m.snapshot().last_error_code, "provider_health_monitor_failed");
      assert.equal(JSON.stringify(m.snapshot()).includes("cookie"), false);
    } else await m.processOnce();
    assert.equal(probes, 0);
    assert.equal(f.released(), 1);
  });
test("one in-flight observation, stop waits and disables subsequent work", async () => {
  let finish;
  const waiting = new Promise((r) => (finish = r));
  const f = poolFixture();
  const m = new ProviderHealthMonitor(f.pool, { observe: () => waiting }, options);
  const first = m.processOnce();
  await new Promise((r) => setImmediate(r));
  assert.equal((await m.processOnce()).status, "busy");
  let stopped = false;
  const stopping = m.stop().then(() => (stopped = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, false);
  finish({ healthStatus: "blocked", lastCheckedAt: new Date().toISOString() });
  await first;
  await stopping;
  assert.equal((await m.processOnce()).status, "disabled");
  assert.equal(f.released(), 1);
});
test("status repository is one metadata join with no task/evidence/history/secret scan", async () => {
  const calls = [];
  const repo = new MySqlProviderAdapterRepository({
    query: async (q) => {
      calls.push(q);
      return [[]];
    },
  });
  await repo.listStatus();
  assert.equal(calls.length, 1);
  assert.match(calls[0], /LEFT JOIN provider_adapter_health/);
  assert.equal(
    /collection_subqueries|evidence|credential|FOR UPDATE|password|cookie/i.test(calls[0]),
    false,
  );
});
test("automatic recovery off means no query, browser probe or recovery", async () => {
  const r = new PublicRssRecovery(
    { query: () => assert.fail("candidate scan") },
    { probe: () => assert.fail("probe") },
    { recoverProvider: () => assert.fail("recover") },
    { enabled: true, actorId: id, pollMs: 1000, cooldownMs: 1000 },
    undefined,
    undefined,
    undefined,
    undefined,
    async () => false,
  );
  assert.equal((await r.processOnce()).status, "disabled");
});
test("a shutdown during a probe is checked under producer lock before any automatic source mutation", async () => {
  const calls = [];
  const c = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release() {},
    query: async (q) => {
      calls.push(q);
      if (q.includes("primary_account_id")) return [[{ primary_account_id: id }]];
      if (q.includes("automatic_source_schedules")) return [[]];
      assert.fail("no circuit reads/writes after intake off");
    },
  };
  const repo = new CrawlerSchedulerRepository({ getConnection: async () => c }, true);
  const r = await repo.recoverProvider({
    providerId: id,
    actorId: id,
    idempotencyKey: "key",
    now: new Date(),
    automaticRecovery: { providerVersion: 1, openedAt: new Date() },
  });
  assert.equal(r.recovered, false);
  assert.ok(calls[0].includes("FOR UPDATE"));
  assert.ok(calls[1].includes("LOCK IN SHARE MODE"));
});

import { loadRuntimeConfig } from "../../packages/config/dist/index.js";
test("monitor config has bounded intervals and safe disabling", () => {
  const c = loadRuntimeConfig({ NODE_ENV: "test" }, "api");
  assert.equal(c.providerAdapters.healthMonitorIntervalMs, 300000);
  assert.equal(c.providerAdapters.healthMonitorPollMs, 1000);
  assert.equal(
    loadRuntimeConfig({ NODE_ENV: "test", PROVIDER_HEALTH_MONITOR_ENABLED: "false" }, "api")
      .providerAdapters.healthMonitorEnabled,
    false,
  );
  assert.throws(() =>
    loadRuntimeConfig({ NODE_ENV: "test", PROVIDER_HEALTH_MONITOR_INTERVAL_MS: "1" }, "api"),
  );
});

test("light status route authenticates/authorizes before read and exposes safe monitor metadata only", async () => {
  let deny = false,
    reads = 0;
  const app = Fastify();
  app.setErrorHandler((e, r, p) => p.code(e.statusCode || 500).send({ code: e.code }));
  registerProviderAdapterRoutes(app, {
    auth: { authenticate: async () => ({ user: { id }, session: { id } }) },
    authorization: {
      authorize: async (c) => {
        assert.equal(c.capability, "provider:configure");
        if (deny) {
          const e = new Error("denied");
          e.statusCode = 403;
          throw e;
        }
      },
    },
    secureCookie: false,
    webOrigin: "http://localhost",
    service: {
      status: async () => {
        reads++;
        return [{ id, name: "Feed" }];
      },
    },
    monitor: {
      snapshot: () => ({
        status: "running",
        interval_ms: 300000,
        last_tick_at: null,
        last_probe_at: null,
        last_error_code: null,
      }),
    },
  });
  try {
    const url = "/api/v1/platform/provider-adapters/status";
    assert.equal((await app.inject({ url })).statusCode, 401);
    assert.equal(reads, 0);
    const good = await app.inject({
      url,
      headers: {
        cookie: "scoutops_session=fixture",
        "x-request-id": "fixture",
        "x-trace-id": "fixture",
      },
    });
    assert.equal(good.statusCode, 200);
    assert.match(good.headers["cache-control"], /no-store/);
    assert.equal(good.json().meta.monitor.status, "running");
    deny = true;
    assert.equal(
      (
        await app.inject({
          url,
          headers: {
            cookie: "scoutops_session=fixture",
            "x-request-id": "fixture",
            "x-trace-id": "fixture",
          },
        })
      ).statusCode,
      403,
    );
    assert.equal(reads, 1);
  } finally {
    await app.close();
  }
});

test("changed provider version cannot publish an old in-flight health result", async () => {
  let rollback = false;
  const calls = [];
  const c = {
    beginTransaction: async () => {},
    commit: () => assert.fail("stale commit"),
    rollback: async () => (rollback = true),
    release() {},
    async query(q) {
      calls.push(q);
      if (q.includes("provider_adapter_operations")) return [[]];
      if (q === "SELECT version FROM providers WHERE id=? FOR UPDATE") return [[{ version: 3 }]];
      assert.fail("no health writes after version drift");
    },
  };
  const repo = new MySqlProviderAdapterRepository({ getConnection: async () => c });
  await assert.rejects(
    repo.recordHealth({
      provider: { id, definitionVersion: 2 },
      signal: { status: "ready" },
      now: new Date(),
    }),
    (e) => e.code === "provider_health_definition_changed",
  );
  assert.equal(rollback, true);
  assert.equal(
    calls.some((q) => /INSERT|UPDATE provider_adapter_health/.test(q)),
    false,
  );
});

test("health deadline also aborts robots transport without leaving detached requests", async () => {
  const { assertPublicCollectionPolicy } =
    await import("../../packages/provider-sources/dist/index.js");
  let begin,
    aborted = false;
  const started = new Promise((r) => (begin = r)),
    c = new AbortController();
  const pending = assertPublicCollectionPolicy({
    providerTargetUrl: "https://www.npr.org/rss/fixture",
    timeoutMs: 1000,
    signal: c.signal,
    fetcher: async (url, init) => {
      assert.equal(String(url), "https://www.npr.org/robots.txt");
      begin();
      return new Promise((resolve, reject) =>
        init.signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new DOMException("cancelled", "AbortError"));
          },
          { once: true },
        ),
      );
    },
  });
  await started;
  c.abort();
  await assert.rejects(pending);
  assert.equal(aborted, true);
});
