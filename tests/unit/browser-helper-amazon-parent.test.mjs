import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
const source = await readFile(
  process.env.SCOUTOPS_OWNED_PARENT_WORKER_SOURCE ||
    "browser-helper/scoutops-browser-helper/service-worker.js",
  "utf8",
);
function fixture() {
  let listener,
    empty = false;
  const allowed = new Set(["https://www.amazon.com/*"]),
    calls = { read: 0, request: 0 };
  const chrome = {
    runtime: {
      id: "own",
      getURL: (p) => "chrome-extension://own/" + p,
      onMessage: {
        addListener: (f) => {
          listener = f;
        },
      },
    },
    tabs: {
      get: async (id) => ({ id, url: "https://midouai.medouai.com/platform-admin/credentials" }),
    },
    permissions: {
      contains: async ({ origins }) => origins.every((o) => allowed.has(o)),
      request: () => {
        calls.request++;
        throw Error("worker must never request authorization");
      },
    },
    cookies: {
      getAll: async () => {
        calls.read++;
        return empty
          ? []
          : [
              {
                name: "synthetic",
                value: "SYNTHETIC-NOT-USER-DATA",
                domain: ".amazon.com",
                path: "/",
                secure: true,
                httpOnly: true,
              },
            ];
      },
    },
  };
  vm.runInNewContext(source, { chrome, URL, Set, Map, Promise });
  const send = (req, sender) =>
    new Promise((resolve) => {
      listener(req, sender, resolve);
    });
  return {
    calls,
    grantParent: () => allowed.add("https://amazon.com/*"),
    setEmpty: () => {
      empty = true;
    },
    plan: (origin) =>
      send(
        { type: "SCOUTOPS_COOKIE_PERMISSION_PLAN", payload: { tab_id: 7, target_origin: origin } },
        { id: "own", url: chrome.runtime.getURL("permissions.html") },
      ),
    read: () =>
      send(
        {
          type: "SCOUTOPS_BROWSER_BRIDGE_REQUEST",
          action: "cookies.read",
          payload: { target_url: "https://www.amazon.com/s?k=fixture" },
        },
        { url: "https://midouai.medouai.com/platform-admin/credentials", tab: { id: 7 } },
      ),
  };
}
if (process.argv.includes("--observe-amazon-parent")) {
  const f = fixture(),
    r = await f.plan("https://www.amazon.com");
  console.log(
    JSON.stringify({
      scope: "local_exact_amazon_permission_plan",
      origins: r.data.origins,
      cookieReads: f.calls.read,
      permissionRequests: f.calls.request,
    }),
  );
} else {
  test("Amazon requests only www and explicit authorized HTTPS parent;missing parent fails before Cookie read", async () => {
    const f = fixture(),
      r = await f.plan("https://www.amazon.com");
    assert.deepEqual(JSON.parse(JSON.stringify(r.data.origins)), [
      "https://www.amazon.com/*",
      "https://amazon.com/*",
    ]);
    assert.equal((await f.read()).error, "browser_cookie_permission_required");
    assert.equal(f.calls.read, 0);
    assert.equal(f.calls.request, 0);
    f.grantParent();
    assert.equal((await f.read()).data.cookies.length, 1);
    assert.equal(f.calls.read, 1);
    assert.equal(f.calls.request, 0);
    f.setEmpty();
    assert.equal((await f.read()).error, "browser_cookie_empty");
  });
  test("approved parent host never becomes a wildcard,HTTP host or other Amazon-country entitlement", async () => {
    for (const origin of [
      "https://www.amazon.co.uk",
      "https://www.amazon.com.cn",
      "https://www.amazon.com.evil.test",
    ]) {
      const r = await fixture().plan(origin);
      assert.deepEqual(JSON.parse(JSON.stringify(r.data.origins)), [origin + "/*"]);
    }
    assert.equal((await fixture().plan("http://www.amazon.com")).error, "browser_target_invalid");
    assert.deepEqual(
      JSON.parse(JSON.stringify((await fixture().plan("https://s.1688.com")).data.origins)),
      ["https://s.1688.com/*", "https://*.1688.com/*"],
    );
  });
}
