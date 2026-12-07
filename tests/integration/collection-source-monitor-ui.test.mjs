import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { build } from "esbuild";
import { parse, compileScript, compileStyle, rewriteDefault } from "@vue/compiler-sfc";
import { chromium } from "playwright";
test("all sources are visible/searchable; actual-check age and monitor refresh stay honest and pause when hidden or forbidden", async () => {
  let server,
    browser,
    page,
    reads = 0,
    writes = 0,
    source1688Fresh = false,
    deny = false,
    transient = false;
  const errors = [],
    styles = new Map();
  const row = (i) => ({
    id: "00000000-0000-4000-8000-" + String(i).padStart(12, "0"),
    code: "feed_" + i,
    name: "公开来源 " + String(i).padStart(2, "0"),
    provider_status: "enabled",
    adapter_registered: true,
    health_status: i === 2 ? "ready" : "unknown",
    last_checked_at: i === 2 ? new Date(Date.now() - 600000).toISOString() : null,
    last_error_code: null,
    runtime_circuit_state: "closed",
    runtime_last_error_code: null,
    runtime_circuit_opened_at: null,
    runtime_recovery_gate_met: false,
    monitor_mode: "automatic",
  });
  try {
    const bundle = await build({
      stdin: {
        contents: `import {createApp,h} from 'vue';import {createRouter,createWebHistory} from 'vue-router';import C from './apps/web/src/components/CollectionSourceCenter.vue';const r=createRouter({history:createWebHistory(),routes:[{path:'/:pathMatch(.*)*',component:{template:'<div/>'}}]});await r.push('/platform-admin/collection/overview');await r.isReady();createApp({render:()=>h(C,{apiBaseUrl:location.origin+'/api/v1',capabilities:['platform:superadmin']})}).use(r).mount('#app');`,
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
                path.endsWith("CollectionSourceCenter.vue") &&
                process.env.SCOUTOPS_OWNED_SOURCE_CENTER
                  ? process.env.SCOUTOPS_OWNED_SOURCE_CENTER
                  : path.endsWith("CollectionRuntimeSurface.vue") &&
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
          '<html lang="zh-CN"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><style>body{font:16px system-ui;margin:24px;background:#f6f8fa}*{box-sizing:border-box}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>',
        );
      } else res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.clock.install();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/v1/**", async (route) => {
      const req = route.request(),
        path = new URL(req.url()).pathname;
      if (req.method() !== "GET") {
        writes++;
        throw Error("opening/polling must never submit a probe");
      }
      assert.ok(
        [
          "/api/v1/platform/provider-adapters/status",
          "/api/v1/platform/provider-adapters",
        ].includes(path),
      );
      reads++;
      if (deny) {
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "forbidden",
              message: "权限已变化",
              action_hint: "当前无权查看采集来源",
            },
            request_id: "fixture",
            trace_id: "fixture",
          }),
        });
        return;
      }
      if (transient) {
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: "temporary_failure",
              message: "读取失败",
              action_hint: "来源读取暂时失败",
            },
            request_id: "fixture",
            trace_id: "fixture",
          }),
        });
        return;
      }
      const data = Array.from({ length: 24 }, (_, i) => row(i + 1));
      data[2].health_status = "ready";
      data[2].last_checked_at = new Date(Date.now() + 86400000).toISOString();
      data[3].health_status = "ready";
      data[3].last_checked_at = new Date().toISOString();
      data[3].configuration_changed = true;
      data[4].health_status = "ready";
      data[4].last_checked_at = new Date().toISOString();
      data[4].monitor_mode = "terms_required";
      data[5] = {
        ...row(6),
        code: "1688_search",
        name: "1688 搜索",
        health_status: "ready",
        last_checked_at: new Date(Date.now() - (source1688Fresh ? 0 : 600000)).toISOString(),
        runtime_circuit_state: "open",
        runtime_recovery_gate_met: true,
        monitor_mode: "manual",
      };
      if (reads > 1) {
        data[0].health_status = "ready";
        data[0].last_checked_at = new Date().toISOString();
      }
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          data,
          meta: {
            monitor: {
              status: "running",
              interval_ms: 300000,
              last_tick_at: new Date().toISOString(),
              last_probe_at: new Date().toISOString(),
              last_error_code: null,
            },
          },
          request_id: "fixture",
          trace_id: "fixture",
        }),
      });
    });
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.getByText("后台持续巡检中", { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(writes, 0);
    assert.equal(
      await page.getByRole("article", { name: "公开来源 01", exact: true }).isVisible(),
      true,
    );
    await page
      .getByRole("article", { name: "公开来源 02", exact: true })
      .getByText("检查已过期", { exact: true })
      .waitFor();
    assert.equal(
      await page
        .getByRole("article", { name: "公开来源 02", exact: true })
        .getByText("最近检查通过")
        .count(),
      0,
    );
    await page
      .getByRole("article", { name: "公开来源 04", exact: true })
      .getByText("配置已更新，待检查", { exact: true })
      .waitFor();
    await page
      .getByRole("article", { name: "公开来源 05", exact: true })
      .getByText("需确认来源授权", { exact: true })
      .waitFor();
    const source1688 = page.getByRole("article", { name: "1688 搜索", exact: true });
    await source1688
      .getByText("上次检查已过期，请重新检查后再确认恢复。", { exact: true })
      .waitFor();
    assert.equal(await source1688.getByText(/健康检查已通过/).count(), 0);
    assert.equal(await source1688.getByRole("link", { name: "确认恢复采集" }).count(), 0);
    source1688Fresh = true;
    await page.getByRole("button", { name: "刷新来源", exact: true }).click();
    await source1688
      .getByText("健康检查已通过：到采集调度按审计流程解除 1688 熔断。", { exact: true })
      .waitFor();
    assert.equal(await source1688.getByRole("link", { name: "确认恢复采集" }).count(), 1);
    assert.equal(writes, 0);
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await page.getByRole("article", { name: "公开来源 24", exact: true }).waitFor();
    await page.getByLabel("查找采集来源").fill("公开来源 01");
    await page.getByRole("article", { name: "公开来源 01", exact: true }).waitFor();
    assert.equal(await page.getByRole("article").count(), 1);
    await page.getByLabel("查找采集来源").fill("");
    await page.clock.fastForward(10001);
    await page
      .getByRole("article", { name: "公开来源 01", exact: true })
      .getByText("最近检查通过", { exact: true })
      .waitFor({ timeout: 5000 });
    assert.ok(reads >= 2);
    assert.equal(writes, 0);
    await page.locator(".collection-sources").evaluate((e) => (e.style.width = "600px"));
    assert.equal(
      await page.locator(".source-list").evaluate((e) => e.scrollWidth <= e.clientWidth),
      true,
      "desktop embedded source pane must not overflow",
    );
    await page.locator(".collection-sources").evaluate((e) => (e.style.width = ""));
    if (process.env.SCOUTOPS_SOURCE_SCREENSHOT_DIR) {
      await mkdir(process.env.SCOUTOPS_SOURCE_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({
        path: resolve(process.env.SCOUTOPS_SOURCE_SCREENSHOT_DIR, "desktop.png"),
      });
    }
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        true,
      );
      for (const b of await page.locator(".source-filters button").all()) {
        const v = await b.boundingBox();
        assert.ok(v.width >= 44 && v.height >= 44);
      }
    }
    if (process.env.SCOUTOPS_SOURCE_SCREENSHOT_DIR)
      await page.screenshot({
        path: resolve(process.env.SCOUTOPS_SOURCE_SCREENSHOT_DIR, "mobile.png"),
      });
    await page.evaluate(() => {
      window.__sourceHidden = true;
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => window.__sourceHidden,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const hiddenReads = reads;
    await page.clock.fastForward(30000);
    assert.equal(reads, hiddenReads);
    await page.evaluate(() => {
      window.__sourceHidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.getByRole("button", { name: "刷新来源", exact: true }).waitFor();
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(reads > hiddenReads);
    transient = true;
    await page.getByRole("button", { name: "刷新来源", exact: true }).click();
    await page.getByText(/来源读取暂时失败/).waitFor();
    await page.clock.fastForward(300001);
    await page
      .getByRole("article", { name: "公开来源 01", exact: true })
      .getByText("检查已过期", { exact: true })
      .waitFor({ timeout: 5000 });
    transient = false;
    deny = true;
    await page.getByRole("button", { name: "刷新来源", exact: true }).click();
    await page.getByText("当前无权查看采集来源", { exact: true }).waitFor();
    assert.equal(await page.getByRole("article").count(), 0);
    const deniedReads = reads;
    await page.clock.fastForward(30000);
    assert.equal(reads, deniedReads);
    assert.equal(writes, 0);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise((r) => server.close(r));
  }
});
