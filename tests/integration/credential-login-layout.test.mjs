import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { createServer } from "node:http";
import { build } from "esbuild";
import { parse, compileScript } from "@vue/compiler-sfc";
import { chromium } from "playwright";

test("login dialog loads real CSS: actions never collapse or overlap at desktop/mobile/short heights", async () => {
  let server, browser;
  const writes = [],
    errors = [];
  try {
    const bundle = await build({
      stdin: {
        contents:
          "import './apps/web/src/styles.css';import './apps/web/src/design/tokens.css';import './apps/web/src/accessibility.css';import './apps/web/src/responsive-baselines.css';import './apps/web/src/commerce-workspace.css';import {createApp} from 'vue';import C from './apps/web/src/components/CredentialAssetCenter.vue';document.documentElement.dataset.design='commerce';createApp(C,{apiBaseUrl:location.origin+'/api/v1',simplified:true}).mount('#app')",
        resolveDir: resolve("."),
        loader: "ts",
      },
      bundle: true,
      write: false,
      outfile: "app.js",
      format: "esm",
      platform: "browser",
      logLevel: "silent",
      plugins: [
        {
          name: "actual-login",
          setup(b) {
            b.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
              const { descriptor } = parse(await readFile(path, "utf8"), { filename: path });
              return {
                contents: compileScript(descriptor, { id: "login-layout", inlineTemplate: true })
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
      const f = bundle.outputFiles.find((f) =>
        f.path.endsWith(req.url === "/app.css" ? "app.css" : "app.js"),
      );
      if (["/app.js", "/app.css"].includes(req.url)) {
        res.setHeader(
          "content-type",
          req.url.endsWith("css") ? "text/css" : "application/javascript",
        );
        res.end(f.text);
      } else {
        res.setHeader("content-type", "text/html");
        res.end(
          '<meta name="scoutops-browser-bridge" content="v1"><link rel="stylesheet" href="/app.css"><div id="app"></div><script type="module" src="/app.js"></script>',
        );
      }
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/api/v1/**", async (route) => {
      const req = route.request();
      if (req.method() !== "GET") writes.push(req.method());
      const path = new URL(req.url()).pathname;
      const data = path.endsWith("credential-provider-options")
        ? [
            {
              id: "amazon",
              code: "amazon_product",
              name: "Amazon 商品页面",
              target_url: "https://www.amazon.com/s?fixture=1",
              access_mode: "public_page",
            },
          ]
        : path.endsWith("amazon-session")
          ? {
              profile_id: "profile",
              profile_version: 1,
              provider_id: "amazon",
              asset_id: "original",
              asset_name: "原匿名档案",
              asset_version: 1,
              mode: "anonymous",
              available: true,
            }
          : [];
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data, request_id: "layout-fixture", trace_id: "layout-fixture" }),
      });
    });
    await page.goto("http://127.0.0.1:" + server.address().port);
    await page.getByRole("button", { name: "配置 Amazon 登录 Cookie", exact: true }).click();
    await page.getByLabel(/^导入方式/).selectOption("browser");
    for (const [width, height] of [
      [1280, 900],
      [1024, 600],
      [768, 650],
      [390, 600],
      [320, 568],
    ]) {
      await page.setViewportSize({ width, height });
      const dialog = page.getByRole("dialog");
      const read = page.getByRole("button", { name: "从当前浏览器读取 Cookie", exact: true });
      await read.scrollIntoViewIfNeeded();
      const metrics = await page.evaluate(() => {
        const form = document.querySelector(".login-editor"),
          read = [...form.querySelectorAll("button")].find((b) =>
            b.textContent.includes("从当前浏览器读取 Cookie"),
          ),
          open = [...form.querySelectorAll("button")].find((b) => b.textContent.includes("页面 ↗")),
          r = read.getBoundingClientRect(),
          o = open.getBoundingClientRect(),
          f = form.getBoundingClientRect();
        return {
          buttonWidth: r.width,
          buttonHeight: r.height,
          buttonBackground: getComputedStyle(read).backgroundColor,
          overlap: r.left < o.right && r.right > o.left && r.top < o.bottom && r.bottom > o.top,
          formHorizontalOverflow: form.scrollWidth > form.clientWidth + 1,
          viewportHorizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          insideViewport:
            f.left >= 0 && f.right <= innerWidth + 1 && f.top >= 0 && f.bottom <= innerHeight + 1,
        };
      });
      assert.ok(metrics.buttonWidth >= 180, JSON.stringify({ width, height, ...metrics }));
      assert.ok(metrics.buttonHeight >= 40);
      assert.notEqual(metrics.buttonBackground, "rgba(0, 0, 0, 0)");
      assert.equal(metrics.overlap, false);
      assert.equal(metrics.formHorizontalOverflow, false);
      assert.equal(metrics.viewportHorizontalOverflow, false);
      assert.equal(metrics.insideViewport, true);
      const footer = page.locator(".login-editor > footer");
      const fb = await footer.boundingBox();
      assert.ok(fb.y >= 0 && fb.y + fb.height <= height + 1, "save footer stays in viewport");
      assert.equal(
        await page
          .locator("dialog[open] [data-scoutops-cookie-target]")
          .getAttribute("data-scoutops-cookie-target"),
        "https://www.amazon.com/s?fixture=1",
      );
      await page.getByLabel(/^导入方式/).selectOption("cookie_file");
      assert.equal(await read.count(), 0);
      assert.equal(await page.locator("dialog[open] [data-scoutops-cookie-target]").count(), 0);
      await page.getByLabel(/^导入方式/).selectOption("browser");
      if (process.env.SCOUTOPS_LOGIN_SCREENSHOT_DIR) {
        await mkdir(process.env.SCOUTOPS_LOGIN_SCREENSHOT_DIR, { recursive: true });
        await page.screenshot({
          path: join(process.env.SCOUTOPS_LOGIN_SCREENSHOT_DIR, `login-${width}.png`),
        });
      }
      assert.equal(await dialog.count(), 1);
    }
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await page.getByRole("dialog").count(), 0);
  } finally {
    await browser?.close();
    if (server) await new Promise((r) => server.close(r));
  }
});
