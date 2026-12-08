import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
const source = await readFile(
  process.env.SCOUTOPS_OWNED_BRIDGE_SOURCE ||
    "browser-helper/scoutops-browser-helper/content-bridge.js",
  "utf8",
);
function observe() {
  let listener,
    marked = true,
    contextPresent = true,
    current = "https://www.amazon.com/item?not-secret=fixture",
    open = true;
  const chrome = {
    runtime: {
      id: "owned-helper",
      getURL: (p) => "chrome-extension://owned-helper/" + p,
      onMessage: {
        addListener: (f) => {
          listener = f;
        },
      },
      sendMessage: () => {
        throw Error("No runtime request or Cookie read expected");
      },
    },
  };
  const form = {
    getAttribute: (name) => (name === "data-scoutops-cookie-target" ? current : null),
  };
  const document = {
    querySelector: (selector) =>
      selector.includes("scoutops-browser-bridge")
        ? marked
          ? {}
          : null
        : selector.includes("data-scoutops-cookie-context")
          ? contextPresent
            ? {}
            : null
          : selector.includes("data-scoutops-cookie-target") && open
            ? form
            : null,
  };
  vm.runInNewContext(source, {
    chrome,
    document,
    window: { addEventListener() {} },
    location: { origin: "https://midouai.medouai.com" },
    URL,
    Date,
  });
  const intent = (
    sender = { id: "owned-helper", url: chrome.runtime.getURL("permissions.html") },
  ) => {
    let result;
    listener({ type: "SCOUTOPS_COOKIE_PERMISSION_INTENT" }, sender, (v) => {
      result = v;
    });
    return JSON.parse(JSON.stringify(result));
  };
  return {
    intent,
    unmark: () => {
      marked = false;
    },
    navigate: () => {
      contextPresent = false;
      open = false;
    },
    close: () => {
      open = false;
    },
    select: (url) => {
      current = url;
    },
  };
}
const f = observe();
if (process.argv.includes("--observe-live-context")) {
  process.stdout.write(
    JSON.stringify({
      scope: "local_live_form_metadata",
      response: f.intent(),
      cookie_reads: 0,
      permission_requests: 0,
    }) + "\n",
  );
} else {
  test("popup receives the current live selection before any Cookie read and after reload", () => {
    assert.deepEqual(f.intent(), { ok: true, target_origin: "https://www.amazon.com" });
    f.select("https://s.1688.com/search?fixture=1");
    assert.deepEqual(f.intent(), { ok: true, target_origin: "https://s.1688.com" });
    f.select("http://not-permitted.test");
    assert.equal(f.intent().error, "browser_cookie_intent_missing");
    f.select(null);
    assert.equal(f.intent().error, "browser_cookie_intent_missing");
    f.close();
    assert.equal(f.intent().error, "browser_cookie_intent_missing");
    const fresh = observe();
    assert.deepEqual(fresh.intent(), { ok: true, target_origin: "https://www.amazon.com" });
    assert.equal(
      fresh.intent({ id: "other-helper", url: "chrome-extension://other/permissions.html" }).error,
      "browser_bridge_origin_forbidden",
    );
    fresh.navigate();
    assert.equal(fresh.intent().error, "browser_cookie_intent_missing");
    fresh.unmark();
    assert.equal(fresh.intent().error, "browser_bridge_origin_forbidden");
  });
}
