import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Source1688Operator } from "../../apps/api/dist/source-1688-operator.js";
export const aid = "a".repeat(64),
  actor = {
    actorId: "00000000-0000-4000-8000-000000000001",
    sessionHash: "session-one",
    requestId: "fixture",
    traceId: "fixture",
  },
  cookie = "synthetic-cookie-value-not-real",
  answer = "synthetic-human-text",
  bundle = JSON.stringify([
    { domain: ".1688.com", path: "/", name: "fixture_cookie", value: cookie },
  ]);
export async function fixture({
  failNode,
  missingNode,
  auditFail = false,
  completionFail = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "scoutops-1688-operator-"));
  assert.equal(resolve(root, ".."), resolve(tmpdir()));
  const calls = [],
    audits = [];
  let state = { success: true, state: "idle", width: 1100, height: 760 },
    clock = Date.now(),
    failAudit = auditFail,
    failCompletion = completionFail,
    frameImage =
      "data:image/jpeg;base64," + Buffer.from([255, 216, 255, 224, 255, 217]).toString("base64");
  const options = {
    root,
    token: "synthetic-lan-token",
    secret: "synthetic-stable-operation-secret",
    exclusive: async (f) => f(),
    audit: async (e) => {
      assert.ok(e.occurred_at instanceof Date);
      if (failAudit || (failCompletion && e.action.endsWith(".completed")))
        throw Error("owned_audit_failure");
      audits.push(e);
    },
    fetcher: async (url, init = {}) => {
      const u = new URL(url);
      assert.match(u.hostname, /^192\.168\.1\.22[1-6]$/);
      assert.equal(u.port, "8880");
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer synthetic-lan-token");
      const node = Number(u.hostname.split(".").at(-1)),
        method = init.method || "GET",
        body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ node, method, path: u.pathname, body });
      let data;
      if (u.pathname === "/admin/alibaba1688-accounts") {
        assert.equal(method, "GET");
        data = {
          success: true,
          profiles:
            node === missingNode
              ? []
              : [
                  {
                    account_id: aid,
                    username_masked: "u***r",
                    enabled: true,
                    configured: true,
                    active: true,
                    cookie_status: "synced",
                    last_refresh_status: "success",
                    password: cookie,
                    raw_cookie: cookie,
                  },
                ],
        };
      } else if (u.pathname === "/admin/alibaba1688-session") {
        assert.equal(method, "PUT");
        if (node === failNode) throw Error("upstream " + cookie);
        assert.equal(body.session.account_id, aid);
        assert.equal(body.session.cookies[0].value, cookie);
        data = { success: true, message: cookie };
      } else if (u.pathname === "/admin/alibaba1688-login/session") {
        assert.equal(node, 221);
        if (method === "POST") {
          assert.deepEqual(body, { account_id: aid, manual: true });
          state = {
            ...state,
            state: "verification_required",
            account_id: aid,
            session_id: "b".repeat(32),
            image: frameImage,
          };
        } else if (method === "DELETE") {
          assert.equal(body.account_id, aid);
          assert.equal(body.session_id, "b".repeat(32));
          state = { ...state, state: "cancelled" };
          return new Response(JSON.stringify({ success: true }));
        }
        data = { ...state, unsafe_cookie: cookie, message: cookie };
      } else if (u.pathname === "/admin/alibaba1688-login/actions") {
        assert.equal(method, "POST");
        assert.equal(body.account_id, aid);
        assert.equal(body.session_id, "b".repeat(32));
        data = { success: true, echo: answer };
      } else assert.fail("unapproved endpoint:" + u.pathname);
      return new Response(JSON.stringify(data), {
        headers: { "content-type": "application/json" },
      });
    },
  };
  const service = new Source1688Operator(options, () => clock);
  return {
    root,
    calls,
    audits,
    service,
    options,
    setState: (s) => (state = { ...state, ...s }),
    setFrame: (value) => (frameImage = value),
    advance: (n) => (clock += n),
    auditFailure: (v) => (failAudit = v),
    completionFailure: (v) => (failCompletion = v),
    close: async () => {
      assert.equal(resolve(root, ".."), resolve(tmpdir()));
      await rm(root, { recursive: true, force: true });
      console.log("temporary_root_deleted=" + root);
    },
  };
}
export async function privateFiles(root) {
  let text = "";
  for (const name of await readdir(root, { withFileTypes: true })) {
    const p = join(root, name.name);
    text += name.isDirectory() ? await privateFiles(p) : await readFile(p, "utf8");
  }
  return text;
}
