import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { build } from "esbuild";
import { parse, compileScript, compileStyle, rewriteDefault } from "@vue/compiler-sfc";
import { chromium } from "playwright";
test("administrator can explicitly enable and disable intake; unknown writes reuse the same operation", async () => {
  let server, browser, page;
  const styles = new Map(),
    errors = [],
    writes = [];
  let failNext = false,
    deny = false;
  let state = {
    automatic_enabled: false,
    primary_account_restore: {
      account_id: "00000000-0000-4000-8000-000000000001",
      available: true,
      schedules: 2,
      rules: 1,
      skipped_schedules: 1,
      skipped_rules: 1,
    },
    intake_scope: "disabled",
    enabled_schedules: 0,
    enabled_rules: 0,
    waiting_tasks: 0,
    resume_operation_id: "00000000-0000-4000-8000-000000000002",
    restorable_schedules: 3,
    restorable_rules: 2,
  };
  try {
    const bundle = await build({
      stdin: {
        contents:
          `import {createApp,h} from 'vue';import {createRouter,createWebHistory,useRoute} from 'vue-router';import C from './apps/web/src/components/CollectionRuntimeSurface.vue';import P from './apps/web/src/components/ProviderRuntimeSurface.vue';import './apps/web/src/provider-runtime-navigation.css';` +
          `const r=createRouter({history:createWebHistory(),routes:[{path:'/:pathMatch(.*)*',component:{template:'<div/>'}}]});await r.push('/platform-admin/collection/overview');await r.isReady();createApp({setup(){const route=useRoute();return()=>h(route.path==='/platform-admin/credentials'?P:C,{apiBaseUrl:location.origin+'/api/v1',routePath:route.path,capabilities:['platform:superadmin'],accountRehearsal:true});}}).use(r).mount('#app');`,
        resolveDir: resolve("."),
        loader: "ts",
      },
      bundle: true,
      write: false,
      outfile: "owned-ui.js",
      format: "esm",
      platform: "browser",
      logLevel: "silent",
      loader: { ".css": "css", ".svg": "dataurl", ".png": "dataurl", ".woff2": "dataurl" },
      plugins: [
        {
          name: "owned-operator-vue",
          setup(b) {
            b.onResolve({ filter: /\?owned-style$/ }, ({ path }) => ({
              path,
              namespace: "owned-style",
            }));
            b.onLoad({ filter: /.*/, namespace: "owned-style" }, ({ path }) => ({
              contents: styles.get(path),
              loader: "css",
              resolveDir: dirname(path.split("?")[0]),
            }));
            b.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
              const selected =
                path.endsWith("CollectionRuntimeSurface.vue") &&
                process.env.SCOUTOPS_OWNED_COLLECTION_SURFACE
                  ? process.env.SCOUTOPS_OWNED_COLLECTION_SURFACE
                  : path.endsWith("CollectionTaskCenter.vue") &&
                      process.env.SCOUTOPS_OWNED_COLLECTION_TASK_CENTER
                    ? process.env.SCOUTOPS_OWNED_COLLECTION_TASK_CENTER
                    : path;
              const { descriptor } = parse(await readFile(selected, "utf8"), { filename: path });
              const id = "owned-" + createHash("sha256").update(path).digest("hex").slice(0, 10);
              const script = compileScript(descriptor, { id, inlineTemplate: true });
              let code = rewriteDefault(script.content, "__owned", ["typescript"]);
              if (descriptor.styles.length) {
                styles.set(
                  path + "?owned-style",
                  descriptor.styles
                    .map(
                      (s) =>
                        compileStyle({
                          source: s.content,
                          filename: path,
                          id: "data-v-" + id,
                          scoped: s.scoped,
                        }).code,
                    )
                    .join("\n"),
                );
                code += `\nimport ${JSON.stringify(path + "?owned-style")};\n__owned.__scopeId=${JSON.stringify("data-v-" + id)};`;
              }
              return {
                contents: code + "\nexport default __owned;export const __esModule=true;",
                loader: "ts",
                resolveDir: dirname(path),
              };
            });
          },
        },
      ],
    });

    server = createServer((req, res) => {
      const f =
        req.url === "/app.js"
          ? bundle.outputFiles.find((f) => f.path.endsWith(".js"))
          : req.url === "/app.css"
            ? bundle.outputFiles.find((f) => f.path.endsWith(".css"))
            : null;
      if (f) {
        res.setHeader("content-type", req.url.endsWith(".css") ? "text/css" : "text/javascript");
        res.end(f.text);
      } else if (req.url === "/") {
        res.setHeader("content-type", "text/html");
        res.end(
          '<html><head><link rel="stylesheet" href="/app.css"></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>',
        );
      } else res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/v1/**", async (route) => {
      const req = route.request(),
        p = new URL(req.url()).pathname;
      let data = [];
      if (p.endsWith("/collection-intake")) {
        if (deny) {
          await route.fulfill({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({
              error: { code: "forbidden", message: "无权限", action_hint: "当前无权操作" },
              request_id: "denied",
              trace_id: "denied",
            }),
          });
          return;
        }
        if (req.method() === "POST") {
          const body = req.postDataJSON();
          writes.push({ body, key: req.headers()["idempotency-key"] });
          if (failNext) {
            failNext = false;
            await route.abort("failed");
            return;
          }
          state = {
            ...state,
            automatic_enabled: body.enabled,
            intake_scope: body.enabled ? body.intake_scope : "disabled",
            enabled_schedules: body.enabled ? 3 : 0,
            enabled_rules: body.enabled ? 2 : 0,
          };
          data = { operation_id: "receipt" };
        } else data = state;
      } else if (!p.endsWith("/provider-adapters/status")) throw Error("unexpected API:" + p);
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data, request_id: "owned", trace_id: "owned" }),
      });
    });
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page
      .getByRole("button", { name: "开启自动采集", exact: true })
      .waitFor({ timeout: 8000 });
    assert.equal(writes.length, 0);
    await page.getByRole("button", { name: "开启自动采集", exact: true }).click();
    await page
      .getByText("仅恢复当前保留账号：调度 2 项、规则 1 项；跳过其他账号调度 1 项、规则 1 项。", {
        exact: false,
      })
      .waitFor();
    await page.getByLabel("操作原因").fill("管理员开启自动采集");
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page.getByRole("button", { name: "关闭自动采集", exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.enabled, true);
    assert.equal(writes[0].body.intake_scope, "amazon_product");
    assert.equal(writes[0].body.resume_account_scope, "primary_account");
    assert.equal(writes[0].body.resume_account_id, state.primary_account_restore.account_id);
    await page.getByText("已开启", { exact: true }).waitFor();
    assert.match(await page.locator(".intake-control").innerText(), /仅 Amazon/);
    if (process.env.SCOUTOPS_INTAKE_SCREENSHOT_PATH)
      await page.screenshot({ path: process.env.SCOUTOPS_INTAKE_SCREENSHOT_PATH, fullPage: false });
    assert.equal(writes[0].body.resume_operation_id, state.resume_operation_id);
    failNext = true;
    await page.getByRole("button", { name: "关闭自动采集", exact: true }).click();
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page
      .getByText("操作结果尚未确认，请核对状态；再次确认将使用同一回执重试，不会自动重复操作。", {
        exact: false,
      })
      .waitFor();
    assert.equal(writes.length, 2);
    assert.equal(await page.getByLabel("操作原因").getAttribute("readonly"), "");
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page.getByRole("button", { name: "开启自动采集", exact: true }).waitFor();
    assert.equal(writes.length, 3);
    assert.deepEqual(writes[1], writes[2]);
    await page.getByLabel("开启范围").selectOption("all");
    failNext = true;
    await page.getByRole("button", { name: "开启自动采集", exact: true }).click();
    await page.getByText("恢复所有原有来源的自动链", { exact: false }).waitFor();
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page.getByText("操作结果尚未确认", { exact: false }).waitFor();
    assert.equal(await page.getByLabel("开启范围").isDisabled(), true);
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page.getByRole("button", { name: "关闭自动采集", exact: true }).waitFor();
    assert.deepEqual(writes[3], writes[4]);
    assert.equal(writes[3].body.intake_scope, "all");
    await page.getByRole("button", { name: "关闭自动采集", exact: true }).click();
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page.getByRole("button", { name: "开启自动采集", exact: true }).waitFor();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(
        await page.locator(".intake-control").evaluate((e) => e.scrollWidth <= e.clientWidth),
        true,
      );
      for (const b of await page.locator(".intake-actions button").all()) {
        const box = await b.boundingBox();
        assert.ok(box.height >= 44 && box.width >= 44);
      }
    }
    const previousSummary = state.primary_account_restore;
    delete state.primary_account_restore;
    const writesBeforeLegacyRead = writes.length;
    await page.getByRole("button", { name: "刷新状态", exact: true }).click();
    await page.getByText("尚无当前保留账号的可恢复调度", { exact: false }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "开启自动采集", exact: true }).isDisabled(),
      true,
    );
    assert.equal(
      writes.length,
      writesBeforeLegacyRead,
      "an old server must not trigger all-account fallback",
    );
    state.primary_account_restore = previousSummary;
    deny = true;
    await page.getByRole("button", { name: "刷新状态", exact: true }).click();
    await page.getByText("当前无权操作", { exact: false }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "开启自动采集", exact: true }).isDisabled(),
      true,
    );
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise((r) => server.close(r));
  }
});
