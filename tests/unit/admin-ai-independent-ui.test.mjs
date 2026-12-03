import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { chromium } from "@playwright/test";

const build = `import runpy,pathlib,json,base64,io,tarfile
r=pathlib.Path.cwd();m=runpy.run_path(str(r/'scripts/baota-admin-ai-release.py'))
original=b'<html><head></head><body><div id="app">original page retained</div><script type="module" src="/assets/legacy-12345678.js"></script></body></html>'
b=m['build_frontend'](r,original,{'assets/legacy-12345678.js':b'window.legacyLoaded=true;'})
s=runpy.run_path(str(r/'scripts/baota-account-static-release.py'));s['read_bundle'](b)
with tarfile.open(fileobj=io.BytesIO(b)) as t: files={p.name:base64.b64encode(t.extractfile(p).read()).decode() for p in t}
print('SCOUTOPS_UI_FILES='+json.dumps(files))`;
const output = execFileSync("python", ["-B", "-c", build], {
  encoding: "utf8",
  maxBuffer: 4 * 1024 * 1024,
});
const encoded = JSON.parse(
  output
    .split(/\r?\n/u)
    .find((x) => x.startsWith("SCOUTOPS_UI_FILES="))
    .slice("SCOUTOPS_UI_FILES=".length),
);
const files = new Map(
  Object.entries(encoded).map(([name, body]) => [name, Buffer.from(body, "base64")]),
);
const settingsPage = [...files.keys()].find((name) =>
  /^assets\/admin-ai-settings-.+\.html$/u.test(name),
);

test("actual independent Vue bundle preserves old page and isolates administrator configuration", async (t) => {
  const server = createServer((request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    const body = files.get(path === "/" ? "index.html" : path.slice(1));
    if (!body) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.setHeader(
      "content-type",
      path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html",
    );
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const width of [1440, 390])
    await t.test(`admin visible link and real save flow at width ${width}`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      try {
        const page = await context.newPage();
        await page.route("**/api/v1/me/navigation?**", (route) =>
          route.fulfill({ json: { data: { platform_capabilities: ["platform:superadmin"] } } }),
        );
        let writes = 0;
        await page.route("**/api/v1/platform/ai-provider-settings", (route) => {
          assert.equal(route.request().method(), "GET");
          return route.fulfill({
            json: {
              data: {
                provider: "fixture provider",
                baseUrl: "https://models.example.cn/v1",
                model: "selected-model",
                timeoutMs: 30000,
                version: writes,
                source: writes ? "administrator" : "environment",
                keyConfigured: true,
                updatedAt: null,
              },
            },
          });
        });
        await page.route("**/api/v1/platform/ai-provider-settings/configurations", (route) => {
          let configuration;
          if (route.request().method() === "POST") {
            writes++;
            const body = route.request().postDataJSON();
            assert.equal(body.model, "selected-model");
            configuration = { id: "fixture-config", ...body, keyConfigured: true, active: false };
            delete configuration.apiKey;
          }
          return route.fulfill({
            json: {
              data: {
                ...(configuration ? { id: configuration.id } : {}),
                revision: writes,
                activeConfigurationId: null,
                configurations: configuration ? [configuration] : [],
              },
            },
          });
        });
        await page.goto(base);
        await page.getByRole("link", { name: "AI 服务配置", exact: true }).waitFor();
        assert.equal(await page.locator("#app").textContent(), "original page retained");
        assert.equal(await page.evaluate(() => window.legacyLoaded), true);
        await page.getByRole("link", { name: "AI 服务配置", exact: true }).click();
        await page.getByRole("heading", { name: "管理员 AI 设置", exact: true }).waitFor();
        assert.ok(page.url().endsWith(settingsPage));
        await page.getByLabel("配置名称", { exact: true }).fill("Fixture configuration");
        await page.getByLabel("手动填写模型 ID", { exact: true }).check();
        await page.getByLabel("我已确认该服务").check();
        await page.getByRole("button", { name: "保存模型配置", exact: true }).click();
        await page.getByRole("status").filter({ hasText: "模型配置已保存" }).waitFor();
        assert.equal(writes, 1);
        assert.equal(await page.getByLabel("API 密钥", { exact: true }).inputValue(), "");
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          true,
        );
      } finally {
        await context.close();
      }
    });
  await t.test("ordinary account cannot see launcher or mount settings form", async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      let protectedReads = 0;
      await page.route("**/api/v1/me/navigation?**", (route) =>
        route.fulfill({ json: { data: { platform_capabilities: [] } } }),
      );
      await page.route("**/api/v1/platform/ai-provider-settings", (route) => {
        protectedReads++;
        return route.fulfill({ status: 403, json: {} });
      });
      await page.goto(base);
      await page.waitForLoadState("networkidle");
      assert.equal(await page.getByRole("link", { name: "AI 服务配置", exact: true }).count(), 0);
      await page.goto(base + "/" + settingsPage);
      await page.getByRole("alert").filter({ hasText: "超级管理员" }).waitFor();
      assert.equal(
        await page.getByRole("button", { name: "保存模型配置", exact: true }).count(),
        0,
      );
      assert.equal(protectedReads, 0);
    } finally {
      await context.close();
    }
  });
});
