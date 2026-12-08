import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
const source = await readFile(
  process.env.SCOUTOPS_OWNED_POPUP_SOURCE ||
    "browser-helper/scoutops-browser-helper/permissions.js",
  "utf8",
);
async function observe() {
  const elements = new Map();
  const element = () => ({
    textContent: "",
    disabled: false,
    hidden: true,
    value: "",
    children: [],
    addEventListener() {},
    replaceChildren(...children) {
      this.children = children;
    },
    append(...children) {
      this.children.push(...children);
    },
  });
  const calls = { queries: [], intentTabs: [], permissions: 0, cookieReads: 0 };
  const document = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    createElement: element,
  };
  const chrome = {
    tabs: {
      query: async (q) => {
        calls.queries.push(q);
        return q.active
          ? [{ id: 9, url: "https://www.amazon.com" }]
          : [
              { id: 7, url: "https://midouai.medouai.com/platform-admin/credentials" },
              { id: 88, url: "https://untrusted.test/" },
              { id: 89, url: "http://localhost:3000/" },
              { id: 90, url: "https://midouai.medouai.com.untrusted.test/" },
            ];
      },
      sendMessage: async (id) => {
        calls.intentTabs.push(id);
        return { ok: true, target_origin: "https://www.amazon.com" };
      },
    },
    runtime: {
      sendMessage: async () => ({
        ok: true,
        data: { origin: "https://www.amazon.com", origins: ["https://www.amazon.com/*"] },
      }),
    },
    permissions: {
      contains: async () => false,
      request: () => {
        calls.permissions++;
        throw Error("No automatic grant allowed");
      },
    },
    cookies: {
      getAll: () => {
        calls.cookieReads++;
        throw Error("No Cookie read allowed");
      },
    },
  };
  vm.runInNewContext(
    source.replace(/loadIntent\(\);\s*$/, "globalThis.__popupReady = loadIntent();"),
    vm.createContext({ document, chrome, URL, Promise, Set, Map, Array, Error }),
  );
  // All fixture async operations settle without timers.
  for (let i = 0; i < 30; i++) await Promise.resolve();
  return {
    source: document.getElementById("source").textContent,
    grantEnabled: !document.getElementById("grant").disabled,
    calls,
  };
}
if (process.argv.includes("--observe-tab-selection")) {
  const o = await observe();
  process.stdout.write(
    JSON.stringify({
      scope: "local_popup_tab_metadata",
      source: o.source,
      grantEnabled: o.grantEnabled,
      cookieReads: o.calls.cookieReads,
      permissionRequests: o.calls.permissions,
    }) + "\n",
  );
} else {
  test("an unrelated foreground tab cannot hide the only trusted pending platform context", async () => {
    const o = await observe();
    assert.equal(o.source, "https://www.amazon.com");
    assert.equal(o.grantEnabled, true);
    assert.equal(o.calls.permissions, 0);
    assert.equal(o.calls.cookieReads, 0);
    assert.ok(o.calls.intentTabs.length > 0);
    assert.ok(o.calls.intentTabs.every((id) => id === 7));
    assert.ok(
      o.calls.queries.some(
        (q) =>
          Array.isArray(q.url) &&
          q.url.every(
            (p) =>
              p.startsWith("https://midouai.medouai.com/") ||
              p.startsWith("http://127.0.0.1/") ||
              p.startsWith("http://localhost/"),
          ),
      ),
    );
  });
}
