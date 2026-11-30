import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createServer } from "node:http";
import { build } from "esbuild";
import { parse, compileScript } from "@vue/compiler-sfc";
import { chromium } from "playwright";

test("real user directory defaults to human active users, preserves history and exact system lookup", async () => {
  const make = (id, email, status) => ({
    id,
    email,
    status,
    version: 1,
    platform_roles: [],
    organization_count: 0,
    active_session_count: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  });
  const users = [
    make("owner", "owner@example.test", "active"),
    make("old", "old@example.test", "disabled"),
    make("pending", "pending@example.test", "pending_verification"),
    make("system", "crawler-service@internal.invalid", "active"),
  ];
  const errors = [],
    requests = [];
  let server, browser, page;
  try {
    const bundle = await build({
      stdin: {
        contents: `import {createApp} from 'vue';import {createRouter,createMemoryHistory} from 'vue-router';import C from './apps/web/src/components/PlatformAccountCenter.vue';const r=createRouter({history:createMemoryHistory(),routes:[{path:'/:pathMatch(.*)*',component:{template:'<div/>'}}]});await r.push('/platform-admin/users');await r.isReady();createApp(C,{apiBaseUrl:location.origin+'/api/v1',initialTab:'users',routePath:'/platform-admin/users',accountRehearsal:true}).use(r).mount('#app');`,
        resolveDir: resolve("."),
        loader: "ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      logLevel: "silent",
      loader: { ".css": "empty" },
      plugins: [
        {
          name: "owned-directory",
          setup(b) {
            b.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
              const selected =
                path.endsWith("PlatformAccountCenter.vue") &&
                process.env.SCOUTOPS_OWNED_ACCOUNT_SOURCE
                  ? process.env.SCOUTOPS_OWNED_ACCOUNT_SOURCE
                  : path;
              const { descriptor } = parse(await readFile(selected, "utf8"), { filename: path });
              return {
                contents:
                  compileScript(descriptor, { id: "owned-directory", inlineTemplate: true })
                    .content + "\nexport const __esModule=true;",
                loader: "ts",
                resolveDir: dirname(path),
              };
            });
          },
        },
      ],
    });
    server = createServer((req, res) => {
      if (req.url === "/app.js") {
        res.setHeader("content-type", "text/javascript");
        res.end(bundle.outputFiles[0].text);
      } else if (req.url === "/") {
        res.setHeader("content-type", "text/html");
        res.end('<div id="app"></div><script type="module" src="/app.js"></script>');
      } else res.writeHead(404).end();
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "warn" || m.type() === "error") errors.push(m.text().slice(0, 500));
    });
    await page.route("**/api/v1/**", async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      assert.equal(req.method(), "GET", "directory inspection must not issue writes");
      requests.push(url.searchParams.get("status"));
      const status = url.searchParams.get("status"),
        query = url.searchParams.get("query") || "";
      assert.notEqual(status, "all", "UI-only history option must not invent a backend status");
      const data = {
        organizations: [],
        admins: [],
        users: users.filter((u) => (!status || u.status === status) && u.email.includes(query)),
        summary: {
          users: 4,
          active_users: 2,
          platform_admins: 1,
          organizations: 0,
          active_organizations: 0,
        },
      };
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data, request_id: "owned-read", trace_id: "owned-read" }),
      });
    });
    await page.goto("http://127.0.0.1:" + server.address().port + "/");
    const row = (email) => page.getByRole("row").filter({ hasText: email });
    await row("owner@example.test").waitFor({ timeout: 5000 });
    assert.equal(
      await row("old@example.test").count(),
      0,
      "disabled history must be hidden in everyday view",
    );
    assert.equal(await row("pending@example.test").count(), 0);
    assert.equal(await row("crawler-service@internal.invalid").count(), 0);
    await page.getByRole("combobox", { name: "账号状态", exact: true }).selectOption("disabled");
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    await row("old@example.test").waitFor();
    assert.equal(await row("owner@example.test").count(), 0);
    await page.getByRole("combobox", { name: "账号状态", exact: true }).selectOption("all");
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    await row("pending@example.test").waitFor();
    assert.equal(await row("crawler-service@internal.invalid").count(), 0);
    await page
      .getByRole("textbox", { name: "搜索用户邮箱", exact: true })
      .fill("crawler-service@internal.invalid");
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    await row("crawler-service@internal.invalid").waitFor();
    assert.deepEqual(errors, []);
    assert.ok(requests.length >= 3);
  } catch (error) {
    console.log(
      JSON.stringify({
        errors,
        requests,
        text: page ? (await page.locator("#app").innerHTML()).slice(0, 2500) : "no page",
      }),
    );
    throw error;
  } finally {
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }
});
