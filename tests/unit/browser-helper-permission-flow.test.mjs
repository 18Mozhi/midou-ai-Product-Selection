import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
const source = await readFile(
  process.env.SCOUTOPS_HELPER_WORKER_SOURCE ||
    "browser-helper/scoutops-browser-helper/service-worker.js",
  "utf8",
);
const bridgeSource = await readFile(
  "browser-helper/scoutops-browser-helper/content-bridge.js",
  "utf8",
);
const popupUrl = "chrome-extension://owned-helper/permissions.html";
function fixture() {
  let message,
    allowed = false,
    tabUrl = "https://midouai.medouai.com/platform-admin/credentials";
  const calls = [];
  const chrome = {
    action: { onClicked: { addListener() {} } },
    runtime: {
      id: "owned-helper",
      getURL: (path) => "chrome-extension://owned-helper/" + path,
      onMessage: { addListener: (fn) => (message = fn) },
    },
    tabs: { get: async (id) => ({ id, url: tabUrl }) },
    permissions: {
      contains: async (input) => {
        calls.push(["contains", input]);
        return allowed;
      },
      request: async (input) => {
        calls.push(["request", input]);
        allowed = true;
        return true;
      },
    },
    cookies: {
      getAll: async (input) => {
        calls.push(["read", input]);
        return [
          {
            name: "owned",
            value: "synthetic-only",
            domain: ".amazon.com",
            path: "/",
          },
        ];
      },
    },
  };
  const reset = () => vm.runInNewContext(source, { chrome, URL, Promise, Set, Map });
  reset();
  const dispatch = (request, sender) =>
    new Promise((resolve) => {
      let replied = false;
      const keepAlive = message(request, sender, (value) => {
        replied = true;
        resolve(value);
      });
      if (keepAlive !== true && !replied)
        resolve({ ok: false, error: "browser_action_unsupported" });
    });
  return {
    calls,
    reset,
    setTabUrl: (value) => (tabUrl = value),
    grant: (origins) => chrome.permissions.request({ origins }),
    send: (action, payload = {}, url = tabUrl) =>
      dispatch(
        { type: "SCOUTOPS_BROWSER_BRIDGE_REQUEST", action, payload },
        { url, tab: { id: 7 } },
      ),
    plan: (origin, sender = { id: "owned-helper", url: popupUrl }) =>
      dispatch(
        {
          type: "SCOUTOPS_COOKIE_PERMISSION_PLAN",
          payload: { tab_id: 7, target_origin: origin },
        },
        sender,
      ),
  };
}
test("helper readiness never requests permission or reads cookies", async () => {
  const f = fixture(),
    r = await f.send("bridge.ping");
  assert.equal(r.ok, true);
  assert.equal(r.data.cookie_permission_flow, "extension_popup");
  assert.equal(r.data.version, "1.0.6");
  assert.deepEqual(f.calls, []);
});
test("worker restart cannot lose a popup permission plan; reading remains a separate manual action", async () => {
  const f = fixture(),
    payload = { target_url: "https://www.amazon.com/s?k=owned" };
  assert.equal((await f.send("cookies.read", payload)).error, "browser_cookie_permission_required");
  f.reset();
  const plan = await f.plan("https://www.amazon.com");
  assert.equal(plan.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(plan.data.origins)), [
    "https://www.amazon.com/*",
    "https://amazon.com/*",
  ]);
  assert.equal(
    f.calls.some(([name]) => ["request", "read"].includes(name)),
    false,
  );
  await f.grant(plan.data.origins);
  assert.equal(
    f.calls.some(([name]) => name === "read"),
    false,
  );
  assert.equal((await f.send("cookies.read", payload)).data.cookies.length, 1);
  assert.equal(f.calls.filter(([name]) => name === "read").length, 1);
});
test("only the own popup and a currently trusted tab can obtain scoped permission metadata", async () => {
  const f = fixture();
  assert.equal(
    (await f.plan("https://www.amazon.com", { id: "other", url: popupUrl })).error,
    "browser_bridge_origin_forbidden",
  );
  assert.equal(
    (
      await f.plan("https://www.amazon.com", {
        id: "owned-helper",
        url: "https://midouai.medouai.com",
      })
    ).error,
    "browser_bridge_origin_forbidden",
  );
  f.setTabUrl("https://untrusted.example/");
  assert.equal((await f.plan("https://www.amazon.com")).error, "browser_bridge_origin_forbidden");
  f.setTabUrl("https://midouai.medouai.com");
  assert.equal((await f.plan("http://www.amazon.com")).error, "browser_target_invalid");
  assert.equal((await f.plan("https://www.amazon.com/path")).error, "browser_target_invalid");
  assert.deepEqual(f.calls, []);
});
test("1688 retains only its original parent-domain permission and untrusted bridge pages remain denied", async () => {
  const f = fixture();
  const plan = await f.plan("https://s.1688.com");
  assert.deepEqual(JSON.parse(JSON.stringify(plan.data.origins)), [
    "https://s.1688.com/*",
    "https://*.1688.com/*",
  ]);
  assert.equal(
    (await f.send("bridge.ping", {}, "https://untrusted.example/")).error,
    "browser_bridge_origin_forbidden",
  );
  assert.equal(
    (await f.send("cookies.read", { target_url: "http://www.amazon.com" })).error,
    "browser_target_invalid",
  );
  assert.deepEqual(f.calls, []);
});
function bridge() {
  let pageHandler,
    popupHandler,
    time = 0,
    marker = true,
    response = { ok: false, error: "browser_cookie_permission_required" };
  const posted = [];
  const window = {
    addEventListener: (name, fn) => (pageHandler = fn),
    postMessage: (value) => posted.push(value),
  };
  const chrome = {
    runtime: {
      id: "owned-helper",
      getURL: (path) => "chrome-extension://owned-helper/" + path,
      sendMessage: async () => response,
      onMessage: { addListener: (fn) => (popupHandler = fn) },
    },
  };
  vm.runInNewContext(bridgeSource, {
    window,
    chrome,
    location: { origin: "https://midouai.medouai.com" },
    document: {
      querySelector: (selector) => (selector.includes("scoutops-browser-bridge") ? marker : null),
    },
    URL,
    Date: { now: () => time },
  });
  return {
    posted,
    setResponse: (r) => (response = r),
    expire: () => (time = 300001),
    setMarker: (v) => (marker = v),
    read: (url) =>
      pageHandler({
        source: window,
        origin: "https://midouai.medouai.com",
        data: {
          type: "SCOUTOPS_BROWSER_BRIDGE_REQUEST",
          action: "cookies.read",
          request_id: "owned-request",
          payload: { target_url: url },
        },
      }),
    intent: (sender = { id: "owned-helper", url: popupUrl }) =>
      new Promise((resolve) =>
        popupHandler({ type: "SCOUTOPS_COOKIE_PERMISSION_INTENT" }, sender, resolve),
      ),
  };
}
test("document-local pending intent stores only the origin, expires, and is never returned to a page", async () => {
  const f = bridge();
  await f.read("https://www.amazon.com/item?not-a-cookie=synthetic");
  assert.deepEqual(JSON.parse(JSON.stringify(await f.intent())), {
    ok: true,
    target_origin: "https://www.amazon.com",
  });
  assert.equal(
    (await f.intent({ id: "owned-helper", url: "https://midouai.medouai.com" })).error,
    "browser_bridge_origin_forbidden",
  );
  f.expire();
  assert.equal((await f.intent()).error, "browser_cookie_intent_missing");
  await f.read("http://www.amazon.com");
  assert.equal((await f.intent()).error, "browser_cookie_intent_missing");
});
test("invalidated or absent runtime response reports reload instead of leaving page waiting", async () => {
  const f = bridge();
  f.setResponse(undefined);
  await f.read("https://www.amazon.com");
  assert.equal(f.posted.at(-1).error, "browser_helper_reload_required");
  f.setMarker(false);
  assert.equal((await f.intent()).error, "browser_bridge_origin_forbidden");
});
