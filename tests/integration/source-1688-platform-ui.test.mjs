import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { build } from "esbuild";
import { parse, compileScript, compileStyle, rewriteDefault } from "@vue/compiler-sfc";
import { chromium } from "playwright";
import Fastify from "fastify";
import { registerSource1688Routes } from "../../apps/api/dist/source-1688-routes.js";
import {
  fixture,
  bundle as cookieBundle,
  cookie,
  answer,
  privateFiles,
  aid,
} from "../helpers/source-1688-fixture.mjs";
test("1688 Cookie and human verification stay on this platform through real HTTP routes and the existing node contracts", async () => {
  let browser, page, app;
  const f = await fixture(),
    styles = new Map(),
    errors = [];
  let denied = false;
  try {
    const bundle = await build({
      stdin: {
        contents:
          `import {createApp,h} from 'vue';import {createRouter,createWebHistory,useRoute} from 'vue-router';import C from './apps/web/src/components/CollectionRuntimeSurface.vue';import P from './apps/web/src/components/ProviderRuntimeSurface.vue';import './apps/web/src/design/tokens.css';import './apps/web/src/commerce-workspace.css';` +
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
            b.onLoad({ filter: /source-1688-operator-action\.ts$/ }, async ({ path }) => ({
              contents: await readFile(
                process.env.SCOUTOPS_OWNED_1688_ACTION_HELPER || path,
                "utf8",
              ),
              loader: "ts",
              resolveDir: dirname(path),
            }));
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
                  : path.endsWith("CollectionSourceCenter.vue") &&
                      process.env.SCOUTOPS_OWNED_1688_SOURCE_CENTER
                    ? process.env.SCOUTOPS_OWNED_1688_SOURCE_CENTER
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

    app = Fastify();
    app.setErrorHandler((e, r, reply) =>
      reply.code(e.statusCode || 500).send({
        error: {
          code: e.code || "failed",
          message: "操作未完成",
          action_hint: e.actionHint || "请核对真实回执",
        },
        request_id: r.headers["x-request-id"],
        trace_id: r.headers["x-trace-id"],
      }),
    );
    app.addHook("onRequest", async (r) => {
      r.headers["x-request-id"] ||= randomUUID();
      r.headers["x-trace-id"] ||= r.headers["x-request-id"];
    });
    const options = {
      service: f.service,
      auth: {
        authenticate: async () => ({
          user: { id: "00000000-0000-4000-8000-000000000001" },
          session: { id: "owned-root-session" },
        }),
      },
      authorization: {
        authorize: async (c) => {
          assert.equal(c.capability, "platform:superadmin");
          if (denied) {
            const e = Error("forbidden");
            e.statusCode = 403;
            e.actionHint = "当前无权操作1688";
            throw e;
          }
        },
      },
      secureCookie: false,
      webOrigin: "",
    };
    registerSource1688Routes(app, options);
    for (const [path, ext, type] of [
      ["/app.js", ".js", "text/javascript"],
      ["/app.css", ".css", "text/css"],
    ])
      app.get(path, async (r, p) =>
        p.type(type).send(bundle.outputFiles.find((f) => f.path.endsWith(ext))?.text || ""),
      );
    app.get("/", async (r, p) =>
      p
        .header("set-cookie", "scoutops_session=owned-fixture; Path=/; HttpOnly; SameSite=Lax")
        .type("text/html")
        .send(
          '<html data-design="commerce"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body style="font:16px system-ui;margin:20px;background:#f7f9fb"><div id="app"></div><script type="module" src="/app.js"></script></body></html>',
        ),
    );
    app.get("/api/v1/platform/collection-intake", async () => ({
      data: {
        automatic_enabled: false,
        enabled_schedules: 0,
        enabled_rules: 0,
        waiting_tasks: 0,
        resume_operation_id: null,
        restorable_schedules: 0,
        restorable_rules: 0,
      },
      request_id: "fixture",
      trace_id: "fixture",
    }));
    app.get("/api/v1/platform/provider-adapters/status", async () => ({
      data: [
        {
          id: "00000000-0000-4000-8000-000000000101",
          code: "1688_search",
          name: "1688 搜索",
          provider_status: "enabled",
          adapter_registered: true,
          health_status: "blocked",
          last_checked_at: new Date().toISOString(),
          last_error_code: "login_required",
          runtime_circuit_state: "open",
          runtime_last_error_code: "login_required",
          runtime_circuit_opened_at: new Date().toISOString(),
          runtime_recovery_gate_met: false,
          monitor_mode: "manual",
        },
      ],
      meta: { monitor: { status: "disabled", interval_ms: 300000 } },
      request_id: "fixture",
      trace_id: "fixture",
    }));
    await app.listen({ host: "127.0.0.1", port: 0 });
    options.webOrigin = "http://127.0.0.1:" + app.server.address().port;
    browser = await chromium.launch({ headless: true });
    const blank = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    await blank.setContent(
      '<html><body style="font:24px sans-serif;background:#eef2f6"><h1>1688 本地人工验证测试画面</h1><p>仅用于操作链路测试，不是真实验证码。</p><input placeholder="测试输入区"></body></html>',
    );
    const jpeg = await blank.screenshot({ type: "jpeg" });
    f.setFrame("data:image/jpeg;base64," + jpeg.toString("base64"));
    await blank.close();
    page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(options.webOrigin);
    const link = page.getByRole("link", { name: /^更新 1688 Cookie/ });
    await link.waitFor({ timeout: 5000 });
    const href = await link.getAttribute("href");
    console.log("observed_1688_cookie_href=" + href);
    assert.equal(href, "/platform-admin/credentials?provider_code=1688_search");
    assert.equal(f.calls.filter((c) => c.method !== "GET").length, 0);
    await link.click();
    try {
      await page.getByLabel("1688 账号", { exact: true }).waitFor({ timeout: 5000 });
    } catch (e) {
      console.log(
        JSON.stringify({
          url: page.url(),
          errors,
          headings: await page.locator("h1,h2,h3").allTextContents(),
          widgets: await page.locator(".source1688").count(),
        }),
      );
      throw e;
    }
    await page.waitForFunction(() => document.querySelector("select")?.value);
    assert.ok(page.url().startsWith(options.webOrigin));
    await page.getByLabel("更新范围").selectOption("all");
    await page.getByLabel("或粘贴 Cookie JSON（输入隐藏，不写入浏览器存储）").fill(cookieBundle);
    await page.getByRole("button", { name: "保存 1688 Cookie", exact: true }).click();
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page
      .getByText("Cookie 更新已收到节点回执；这不等于采集已恢复。", { exact: true })
      .waitFor();
    assert.equal(f.calls.filter((c) => c.method === "PUT").length, 6);
    assert.equal((await page.locator("body").textContent()).includes(cookie), false);
    assert.equal((await privateFiles(f.root)).includes(cookie), false);
    if (process.env.SCOUTOPS_1688_SCREENSHOT_DIR) {
      await mkdir(process.env.SCOUTOPS_1688_SCREENSHOT_DIR, { recursive: true });
      await page.screenshot({
        path: resolve(process.env.SCOUTOPS_1688_SCREENSHOT_DIR, "cookies-desktop.png"),
      });
    }
    await page.getByRole("link", { name: "前往 1688 人工验证", exact: true }).click();
    const start = page.getByRole("button", { name: "打开人工验证", exact: true });
    await start.waitFor();
    await page.waitForFunction(
      () =>
        !Array.from(document.querySelectorAll("button")).find(
          (e) => e.textContent.trim() === "打开人工验证",
        )?.disabled,
    );
    assert.equal(f.calls.filter((c) => c.method === "POST").length, 0);
    await start.click();
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    const frame = page.getByAltText("1688 当前人工验证画面，可手动点击或拖动");
    await frame.waitFor();
    await page.waitForFunction(
      () => document.querySelector(".source1688-screen img")?.naturalWidth === 1100,
    );
    if (process.env.SCOUTOPS_1688_SCREENSHOT_DIR)
      await page.screenshot({
        path: resolve(process.env.SCOUTOPS_1688_SCREENSHOT_DIR, "verification-desktop.png"),
      });
    await frame.click({ position: { x: 20, y: 20 } });
    await page.getByText("人工操作已收到节点回执，请查看真实画面。", { exact: true }).waitFor();
    await page.getByLabel("输入到验证页面的文字（不保存）").fill(answer);
    await page.getByRole("button", { name: "输入文字", exact: true }).click();
    await page.getByText("人工操作已收到节点回执，请查看真实画面。", { exact: true }).waitFor();
    await page.waitForFunction(
      () =>
        !Array.from(document.querySelectorAll("button")).find(
          (e) => e.textContent.trim() === "核对本次回执",
        )?.disabled,
    );
    assert.equal((await privateFiles(f.root)).includes(answer), false);
    const actions = f.calls.filter((c) => c.path.endsWith("/actions")).length;
    await page.getByRole("button", { name: "核对本次回执", exact: true }).click();
    await page.waitForFunction(
      () =>
        !Array.from(document.querySelectorAll("button")).find(
          (e) => e.textContent.trim() === "结束本次验证",
        )?.disabled,
    );
    assert.equal(f.calls.filter((c) => c.path.endsWith("/actions")).length, actions);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        true,
      );
    }
    await page.getByRole("button", { name: "结束本次验证", exact: true }).click();
    await page.getByRole("button", { name: "确认执行", exact: true }).click();
    await page.getByText("已收到取消回执。", { exact: true }).waitFor();
    assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 1);
    denied = true;
    const before = f.calls.length;
    await page.getByRole("button", { name: "刷新账号", exact: true }).click();
    await page.getByText("当前无权操作1688", { exact: true }).waitFor();
    assert.equal(await page.getByAltText("1688 当前人工验证画面，可手动点击或拖动").count(), 0);
    assert.equal(f.calls.length, before);
    assert.ok(page.url().startsWith(options.webOrigin));
    assert.deepEqual(errors, []);
    assert.equal(
      JSON.stringify(f.audits).includes(cookie) || JSON.stringify(f.audits).includes(answer),
      false,
    );
  } finally {
    if (browser) await browser.close();
    if (app) await app.close();
    await f.close();
  }
});
