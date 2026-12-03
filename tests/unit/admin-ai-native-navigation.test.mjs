import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const dist = resolve("apps/web/dist-ai-native");
const navigation = {
  shell: "platform_admin",
  roles: [],
  capabilities: [],
  platform_roles: ["platform_super_admin"],
  platform_capabilities: ["platform:superadmin", "platform:operate", "platform:secure"],
  guard_reason: "navigation_platform_admin_allowed",
  account_rehearsal: true,
  organization_id: null,
  workspace_id: null,
};
test("native AI navigation uses the real built Vue router and shell", async (t) => {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const name = url.pathname.startsWith("/assets/") ? url.pathname.slice(1) : "index.html";
    if (name.includes("..")) {
      res.writeHead(400);
      res.end();
      return;
    }
    try {
      const body = await readFile(resolve(dist, name));
      res.setHeader(
        "content-type",
        name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html",
      );
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const width of [1440, 390])
    await t.test(
      `normal menu, refresh, browser navigation and configuration save width=${width}`,
      async () => {
        const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
        try {
          const page = await ctx.newPage();
          let writes = 0;
          let reads = 0;
          let savedProfile = null;
          await page.route("**/api/**", (route) =>
            route.fulfill({
              status: 503,
              json: {
                error: {
                  code: "fixture_unrelated_read",
                  message: "fixture unrelated API unavailable",
                  action_hint: "",
                },
              },
            }),
          );
          await page.route("**/api/v1/auth/session-status", (route) =>
            route.fulfill({ json: { data: { authenticated: true, account_rehearsal: true } } }),
          );
          await page.route("**/api/v1/me/navigation?**", (route) =>
            route.fulfill({ json: { data: navigation } }),
          );
          await page.route(
            (url) => url.pathname === "/api/v1/platform/ai-provider-settings",
            (route) => {
              assert.equal(route.request().method(), "GET");
              reads++;
              return route.fulfill({
                json: {
                  data: {
                    provider: "fixture provider",
                    baseUrl: "https://model.example.cn/v1",
                    model: "fixture-old-model",
                    timeoutMs: 30000,
                    version: 0,
                    source: "environment",
                    keyConfigured: true,
                    updatedAt: null,
                  },
                },
              });
            },
          );
          await page.route("**/api/v1/platform/ai-provider-settings/configurations", (route) => {
            if (route.request().method() === "POST") {
              writes++;
              const body = route.request().postDataJSON();
              assert.equal(body.model, "fixture-new-model");
              savedProfile = {
                id: "fixture-config",
                name: body.name,
                provider: body.provider,
                baseUrl: body.baseUrl,
                model: body.model,
                timeoutMs: body.timeoutMs,
                keyConfigured: true,
                active: false,
              };
            }
            return route.fulfill({
              json: {
                data: {
                  ...(savedProfile ? { id: savedProfile.id } : {}),
                  revision: writes,
                  activeConfigurationId: null,
                  configurations: savedProfile ? [savedProfile] : [],
                },
              },
            });
          });
          await page.goto(base + "/platform-admin");
          if (width === 390) {
            await page.getByRole("button", { name: "打开导航菜单", exact: true }).click();
            await page
              .getByRole("dialog", { name: "工作台导航" })
              .getByText("治理与安全", { exact: true })
              .click();
          }
          const link = page.locator('a[href="/platform-admin/ai-settings"]:visible').first();
          await link.waitFor();
          await link.click();
          await page.getByRole("heading", { level: 1, name: "AI 服务配置", exact: true }).waitFor();
          await page.getByLabel("模型 ID", { exact: true }).waitFor();
          assert.equal(new URL(page.url()).pathname, "/platform-admin/ai-settings");
          assert.equal(await page.locator("#scoutops-admin-ai-root").count(), 0);
          assert.ok(
            await page.evaluate(
              () =>
                document.getElementById("app").getBoundingClientRect().width >=
                document.documentElement.clientWidth - 2,
            ),
            "scoped checkbox styles must not constrain the app root",
          );
          const checkbox = await page.getByLabel("我已确认该服务").boundingBox();
          assert.ok(
            checkbox.width <= 24 && checkbox.height <= 24,
            "shared shell must not enlarge native checkbox",
          );
          assert.ok(
            (await page.getByRole("navigation", { name: "面包屑" }).textContent()).includes(
              "AI 服务配置",
            ),
          );
          assert.equal(
            await page
              .locator(
                '.commerce-sidebar a[href="/platform-admin/ai-settings"][aria-current="page"]',
              )
              .count(),
            1,
          );
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
            true,
          );
          await page.reload();
          await page.getByLabel("模型 ID", { exact: true }).waitFor();
          assert.equal(new URL(page.url()).pathname, "/platform-admin/ai-settings");
          await page.getByLabel("配置名称", { exact: true }).fill("Fixture configuration");
          await page.getByLabel("手动填写模型 ID", { exact: true }).check();
          await page.getByLabel("模型 ID", { exact: true }).fill("fixture-new-model");
          await page.getByLabel("我已确认该服务").check();
          await page.getByRole("button", { name: "保存模型配置", exact: true }).click();
          await page.getByRole("status").filter({ hasText: "模型配置已保存" }).waitFor();
          assert.equal(writes, 1);
          assert.equal(await page.getByLabel("API 密钥", { exact: true }).inputValue(), "");
          await page.goBack();
          assert.equal(new URL(page.url()).pathname, "/platform-admin");
          await page.goForward();
          await page.getByRole("heading", { level: 1, name: "AI 服务配置", exact: true }).waitFor();
          assert.ok(reads >= 2);
          await page.goto(base + "/platform-admin/credentials?section=ai");
          await page.getByRole("heading", { level: 1, name: "AI 服务配置", exact: true }).waitFor();
          assert.equal(new URL(page.url()).pathname, "/platform-admin/ai-settings");
        } finally {
          await ctx.close();
        }
      },
    );
  await t.test(
    "non-superadmin has no menu entry and cannot mount the form via direct route",
    async () => {
      const ctx = await browser.newContext();
      try {
        const page = await ctx.newPage();
        let reads = 0;
        await page.route("**/api/**", (route) => route.fulfill({ json: { data: {} } }));
        await page.route("**/api/v1/me/navigation?**", (route) =>
          route.fulfill({
            json: {
              data: {
                ...navigation,
                platform_roles: ["platform_operations_admin"],
                platform_capabilities: ["platform:operate"],
              },
            },
          }),
        );
        await page.route(
          (url) => url.pathname === "/api/v1/platform/ai-provider-settings",
          (route) => {
            reads++;
            return route.fulfill({ status: 403, json: { error: { code: "forbidden" } } });
          },
        );
        await page.goto(base + "/platform-admin/ai-settings");
        await page.locator(".commerce-sidebar").waitFor();
        assert.equal(
          await page.locator('.commerce-sidebar a[href="/platform-admin/ai-settings"]').count(),
          0,
        );
        assert.equal(await page.getByLabel("API 密钥", { exact: true }).count(), 0);
        assert.equal(reads, 0);
      } finally {
        await ctx.close();
      }
    },
  );
});
