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
    await t.test(`normal menu, refresh, history and save width=${width}`, async () => {
      const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
      try {
        const page = await ctx.newPage();
        let writes = 0;
        let reads = 0;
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
            if (route.request().method() === "PUT") {
              writes++;
              assert.equal(route.request().postDataJSON().model, "fixture-new-model");
            } else reads++;
            return route.fulfill({
              json: {
                data: {
                  provider: "fixture provider",
                  baseUrl: "https://model.example.cn/v1",
                  model: writes ? "fixture-new-model" : "fixture-old-model",
                  timeoutMs: 30000,
                  version: writes,
                  source: writes ? "administrator" : "environment",
                  keyConfigured: true,
                  updatedAt: null,
                },
              },
            });
          },
        );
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
            .locator('.commerce-sidebar a[href="/platform-admin/ai-settings"][aria-current="page"]')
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
        await page.getByLabel("手动填写模型 ID", { exact: true }).check();
        await page.getByLabel("模型 ID", { exact: true }).fill("fixture-new-model");
        await page.getByLabel("我已确认该服务").check();
        await page.getByRole("button", { name: "保存并使用所选模型", exact: true }).click();
        await page.getByRole("status").filter({ hasText: "已保存并启用" }).waitFor();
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
    });
  await t.test("history switch, provider model dropdown and draft inference test", async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      let active = {
        provider: "supplier-b",
        baseUrl: "https://b.example.cn/v1",
        model: "b-model",
        timeoutMs: 30000,
        version: 2,
        source: "administrator",
        keyConfigured: true,
        updatedAt: null,
      };
      const previous = {
        ...active,
        provider: "supplier-a",
        baseUrl: "https://a.example.cn/v1",
        model: "a-model",
        version: 1,
      };
      let writes = 0,
        restores = 0,
        probes = 0,
        modelReads = 0;
      await page.route("**/api/**", (r) => r.fulfill({ json: { data: {} } }));
      await page.route("**/api/v1/me/navigation?**", (r) =>
        r.fulfill({ json: { data: navigation } }),
      );
      await page.route(
        (url) => url.pathname === "/api/v1/platform/ai-provider-settings",
        (r) => {
          if (r.request().method() === "PUT") {
            writes++;
            const b = r.request().postDataJSON();
            assert.equal(b.model, "selected-model");
            assert.equal(b.apiKey, "fixture-draft-key");
            active = {
              ...active,
              provider: b.provider,
              baseUrl: b.baseUrl,
              model: b.model,
              version: active.version + 1,
            };
          }
          return r.fulfill({ json: { data: active } });
        },
      );
      await page.route(
        (url) => url.pathname === "/api/v1/platform/ai-provider-settings/history",
        (r) => r.fulfill({ json: { data: [active, previous] } }),
      );
      await page.route(
        (url) => url.pathname === "/api/v1/platform/ai-provider-settings/models",
        (r) => {
          modelReads++;
          return r.fulfill({
            json: {
              data: {
                reachable: true,
                status: 200,
                elapsedMs: 5,
                models: [{ id: "selected-model" }, { id: "other-model" }],
                inferenceVerified: false,
              },
            },
          });
        },
      );
      await page.route(
        (url) => url.pathname === "/api/v1/platform/ai-provider-settings/test",
        (r) => {
          probes++;
          assert.equal(r.request().postDataJSON().model, "selected-model");
          assert.equal(r.request().postDataJSON().apiKey, "fixture-draft-key");
          return r.fulfill({
            json: {
              data: {
                reachable: true,
                status: 200,
                elapsedMs: 7,
                inferenceVerified: true,
                configurationSaved: false,
              },
            },
          });
        },
      );
      await page.route(
        (url) => url.pathname === "/api/v1/platform/ai-provider-settings/restore",
        (r) => {
          restores++;
          assert.equal(r.request().postDataJSON().version, 1);
          active = { ...previous, version: active.version + 1 };
          return r.fulfill({ json: { data: active } });
        },
      );
      await page.goto(base + "/platform-admin/ai-settings");
      await page.getByLabel("供应商名称").waitFor();
      await page.getByLabel("供应商名称").fill("draft supplier");
      await page.getByLabel("API 基础地址").fill("https://draft.example.cn/v1");
      await page.getByLabel("API 密钥", { exact: true }).fill("fixture-draft-key");
      await page.getByLabel("我已确认该服务").check();
      // Model discovery starts automatically after the confirmed address/key draft settles.
      await page.getByRole("combobox", { name: "模型 ID", exact: true }).waitFor();
      await page
        .getByRole("combobox", { name: "模型 ID", exact: true })
        .selectOption("selected-model");
      assert.equal(writes, 0);
      assert.equal(active.provider, "supplier-b");
      assert.equal(
        await page.getByLabel("API 密钥", { exact: true }).inputValue(),
        "fixture-draft-key",
      );
      await page.getByRole("button", { name: "测试所选模型", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "当前所选模型调用测试通过" }).waitFor();
      assert.equal(writes, 0);
      assert.equal(
        await page.getByLabel("API 密钥", { exact: true }).inputValue(),
        "fixture-draft-key",
      );
      await page.getByRole("button", { name: "保存并使用所选模型", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "已保存并启用" }).waitFor();
      assert.equal(writes, 1);
      assert.equal(await page.getByLabel("API 密钥", { exact: true }).inputValue(), "");
      await page.getByText("配置变更记录", { exact: false }).click();
      await page.getByLabel("历史配置", { exact: true }).selectOption("1");
      await page.getByLabel("我已确认该服务").check();
      await page.getByRole("button", { name: "高级：恢复此旧版本", exact: true }).click();
      await page.getByRole("status").filter({ hasText: "已切换到历史供应商" }).waitFor();
      assert.equal(await page.getByLabel("供应商名称").inputValue(), "supplier-a");
      assert.equal(restores, 1);
      assert.equal(probes, 1);
      assert.equal(modelReads, 1);
    } finally {
      await context.close();
    }
  });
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
