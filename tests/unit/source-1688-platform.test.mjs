import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import {
  Source1688Operator,
  valid1688Events,
  withSource1688Lock,
} from "../../apps/api/dist/source-1688-operator.js";
import { registerSource1688Routes } from "../../apps/api/dist/source-1688-routes.js";
import {
  aid,
  actor,
  cookie,
  answer,
  bundle,
  fixture,
  privateFiles,
} from "../helpers/source-1688-fixture.mjs";
test("safe metadata and exact-node cookie write have two audits and no secret echoes or local secret persistence", async () => {
  const f = await fixture();
  try {
    const meta = await f.service.accounts(221);
    assert.equal(JSON.stringify(meta).includes(cookie), false);
    const r = await f.service.cookies(actor, "cookie-key", {
      account_id: aid,
      node_ids: [221, 222],
      cookie_bundle: bundle,
    });
    assert.equal(r.status, "confirmed");
    assert.equal(r.audit_pending, false);
    assert.equal(r.nodes.length, 2);
    assert.equal(f.audits.length, 2);
    assert.equal(JSON.stringify(f.audits).includes(cookie), false);
    assert.equal((await privateFiles(f.root)).includes(cookie), false);
    assert.equal(JSON.stringify(r).includes(cookie), false);
    assert.equal(f.calls.filter((c) => c.method === "PUT").length, 2);
    assert.equal((await f.service.lookup(actor, "cookie-key")).operation_id, r.operation_id);
    await f.service.cookies(actor, "cookie-key", {
      account_id: aid,
      node_ids: [221, 222],
      cookie_bundle: bundle,
    });
    assert.equal(f.calls.filter((c) => c.method === "PUT").length, 2);
    await assert.rejects(
      f.service.cookies(actor, "cookie-key", {
        account_id: aid,
        node_ids: [221],
        cookie_bundle: bundle,
      }),
      (e) => e.code === "source1688_idempotency_conflict",
    );
    const restarted = new Source1688Operator(f.options);
    assert.equal((await restarted.lookup(actor, "cookie-key")).status, "confirmed");
  } finally {
    await f.close();
  }
});
test("partial writes stay unconfirmed and same-key retry cannot repeat any node mutation", async () => {
  const f = await fixture({ failNode: 222 });
  try {
    const b = { account_id: aid, node_ids: [221, 222, 223], cookie_bundle: bundle },
      r = await f.service.cookies(actor, "partial", b);
    assert.equal(r.status, "not_confirmed");
    assert.deepEqual(
      r.nodes.map((n) => n.status),
      ["confirmed", "unknown", "confirmed"],
    );
    const writes = f.calls.filter((c) => c.method === "PUT").length;
    await f.service.cookies(actor, "partial", b);
    assert.equal(f.calls.filter((c) => c.method === "PUT").length, writes);
    assert.equal(JSON.stringify(r).includes(cookie), false);
  } finally {
    await f.close();
  }
});
test("all-node preflight rejects another/missing account before any cookie write", async () => {
  const f = await fixture({ missingNode: 224 });
  try {
    const r = await f.service.cookies(actor, "wrong-owner", {
      account_id: aid,
      node_ids: [221, 222, 223, 224, 225, 226],
      cookie_bundle: bundle,
    });
    assert.equal(r.status, "rejected");
    assert.equal(r.error_code, "source1688_account_unavailable");
    assert.equal(
      f.calls.some((c) => c.method === "PUT"),
      false,
    );
  } finally {
    await f.close();
  }
});
test("foreign Cookie domains and arbitrary node IDs fail before network and audit", async () => {
  const f = await fixture();
  try {
    for (const b of [
      { account_id: aid, node_ids: [227], cookie_bundle: bundle },
      {
        account_id: aid,
        node_ids: [221],
        cookie_bundle: JSON.stringify([
          { domain: ".evil1688.com", path: "/", name: "x", value: cookie },
        ]),
      },
    ])
      await assert.rejects(f.service.cookies(actor, "invalid", b));
    assert.equal(f.calls.length, 0);
    assert.equal(f.audits.length, 0);
  } finally {
    await f.close();
  }
});
test("audit outage prevents writes; completion audit can be reconciled without any remote mutation", async () => {
  const f = await fixture({ auditFail: true });
  try {
    const b = { account_id: aid, node_ids: [221], cookie_bundle: bundle };
    assert.equal((await f.service.cookies(actor, "audit-before", b)).status, "rejected");
    assert.equal(f.calls.length, 0);
    f.auditFailure(false);
    f.completionFailure(true);
    const r = await f.service.cookies(actor, "audit-after", b);
    assert.equal(r.audit_pending, true);
    const writes = f.calls.filter((c) => c.method === "PUT").length;
    f.completionFailure(false);
    assert.equal((await f.service.finalize(actor, r.operation_id)).audit_pending, false);
    assert.equal(f.calls.filter((c) => c.method === "PUT").length, writes);
    assert.equal((await privateFiles(f.root)).includes(cookie), false);
  } finally {
    await f.close();
  }
});
test("manual start is exact221, session-bound; only human events are forwarded and never persisted in audit", async () => {
  const f = await fixture();
  try {
    const r = await f.service.start(actor, "start", aid);
    assert.equal(r.status, "confirmed");
    const view = await f.service.verification(actor, r.claim_id);
    assert.equal(view.owned, true);
    assert.ok(view.image.startsWith("data:image/jpeg"));
    assert.equal(JSON.stringify(view).includes(cookie), false);
    const count = f.calls.length;
    for (const a of [
      { ...actor, actorId: "another" },
      { ...actor, sessionHash: "another-session" },
    ])
      await assert.rejects(f.service.verification(a, r.claim_id), (e) => e.statusCode === 403);
    assert.equal(f.calls.length, count);
    const events = [
      { type: "down", x: 10, y: 20 },
      { type: "move", x: 200, y: 20, delay: 80 },
      { type: "up", x: 200, y: 20 },
      { type: "text", text: answer },
      { type: "key", key: "Enter" },
    ];
    const sent = await f.service.command(actor, "human", r.claim_id, events);
    assert.equal(sent.status, "confirmed");
    assert.deepEqual(f.calls.find((c) => c.path.endsWith("/actions")).body.events, events);
    assert.equal((await privateFiles(f.root)).includes(answer), false);
    assert.equal(JSON.stringify(f.audits).includes(answer), false);
    await f.service.command(actor, "human", r.claim_id, events);
    assert.equal(f.calls.filter((c) => c.path.endsWith("/actions")).length, 1);
    assert.equal(
      (await f.service.command(actor, "cancel", r.claim_id, null, true)).status,
      "confirmed",
    );
    assert.equal(
      (await f.service.command(actor, "cancel", r.claim_id, null, true)).status,
      "confirmed",
    );
    assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
  } finally {
    await f.close();
  }
});
test("external busy sessions are not stolen, Cookie import does not interrupt them, and changed/expired claims fail closed", async () => {
  const f = await fixture();
  try {
    f.setState({ state: "verification_required", account_id: aid, session_id: "c".repeat(32) });
    assert.equal((await f.service.start(actor, "external", aid)).status, "rejected");
    assert.equal(
      f.calls.some((c) => c.method === "POST"),
      false,
    );
    assert.equal(
      (
        await f.service.cookies(actor, "busy-cookie", {
          account_id: aid,
          node_ids: [221],
          cookie_bundle: bundle,
        })
      ).status,
      "rejected",
    );
    assert.equal(
      f.calls.some((c) => c.method === "PUT"),
      false,
    );
    assert.equal((await f.service.verification(actor)).image, null);
    f.setState({ state: "idle" });
    const r = await f.service.start(actor, "own-new", aid);
    f.setState({ session_id: "c".repeat(32) });
    await assert.rejects(f.service.verification(actor, r.claim_id), (e) => e.statusCode === 410);
    f.advance(600001);
    await assert.rejects(f.service.verification(actor, r.claim_id), (e) => e.statusCode === 410);
  } finally {
    await f.close();
  }
});
test("event validator keeps exact keys, viewport, type/length/delay limits; no selector/script/URL channel", () => {
  for (const x of [
    [],
    [{ type: "eval", script: "x" }],
    [{ type: "move", x: NaN, y: 2 }],
    [{ type: "move", x: 1100, y: 2 }],
    [{ type: "key", key: "Control+L" }],
    [{ type: "text", text: "x", url: "http://foreign" }],
    [{ type: "text", text: "x", delay: 101 }],
    Array.from({ length: 161 }, () => ({ type: "key", key: "Enter" })),
  ])
    assert.equal(valid1688Events(x), false);
  assert.equal(
    valid1688Events([
      { type: "move", x: 0, y: 0 },
      { type: "text", text: "x" },
    ]),
    true,
  );
});
test("HTTP routes enforce root role, origin, idempotency, rehearsal and strict body before a node call", async () => {
  const f = await fixture();
  const app = Fastify();
  let deny = false;
  app.setErrorHandler((e, r, p) => p.code(e.statusCode || 500).send({ error: { code: e.code } }));
  registerSource1688Routes(app, {
    service: f.service,
    auth: {
      authenticate: async () => ({ user: { id: actor.actorId }, session: { id: "session" } }),
    },
    authorization: {
      authorize: async (c) => {
        assert.equal(c.capability, "platform:superadmin");
        if (deny) {
          const e = Error("forbidden");
          e.statusCode = 403;
          throw e;
        }
      },
    },
    secureCookie: false,
    webOrigin: "http://local",
    accountReadRehearsal: false,
  });
  const headers = {
      cookie: "scoutops_session=fixture",
      "x-request-id": "r",
      "x-trace-id": "t",
      origin: "http://local",
      "idempotency-key": "key",
    },
    url = "/api/v1/platform/source-1688";
  try {
    assert.equal((await app.inject({ url: url + "/nodes/221/accounts" })).statusCode, 401);
    deny = true;
    assert.equal((await app.inject({ url: url + "/nodes/221/accounts", headers })).statusCode, 403);
    deny = false;
    assert.equal(
      (await app.inject({ url: url + "/nodes/evil/accounts", headers })).statusCode,
      400,
    );
    for (const [h, b] of [
      [{ ...headers, origin: "http://foreign" }, { account_id: aid }],
      [{ ...headers, "idempotency-key": undefined }, { account_id: aid }],
      [headers, { account_id: aid, url: "http://foreign" }],
    ])
      assert.ok(
        (
          await app.inject({
            url: url + "/verification",
            method: "POST",
            headers: Object.fromEntries(Object.entries(h).filter(([, v]) => v !== undefined)),
            payload: b,
          })
        ).statusCode >= 400,
      );
    assert.equal(f.calls.length, 0);
    assert.equal((await app.inject({ url: url + "/nodes/221/accounts", headers })).statusCode, 200);
  } finally {
    await app.close();
    await f.close();
  }
});

test("operation lock never returns an uncertain session to pool and never starts a busy operation", async () => {
  for (const mode of ["owned", "busy", "uncertain", "release_failed"]) {
    let ran = 0,
      released = 0,
      destroyed = 0;
    const pool = {
      getConnection: async () => ({
        release() {
          released++;
        },
        destroy() {
          destroyed++;
        },
        query: async (q) => {
          const sql = typeof q === "string" ? q : q.sql;
          if (sql.includes("GET_LOCK")) {
            if (mode === "uncertain") throw Error("transport_interrupted");
            return [[{ acquired: mode === "busy" ? 0 : 1 }]];
          }
          return [[{ released: mode === "release_failed" ? 0 : 1 }]];
        },
      }),
    };
    if (["busy", "uncertain"].includes(mode))
      await assert.rejects(withSource1688Lock(pool, async () => ran++));
    else await withSource1688Lock(pool, async () => ran++);
    assert.equal(ran, ["owned", "release_failed"].includes(mode) ? 1 : 0);
    assert.equal(destroyed, ["uncertain", "release_failed"].includes(mode) ? 1 : 0);
    assert.equal(released, ["owned", "busy"].includes(mode) ? 1 : 0);
  }
});
test("invalid frames are never relayed as images and rehearsal writes never reach a node", async () => {
  const f = await fixture();
  const app = Fastify();
  app.setErrorHandler((e, r, p) => p.code(e.statusCode || 500).send({ code: e.code }));
  try {
    const opened = await f.service.start(actor, "image-check", aid);
    f.setState({ image: "data:image/svg+xml;base64,PHNjcmlwdD4=" });
    await assert.rejects(
      f.service.verification(actor, opened.claim_id),
      (e) => e.code === "source1688_frame_invalid",
    );
    const before = f.calls.length;
    registerSource1688Routes(app, {
      service: f.service,
      secureCookie: false,
      webOrigin: "http://local",
      accountReadRehearsal: true,
      auth: {
        authenticate: async () => ({ user: { id: actor.actorId }, session: { id: "fixture" } }),
      },
      authorization: { authorize: async () => {} },
    });
    const r = await app.inject({
      url: "/api/v1/platform/source-1688/verification",
      method: "POST",
      headers: {
        cookie: "scoutops_session=fixture",
        origin: "http://local",
        "idempotency-key": "key",
      },
      payload: { account_id: aid },
    });
    assert.equal(r.statusCode, 403);
    assert.equal(f.calls.length, before);
  } finally {
    await app.close();
    await f.close();
  }
});

test("terminal original sessions hide stale frames and refuse new input or cancellation", async () => {
  for (const state of ["idle", "success", "failed", "cancelled", "expired"]) {
    const f = await fixture();
    try {
      const opened = await f.service.start(actor, "terminal-start", aid);
      f.setState({ state });
      const v = await f.service.verification(actor, opened.claim_id);
      assert.equal(v.image, null);
      const before = f.calls.filter((c) => c.method !== "GET").length;
      for (const cancel of [false, true]) {
        const r = await f.service.command(
          actor,
          "terminal-" + cancel,
          opened.claim_id,
          [{ type: "key", key: "Enter" }],
          cancel,
        );
        assert.equal(r.status, "rejected");
        assert.equal(r.error_code, "source1688_claim_expired");
      }
      assert.equal(f.calls.filter((c) => c.method !== "GET").length, before);
    } finally {
      await f.close();
    }
  }
});
