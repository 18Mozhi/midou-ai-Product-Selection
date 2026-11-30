import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { build } from "esbuild";
import { parse, compileScript, compileStyle, rewriteDefault } from "@vue/compiler-sfc";
import { chromium } from "playwright";

for (const operatorRole of ["admin", "operator"]) {
  test(`real ${operatorRole} UI exposes only authorized collector operations and factual progress`, async () => {
    let server,
      browser,
      page,
      denySources = false,
      emptyTasks = false,
      paginateTasks = false,
      subqueryState = "pending";
    const errors = [],
      writes = [],
      reads = [];
    const provider = "00000000-0000-4000-8000-000000000101";
    const source = (id, code, name) => ({
      id,
      code,
      name,
      provider_status: "enabled",
      adapter_registered: true,
      health_status: "blocked",
      last_checked_at: "2026-11-30T00:00:00Z",
      last_error_code: "blocked_captcha",
      runtime_circuit_state: "open",
      runtime_last_error_code: "blocked_captcha",
      runtime_circuit_opened_at: "2026-11-29T00:00:00Z",
      runtime_recovery_gate_met: false,
    });
    const sources = [
      source(provider, "amazon_product", "Amazon 商品页面"),
      { ...source("1688", "1688_search", "1688 搜索"), last_error_code: "login_required" },
    ];
    const assets = [
      {
        id: "old",
        provider_id: provider,
        name: "原匿名档案",
        kind: "browser_profile",
        status: "active",
        version: 1,
        key_version: "v1",
        fingerprint: "owned",
        expires_at: null,
        rotated_at: null,
        updated_at: "2026-11-30T00:00:00Z",
      },
    ];
    let session = {
      profile_id: "profile",
      profile_version: 1,
      provider_id: provider,
      asset_id: "old",
      asset_version: 1,
      asset_name: "原匿名档案",
      mode: "anonymous",
      available: true,
      expires_at: null,
    };
    const task = {
      id: "00000000-0000-4000-8000-000000000201",
      request_id: "owned",
      status: "running",
      coverage_status: "partial",
      priority: "normal",
      attempt_count: 1,
      available_at: "2026-11-30T00:00:00Z",
      successful_subquery_count: 1,
      failed_subquery_count: 0,
      blocked_subquery_count: 1,
      available_result_count: 7,
      missing_fields: [],
      last_error_code: null,
      updated_at: "2026-11-30T00:00:00Z",
    };
    const styles = new Map();
    try {
      const bundle = await build({
        stdin: {
          contents: `import {createApp,h} from 'vue';import {createRouter,createWebHistory,useRoute} from 'vue-router';import C from './apps/web/src/components/CollectionRuntimeSurface.vue';import P from './apps/web/src/components/ProviderRuntimeSurface.vue';import './apps/web/src/provider-runtime-navigation.css';const r=createRouter({history:createWebHistory(),routes:[{path:'/:pathMatch(.*)*',component:{template:'<div/>'}}]});await r.push('/platform-admin/collection/overview');await r.isReady();createApp({setup(){const route=useRoute();return()=>h(route.path==='/platform-admin/credentials'?P:C,{apiBaseUrl:location.origin+'/api/v1',routePath:route.path,capabilities:${JSON.stringify(operatorRole === "admin" ? ["platform:superadmin"] : ["platform:operate"])},accountRehearsal:true});}}).use(r).mount('#app');`,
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
                  path.endsWith("CredentialAssetCenter.vue") &&
                  process.env.SCOUTOPS_OWNED_CREDENTIAL_SOURCE
                    ? process.env.SCOUTOPS_OWNED_CREDENTIAL_SOURCE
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
        const file =
          req.url === "/app.js"
            ? bundle.outputFiles.find((f) => f.path.endsWith(".js"))
            : req.url === "/app.css"
              ? bundle.outputFiles.find((f) => f.path.endsWith(".css"))
              : null;
        if (file) {
          res.setHeader("content-type", req.url.endsWith(".css") ? "text/css" : "text/javascript");
          res.end(file.text);
        } else if (req.url === "/") {
          res.setHeader("content-type", "text/html");
          res.end(
            '<html data-design="commerce"><head><link rel="stylesheet" href="/app.css"></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>',
          );
        } else res.writeHead(404).end();
      });
      await new Promise((done) => server.listen(0, "127.0.0.1", done));
      browser = await chromium.launch({ headless: true });
      page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/api/v1/**", async (route) => {
        const req = route.request(),
          url = new URL(req.url()),
          path = url.pathname.replace("/api/v1", "");
        if (req.method() === "GET") reads.push(path);
        else writes.push({ path, method: req.method(), body: req.postDataJSON() });
        let data;
        if (path === "/platform/collection-intake") {
          assert.equal(req.method(), "GET");
          data = {
            automatic_enabled: false,
            enabled_schedules: 0,
            enabled_rules: 0,
            waiting_tasks: 0,
            resume_operation_id: null,
            restorable_schedules: 0,
            restorable_rules: 0,
          };
        } else if (path === "/platform/provider-adapters/status") {
          if (denySources) {
            await route.fulfill({
              status: 403,
              contentType: "application/json",
              body: JSON.stringify({
                error: {
                  code: "forbidden",
                  message: "权限已变化",
                  action_hint: "当前无权查看采集来源",
                },
                request_id: "owned-denied",
                trace_id: "owned-denied",
              }),
            });
            return;
          }
          data = sources;
        } else if (path === `/platform/provider-adapters/${provider}/health-check`)
          data = sources[0];
        else if (path === "/platform/credential-provider-options")
          data = [
            {
              id: provider,
              code: "amazon_product",
              name: "Amazon 商品页面",
              target_url: "https://www.amazon.com",
              access_mode: "public_page",
            },
          ];
        else if (path === "/platform/crawler-profiles") {
          assert.equal(req.method(), "GET", "Amazon import must not create a new profile");
          data = [];
        } else if (path === "/platform/credential-assets") {
          if (req.method() === "POST") {
            const body = req.postDataJSON();
            assert.equal(body.provider_id, provider);
            assert.equal(body.kind, "cookie_bundle");
            data = { ...assets[0], id: "cookie", name: body.name, kind: "cookie_bundle" };
            assets.push(data);
          } else data = assets;
        } else if (path === "/platform/amazon-session") {
          if (req.method() === "POST") {
            assert.deepEqual(req.postDataJSON(), {
              asset_id: "cookie",
              expected_asset_version: 1,
              expected_profile_version: 1,
            });
            session = {
              ...session,
              profile_version: 2,
              asset_id: "cookie",
              asset_name: "受控Cookie",
              mode: "administrator_cookie",
            };
          }
          data = session;
        } else if (path === "/platform/crawler-handoffs") data = { items: [] };
        else if (path === "/platform/collection/tasks") {
          const selected = url.searchParams.get("status");
          data = emptyTasks || (selected && selected !== task.status) ? [] : [task];
        } else if (path === "/platform/collection/tasks/00000000-0000-4000-8000-000000000201")
          data = {
            task,
            subqueries: [
              {
                id: "sub1",
                provider_name: "Amazon 商品页面",
                is_required: true,
                status: "running",
                available_result_count: 7,
                missing_fields: [],
                error_code: null,
                result_kind: null,
                robots_decision: null,
                retryable: false,
                started_at: "2026-11-30T00:00:00Z",
                finished_at: null,
              },
              {
                id: "sub2",
                provider_name: "1688 搜索",
                is_required: false,
                status: subqueryState,
                available_result_count: 0,
                missing_fields: [],
                error_code: null,
                result_kind: null,
                robots_decision: null,
                retryable: false,
                started_at: null,
                finished_at: null,
              },
            ],
            attempts: [],
            events: [],
            dead_letter: null,
          };
        else if (path.startsWith("/platform/collection/operations")) data = null;
        else throw Error("unexpected owned endpoint: " + path);
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            data,
            meta: {
              total:
                path === "/platform/collection/tasks"
                  ? data.length
                    ? paginateTasks
                      ? 51
                      : 1
                    : 0
                  : 1,
            },
            request_id: "owned-receipt",
            trace_id: "owned-trace",
          }),
        });
      });
      await page.goto("http://127.0.0.1:" + server.address().port + "/");
      await page.getByRole("navigation", { name: "采集常用操作" }).waitFor({ timeout: 5000 });
      await page.getByRole("article", { name: "Amazon 商品页面", exact: true }).waitFor();
      assert.equal(
        writes.length,
        0,
        "opening the center must never probe, recover or replay automatically",
      );
      assert.equal(reads.filter((p) => p === "/platform/provider-adapters/status").length, 1);
      if (operatorRole === "operator") {
        assert.equal(
          await page.getByRole("link", { name: "更新 Amazon Cookie", exact: true }).count(),
          0,
        );
        assert.equal(
          await page.getByRole("link", { name: "更新 1688 Cookie", exact: true }).count(),
          0,
        );
        assert.equal(
          await page
            .getByRole("navigation", { name: "采集常用操作" })
            .getByRole("link", { name: "Cookie 与登录", exact: true })
            .count(),
          0,
        );
        assert.equal(writes.length, 0);
        assert.deepEqual(errors, []);
        return;
      }

      assert.equal(
        await page
          .getByRole("link", { name: "更新 1688 Cookie", exact: true })
          .getAttribute("href"),
        "/platform-admin/credentials?provider_code=1688_search",
      );
      assert.equal(
        await page.getByRole("link", { name: "1688 人工验证", exact: true }).getAttribute("href"),
        "/platform-admin/collection/browser-runtime?provider_code=1688_search",
      );
      await page
        .getByRole("article", { name: "Amazon 商品页面", exact: true })
        .getByRole("button", { name: "检查是否可采集" })
        .click();
      await page.getByText(/检查未通过，请按提示处理/).waitFor();
      assert.equal(writes.length, 1);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        "source cards and tabs must fit a narrow window",
      );
      await page.getByRole("link", { name: "更新 Amazon Cookie", exact: true }).click();
      const select = page.getByLabel(/^需要登录的来源/);
      await select.waitFor();
      assert.equal(
        (await select.locator("option:checked").textContent()).trim(),
        "Amazon 商品页面",
      );
      await page.locator('.login-editor input[type="file"]').setInputFiles({
        name: "owned.json",
        mimeType: "application/json",
        buffer: Buffer.from("OWNED-NOT-A-REAL-CREDENTIAL"),
      });
      await page.getByRole("button", { name: "加密保存 Amazon Cookie", exact: true }).click();
      await page.locator(".login-editor").waitFor({ state: "detached" });
      await page.getByText(/Amazon 登录 Cookie 已加密保存.*尚未绑定/).waitFor();
      assert.equal(writes.filter((w) => w.path === "/platform/amazon-session").length, 0);
      assert.equal(await page.getByText("OWNED-NOT-A-REAL-CREDENTIAL", { exact: true }).count(), 0);
      await page.locator(".amazon-session-control select").selectOption("cookie");
      await page.getByRole("button", { name: "切换采集会话", exact: true }).click();
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "确认切换", exact: true })
        .click();
      await page.getByText(/当前：\s*管理员登录 Cookie/).waitFor();
      await page.getByRole("link", { name: "人工验证", exact: true }).click();
      await page.getByText("当前没有等待处理的验证码。", { exact: true }).waitFor();
      assert.equal(
        await page
          .getByRole("link", { name: "打开 1688 Cookie 与人工验证 ↗", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page
          .getByRole("navigation", { name: "选择验证来源" })
          .getByRole("link", { name: "1688 人工验证", exact: true })
          .getAttribute("href"),
        "/platform-admin/collection/browser-runtime?provider_code=1688_search",
      );
      await page.getByRole("link", { name: "任务与进度", exact: true }).click();
      await page
        .getByRole("definition")
        .filter({ hasText: "7" })
        .first()
        .waitFor({ timeout: 5000 });
      assert.ok(
        (await page.locator('[aria-label="任务概览（当前页）"]').innerText()).includes("处理中"),
      );
      assert.equal(await page.locator(".task-record").count(), 1, "one record DOM at every width");
      assert.equal(
        await page.locator(".task-record").getByText("7 条结果", { exact: true }).count(),
        1,
      );
      assert.equal(await page.getByText(/以上仅统计当前页 1 个任务，不代表全部任务/).count(), 1);
      assert.equal(
        await page.locator('.task-record [role="progressbar"]').count(),
        0,
        "no invented percent from result count",
      );
      const screenshotDir = process.env.SCOUTOPS_TASK_LAYOUT_SCREENSHOT_DIR;
      for (const width of [1440, 1024, 768, 390]) {
        await page.setViewportSize({ width, height: 960 });
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          `task list fits ${width}`,
        );
        const row = page.locator(".task-record");
        const action = row.getByRole("button", { name: /查看各来源进度/ });
        assert.ok(await action.isVisible());
        const boxes = await Promise.all([row.boundingBox(), action.boundingBox()]);
        assert.ok(
          boxes[1].x >= boxes[0].x &&
            boxes[1].x + boxes[1].width <= boxes[0].x + boxes[0].width + 1,
          "action stays within record",
        );
        if (screenshotDir) {
          await mkdir(screenshotDir, { recursive: true });
          await page.screenshot({
            path: resolve(screenshotDir, `tasks-${width}.png`),
            fullPage: true,
          });
        }
      }
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.locator("#app").evaluate((el) => {
        el.style.width = "540px";
      });
      assert.ok(
        await page.locator(".task-record").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        "record also fits a narrow app column in a wide desktop",
      );
      await page.locator("#app").evaluate((el) => {
        el.style.width = "";
      });
      await page.setViewportSize({ width: 390, height: 960 });
      await page.getByLabel("筛选当前页采集任务").fill("no-matching-task");
      await page.getByText("当前页没有匹配的任务", { exact: true }).waitFor();
      await page.getByRole("button", { name: "清除关键词", exact: true }).click();
      assert.equal(await page.locator(".task-record").count(), 1);
      await page.getByLabel("采集任务状态").selectOption("scheduled");
      await page.getByText("当前状态下没有任务", { exact: true }).waitFor();
      await page.getByRole("button", { name: "查看全部状态", exact: true }).click();
      await page.locator(".task-record").waitFor();
      paginateTasks = true;
      await page.getByRole("button", { name: "刷新任务", exact: true }).click();
      await page.getByText("共 51 个任务 · 当前显示 1–50", { exact: true }).waitFor();
      assert.equal(await page.getByText(/以上仅统计当前页 1 个任务/).count(), 1);
      await page.getByRole("button", { name: "下一页", exact: true }).click();
      await page.waitForURL(/page=2/);
      await page.getByText("第 2 / 2 页 · 本页 1 条", { exact: true }).waitFor();
      await page.getByRole("button", { name: "上一页", exact: true }).click();
      await page.getByText("第 1 / 2 页 · 本页 1 条", { exact: true }).waitFor();
      paginateTasks = false;
      emptyTasks = true;
      await page.getByRole("button", { name: "刷新任务", exact: true }).click();
      await page.getByRole("heading", { name: "尚无采集任务", exact: true }).waitFor();
      assert.equal(await page.getByRole("button", { name: /创建.*任务|重放/ }).count(), 0);
      emptyTasks = false;
      await page.getByRole("button", { name: "重新读取", exact: true }).click();
      await page.getByRole("button", { name: /查看各来源进度/ }).click();
      await page.getByRole("heading", { name: "各来源采集进度", exact: true }).waitFor();
      assert.equal(
        await page.getByRole("dialog").getByText("等待开始", { exact: true }).count(),
        1,
      );
      assert.equal(await page.getByRole("dialog").getByText("pending", { exact: true }).count(), 0);
      assert.equal(
        await page.getByRole("dialog").getByText("该错误不自动重试", { exact: true }).count(),
        0,
      );
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        "task progress fits a narrow window",
      );
      assert.equal(await page.getByText("已绑定组织与工作区", { exact: true }).count(), 0);
      assert.equal(
        writes.length,
        3,
        "only user-requested health check, credential save and confirmed binding are allowed",
      );
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "关闭任务详情", exact: true })
        .click();
      for (const [value, action, href] of [
        ["blocked_captcha", "前往人工验证", "/platform-admin/collection/browser-runtime"],
        ["blocked_login", "前往来源更新 Cookie", "/platform-admin/collection/overview"],
      ]) {
        subqueryState = value;
        await page.getByRole("button", { name: /查看各来源进度/ }).click();
        const link = page.getByRole("dialog").getByRole("link", { name: action, exact: true });
        await link.waitFor();
        assert.equal(await link.getAttribute("href"), href);
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "关闭任务详情", exact: true })
          .click();
      }
      assert.equal(
        writes.length,
        3,
        "layout/filter/paging/detail never creates, cancels, probes or replays tasks",
      );
      await page.getByRole("link", { name: "采集来源", exact: true }).click();
      await page.getByRole("article", { name: "Amazon 商品页面", exact: true }).waitFor();
      denySources = true;
      await page.getByRole("button", { name: "刷新来源", exact: true }).click();
      await page.getByText("当前无权查看采集来源", { exact: true }).waitFor();
      assert.equal(
        await page.getByRole("article", { name: "Amazon 商品页面", exact: true }).count(),
        0,
        "access loss clears protected metadata instead of showing stale success",
      );
      assert.equal(writes.length, 3);
      assert.deepEqual(errors, []);
    } catch (e) {
      console.log(
        JSON.stringify({
          errors,
          writes: writes.map(({ path, method }) => ({ path, method })),
          text: page ? (await page.locator("body").innerText()).slice(0, 1000) : "",
        }),
      );
      throw e;
    } finally {
      await browser?.close();
      if (server) {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
    }
  });
}
