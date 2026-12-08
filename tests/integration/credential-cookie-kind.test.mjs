import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { createServer } from "node:http";
import { build } from "esbuild";
import { parse, compileScript } from "@vue/compiler-sfc";
import { chromium } from "playwright";

for (const flow of ["generic", "amazon-login", "other-login", "amazon-browser"]) {
  test(`real credential ${flow} preserves source and requires explicit Amazon binding`, async () => {
    const writes = [],
      bindings = [],
      profileWrites = [],
      errors = [];
    const provider = "00000000-0000-4000-8000-000000000101";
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
        updated_at: new Date().toISOString(),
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
    let server, browser;
    try {
      const bundle = await build({
        stdin: {
          contents:
            "import {createApp} from 'vue';import C from './apps/web/src/components/CredentialAssetCenter.vue';createApp(C,{apiBaseUrl:location.origin+'/api/v1'}).mount('#app')",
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
            name: "owned-credential-form",
            setup(b) {
              b.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
                const selected =
                  path.endsWith("CredentialAssetCenter.vue") &&
                  process.env.SCOUTOPS_OWNED_CREDENTIAL_SOURCE
                    ? process.env.SCOUTOPS_OWNED_CREDENTIAL_SOURCE
                    : path;
                const { descriptor } = parse(await readFile(selected, "utf8"), { filename: path });
                return {
                  contents: compileScript(descriptor, { id: "owned-form", inlineTemplate: true })
                    .content,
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
      const page = await browser.newPage();
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request(),
          path = new URL(request.url()).pathname;
        let data;
        if (path.endsWith("/credential-provider-options"))
          data = [
            {
              id: "other-provider",
              code: "owned_other",
              name: "受控来源",
              target_url: "https://example.test",
              access_mode: "authenticated_browser",
            },
            {
              id: provider,
              code: "amazon_product",
              name: "Amazon 商品页面",
              target_url: "https://www.amazon.com",
              access_mode: "public_page",
            },
          ];
        else if (path.endsWith("/crawler-profiles")) {
          if (request.method() === "POST") {
            const body = request.postDataJSON();
            profileWrites.push(body);
            data = { ...body, id: "other-profile", version: 1 };
          } else data = [];
        } else if (path.endsWith("/amazon-session")) {
          if (request.method() === "POST") {
            const body = request.postDataJSON();
            bindings.push(body);
            session = {
              ...session,
              profile_version: 2,
              asset_id: "cookie",
              asset_name: "受控Cookie",
              mode: "administrator_cookie",
            };
          }
          data = session;
        } else if (path.endsWith("/credential-assets")) {
          if (request.method() === "POST") {
            const body = request.postDataJSON();
            writes.push({ kind: body.kind, provider_id: body.provider_id, name: body.name });
            if (body.kind !== "cookie_bundle") {
              await route.fulfill({
                status: 400,
                contentType: "application/json",
                body: JSON.stringify({
                  error: {
                    code: "credential_input_invalid",
                    message: "凭证类型不合法",
                    action_hint: "使用内部类型值。",
                  },
                  request_id: "owned",
                  trace_id: "owned",
                }),
              });
              return;
            }
            const item = {
              ...assets[0],
              id: "cookie",
              provider_id: body.provider_id,
              kind: body.kind,
              name: body.name,
            };
            assets.push(item);
            data = item;
          } else data = assets;
        } else throw Error("unexpected owned route");
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ data, request_id: "owned", trace_id: "owned" }),
        });
      });
      await page.goto("http://127.0.0.1:" + server.address().port + "/");
      await page.getByText(/当前：.*项目匿名会话/).waitFor();
      assert.equal(
        await page.getByRole("table").getByText("Amazon 商品页面", { exact: true }).count(),
        0,
        "anonymous Amazon must not be advertised as login-admitted by the generic matrix",
      );
      if (flow === "generic") {
        await page.getByRole("button", { name: "新建凭证资产", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "创建凭证资产" });
        await dialog.getByLabel(/^所属来源/).selectOption(provider);
        await dialog.getByLabel(/^类型/).selectOption({ label: "登录状态" });
        await dialog.getByLabel("名称", { exact: true }).fill("受控Cookie");
        await dialog
          .getByLabel("需要加密保存的内容", { exact: true })
          .fill("OWNED-NOT-A-REAL-CREDENTIAL");
        await dialog.getByRole("button", { name: "加密保存", exact: true }).click();
        await page.waitForFunction(
          () =>
            !document.querySelector('[role="dialog"]') ||
            document.querySelector('[role="status"]')?.textContent.includes("类型"),
        );
      } else {
        if (flow.startsWith("amazon-")) {
          const entry = page.getByRole("button", { name: "配置 Amazon 登录 Cookie", exact: true });
          assert.equal(
            await entry.count(),
            1,
            "Amazon needs a dedicated source-bound import entry",
          );
          await entry.click();
          assert.equal(
            await page
              .getByLabel(/^需要登录的来源/)
              .locator("option:checked")
              .textContent(),
            "Amazon 商品页面",
          );
          assert.equal(
            await page
              .getByLabel(/^导入方式/)
              .locator('option[value="archive"]')
              .evaluate((option) => option.disabled),
            true,
          );
        } else {
          await page.getByRole("button", { name: "配置网页登录", exact: true }).click();
          assert.equal(
            await page
              .getByLabel(/^需要登录的来源/)
              .locator("option:checked")
              .textContent(),
            "受控来源",
          );
        }
        if (flow === "amazon-browser") {
          await page.getByLabel(/^导入方式/).selectOption("browser");
          const read = page.getByRole("button", { name: "从当前浏览器读取 Cookie", exact: true });
          await read.click();
          await page.getByText(/没有连接到浏览器助手/).waitFor();
          assert.equal(writes.length, 0);
          assert.equal(
            await page.getByRole("link", { name: "下载浏览器助手 1.0.6", exact: true }).count(),
            1,
          );
          await page.evaluate(() => {
            window.__ownedHelperGrant = false;
            window.__ownedHelperSilent = true;
            window.__ownedHelperOld = true;
            const nativeTimer = window.setTimeout.bind(window);
            window.setTimeout = (fn, ms, ...args) =>
              nativeTimer(fn, ms === 15000 ? 30 : ms, ...args);
            window.addEventListener("message", (event) => {
              const r = event.data;
              if (r?.type !== "SCOUTOPS_BROWSER_BRIDGE_REQUEST") return;
              const ping = r.action === "bridge.ping";
              if (ping)
                window.dispatchEvent(
                  new MessageEvent("message", {
                    source: window,
                    origin: "https://untrusted.example",
                    data: {
                      type: "SCOUTOPS_BROWSER_BRIDGE_RESULT",
                      request_id: r.request_id,
                      ok: true,
                      data: {
                        protocol: 1,
                        version: "1.0.6",
                        cookie_permission_flow: "extension_popup",
                      },
                    },
                  }),
                );
              if (!ping && window.__ownedHelperSilent) return;
              const granted = window.__ownedHelperGrant;
              window.postMessage(
                {
                  type: "SCOUTOPS_BROWSER_BRIDGE_RESULT",
                  request_id: r.request_id,
                  ok: ping || granted,
                  data: ping
                    ? {
                        protocol: 1,
                        version: window.__ownedHelperOld ? "1.0.2" : "1.0.6",
                        cookie_permission_flow: window.__ownedHelperOld
                          ? "extension_icon"
                          : "extension_popup",
                      }
                    : {
                        cookies: [
                          {
                            name: "owned",
                            value: "OWNED-NOT-A-REAL-COOKIE",
                            domain: ".amazon.com",
                            path: "/",
                          },
                        ],
                      },
                  error: !ping && !granted ? "browser_cookie_permission_required" : undefined,
                },
                location.origin,
              );
            });
          });
          await read.click();
          await page.getByText(/当前助手版本过旧/).waitFor();
          assert.equal(writes.length, 0);
          await page.evaluate(() => {
            window.__ownedHelperOld = false;
          });
          await read.click();
          await page.getByText(/助手已连接，但读取未在 15 秒内完成/).waitFor();
          assert.equal(writes.length, 0);
          await page.evaluate(() => {
            window.__ownedHelperSilent = false;
          });
          await read.click();
          await page.getByText(/助手已连接，但来源 Cookie 权限尚未完整授权/).waitFor();
          assert.equal(writes.length, 0);
          await page.evaluate(() => {
            window.__ownedHelperGrant = true;
          });
          await read.click();
          await page.getByText(/已读取 1 条 Cookie/).waitFor();
          assert.equal(
            (await page.locator("body").innerText()).includes("OWNED-NOT-A-REAL-COOKIE"),
            false,
          );
        } else {
          const picker = page.locator('.login-editor input[type="file"]');
          await picker.setInputFiles({
            name: "owned.json",
            mimeType: "application/json",
            buffer: Buffer.from("OWNED-NOT-A-REAL-CREDENTIAL"),
          });
        }
        await page
          .getByRole("button", {
            name: flow.startsWith("amazon-") ? "加密保存 Amazon Cookie" : "加密保存并启用",
            exact: true,
          })
          .click();
        await page.locator(".login-editor").waitFor({ state: "detached" });
        if (flow === "other-login") {
          assert.equal(writes.length, 1);
          assert.equal(writes[0].provider_id, "other-provider");
          assert.equal(profileWrites.length, 1);
          assert.equal(profileWrites[0].credential_asset_id, "cookie");
          assert.equal(profileWrites[0].provider_id, "other-provider");
          assert.equal(bindings.length, 0);
          assert.deepEqual(errors, []);
          return;
        }
        await page.getByText(/Amazon 登录 Cookie 已加密保存.*尚未绑定/).waitFor();
      }
      assert.equal(
        profileWrites.length,
        0,
        "Amazon import must not create an unused generic profile",
      );
      assert.equal(bindings.length, 0, "saving is not activation");
      assert.equal(writes.length, 1);
      assert.equal(
        writes[0].kind,
        "cookie_bundle",
        "wire value must remain internal enum, not localized display text",
      );
      assert.equal(writes[0].provider_id, provider);
      await page.locator(".amazon-session-control select").selectOption("cookie");
      await page.getByRole("button", { name: "切换采集会话", exact: true }).click();
      assert.equal(bindings.length, 0);
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "确认切换", exact: true })
        .click();
      await page.getByText(/当前：\s*管理员登录 Cookie/).waitFor();
      assert.deepEqual(bindings, [
        { asset_id: "cookie", expected_asset_version: 1, expected_profile_version: 1 },
      ]);
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      if (server) {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
    }
  });
}
