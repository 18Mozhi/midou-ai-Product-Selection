import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import ts from "typescript";
import vm from "node:vm";
const file =
  process.env.SCOUTOPS_ADMIN_POSTAL_SOURCE ||
  "packages/playwright-crawler/src/amazon-administrator-session.ts";
const compiled = await build({
  stdin: {
    contents: await readFile(file, "utf8"),
    resolveDir: resolve("packages/playwright-crawler/src"),
    sourcefile: "amazon-administrator-session.ts",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  external: ["playwright"],
});
const { assertAmazonAdministratorDelivery } = await import(
  "data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64")
);
function fixture({
  alreadyReady = false,
  readback = true,
  signedOut = false,
  foreignModal = false,
  captchaAfterPost = false,
} = {}) {
  const cookies = ["at-main", "sess-at-main"].map((name) => ({
    name,
    value: "OWNED-SYNTHETIC-NOT-OUTPUT",
    domain: ".amazon.com",
    path: "/",
    secure: true,
  }));
  const original = JSON.stringify(cookies);
  const calls = [];
  let header = alreadyReady ? "Deliver to 10001" : "Deliver to 94404";
  let guardCalls = 0;
  const response = (url, body) => ({
    status: () => 200,
    url: () => url,
    text: async () => body,
    dispose: async () => {},
  });
  const page = {
    url: () => "https://www.amazon.com/s?k=owned",
    context: () => ({ cookies: async () => cookies }),
    getByRole: () => ({ isVisible: async () => signedOut }),
    locator: (selector) => {
      if (selector === "#nav-global-location-data-modal-action")
        return {
          count: async () => 1,
          getAttribute: async () =>
            JSON.stringify({
              url:
                (foreignModal ? "https://foreign.invalid" : "https://www.amazon.com") +
                "/gp/glow/get-address-selections.html?pageType=Search&storeContext=generic",
              ajaxHeaders: {
                "anti-csrftoken-a2z": "owned-issued-initial",
                Cookie: "NEVER-FORWARD",
              },
            }),
        };
      assert.equal(selector, "#glow-ingress-block");
      return {
        filter: ({ hasText }) => ({
          isVisible: async () => hasText.test(header),
          waitFor: async () => {
            calls.push({ action: "verify" });
            if (!hasText.test(header)) {
              const e = new Error("owned postal wait");
              e.name = "TimeoutError";
              throw e;
            }
          },
        }),
      };
    },
    request: {
      get: async (url, options) => {
        calls.push({ action: "GET", url, options });
        return response(url, 'CSRF_TOKEN: "owned-issued-final"');
      },
      post: async (url, options) => {
        calls.push({ action: "POST", url, options });
        return response(url, "{}");
      },
    },
  };
  const guard = async () => {
    guardCalls++;
    if (captchaAfterPost && calls.some((c) => c.action === "POST"))
      throw Object.assign(new Error("owned challenge"), { code: "blocked_captcha" });
  };
  const prepare = {
    timeoutMs: 1234,
    reportStep: () => {},
    reread: async () => {
      calls.push({ action: "reread", url: page.url() });
      if (readback) header = "Deliver to 10001";
    },
  };
  return {
    page,
    calls,
    guard,
    prepare,
    unchangedCookies: () => JSON.stringify(cookies) === original,
  };
}
async function observe() {
  const f = fixture();
  let error;
  try {
    await assertAmazonAdministratorDelivery(f.page, "10001", f.guard, f.prepare);
  } catch (e) {
    error = e;
  }
  return {
    scope: "synthetic_guarded_administrator_postal_preparation",
    status: error ? "blocked" : "passed",
    error_code: error?.code || (error?.name === "TimeoutError" ? "timeout" : null),
    region_posts: f.calls.filter((c) => c.action === "POST").length,
    original_url_rereads: f.calls.filter((c) => c.action === "reread").length,
    saved_cookie_unchanged: f.unchangedCookies(),
  };
}
if (process.argv.includes("--observe-postal-proof")) console.log(JSON.stringify(await observe()));
else {
  test("runtime defaults to approved10001 and preserves an explicit valid override", async () => {
    const { loadRuntimeConfig } = await import("../../packages/config/dist/index.js");
    assert.equal(
      loadRuntimeConfig({ NODE_ENV: "test" }).providerAdapters.amazonPublicDeliveryPostalCode,
      "10001",
    );
    assert.equal(
      loadRuntimeConfig({ NODE_ENV: "test", AMAZON_PUBLIC_DELIVERY_POSTAL_CODE: "94404" })
        .providerAdapters.amazonPublicDeliveryPostalCode,
      "94404",
    );
  });
  test("same bound Cookie prepares10001 then proves original page;old implementation times out", async () => {
    const o = await observe();
    assert.equal(o.status, "passed");
    assert.equal(o.region_posts, 1);
    assert.equal(o.original_url_rereads, 1);
    assert.equal(o.saved_cookie_unchanged, true);
  });
  test("already matching region performs no GET/POST or reread", async () => {
    const f = fixture({ alreadyReady: true });
    await assertAmazonAdministratorDelivery(f.page, "10001", f.guard, f.prepare);
    assert.deepEqual(
      f.calls.map((c) => c.action),
      ["verify"],
    );
  });
  test("HTTP200 without matching reread never proves readiness or marks Cookie expired", async () => {
    const f = fixture({ readback: false });
    await assert.rejects(
      assertAmazonAdministratorDelivery(f.page, "10001", f.guard, f.prepare),
      (e) => e.code === "amazon_delivery_postal_unverified" && e.retryable === false,
    );
  });
  test("logged-out Cookie cannot submit region change", async () => {
    const f = fixture({ signedOut: true });
    await assert.rejects(
      assertAmazonAdministratorDelivery(f.page, "10001", f.guard, f.prepare),
      /amazon_administrator_session_expired/,
    );
    assert.equal(f.calls.length, 0);
  });
  test("challenge after region response blocks reread and result consumption", async () => {
    const f = fixture({ captchaAfterPost: true });
    await assert.rejects(
      assertAmazonAdministratorDelivery(f.page, "10001", f.guard, f.prepare),
      (e) => e.code === "blocked_captcha",
    );
    assert.equal(f.calls.filter((c) => c.action === "reread").length, 0);
  });
  test("provider modal cannot redirect preparation to another host", async () => {
    const f = fixture({ foreignModal: true });
    await assert.rejects(
      assertAmazonAdministratorDelivery(f.page, "10001", f.guard, f.prepare),
      (e) => e.code === "permission_denied",
    );
    assert.equal(f.calls.filter((c) => c.action === "POST").length, 0);
  });
  test("only original LOCATION_INPUT contract and issued token are submitted", async () => {
    const f = fixture();
    await assertAmazonAdministratorDelivery(f.page, "10001", f.guard, f.prepare);
    const post = f.calls.find((c) => c.action === "POST");
    assert.deepEqual(post.options.data, {
      locationType: "LOCATION_INPUT",
      zipCode: "10001",
      deviceType: "web",
      pageType: "Search",
      storeContext: "generic",
      actionSource: "glow",
    });
    assert.equal(post.options.headers["anti-csrftoken-a2z"], "owned-issued-final");
    assert.equal(post.options.headers.Cookie, undefined);
    assert.equal(post.options.maxRedirects, 0);
    assert.equal(post.options.maxRetries, 0);
    assert.equal(post.options.timeout, 1234);
    assert.equal(f.unchangedCookies(), true);
  });
  test("source UI describes postal failure separately from Cookie expiry and network timeout", async () => {
    const source = await readFile("apps/web/src/components/CollectionSourceCenter.vue", "utf8");
    const script = source.split('<script setup lang="ts">')[1].split("</script>")[0];
    const ast = ts.createSourceFile(
      "source.ts",
      script,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const fn = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === "reason");
    assert.ok(fn);
    const js = ts.transpileModule(fn.getText(ast) + "\nglobalThis.observeReason=reason;", {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const c = vm.createContext({
      source1688OperatorAction: () => null,
      stale: () => false,
      clock: { value: Date.now() },
      Date,
    });
    vm.runInContext(js, c);
    const msg = c.observeReason({
      code: "amazon_product",
      runtime_circuit_state: "open",
      runtime_recovery_gate_met: false,
      last_checked_at: new Date().toISOString(),
      runtime_circuit_opened_at: "2026-01-01",
      last_error_code: "amazon_delivery_postal_unverified",
    });
    assert.match(msg, /收货地区/);
    assert.match(msg, /不是 Cookie 过期或网络超时/);
  });
}
