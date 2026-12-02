import { test, expect } from "@playwright/test";
const navigation = {
  shell: "platform_admin",
  organization_id: null,
  workspace_id: null,
  roles: [],
  capabilities: [],
  platform_roles: ["platform_super_admin"],
  platform_capabilities: [
    "platform:superadmin",
    "platform:operate",
    "platform:secure",
    "key_rotation:manage",
  ],
  guard_reason: "navigation_platform_admin_allowed",
};
const initial = {
  provider: "原服务",
  baseUrl: "https://old.example.cn/v1",
  model: "old-model",
  timeoutMs: 30000,
  version: 0,
  source: "environment",
  keyConfigured: true,
  updatedAt: null,
};
test("admin config edits provider/model and reads masked save receipt without replay", async ({
  page,
}) => {
  let settings = { ...initial },
    writes = 0,
    probes = 0;
  await page.route("**/api/v1/me/navigation**", (route) =>
    route.fulfill({ json: { data: navigation } }),
  );
  await page.route("**/api/v1/platform/ai-provider-settings**", async (route) => {
    if (route.request().url().endsWith("/check")) {
      probes++;
      await route.fulfill({
        json: {
          data: { reachable: true, modelListed: true, status: 200, inferenceVerified: false },
        },
      });
      return;
    }
    if (route.request().method() === "PUT") {
      writes++;
      const body = route.request().postDataJSON();
      expect(body.expectedVersion).toBe(0);
      expect(body.apiKey).toBe("fixture-new-key");
      settings = {
        ...settings,
        provider: body.provider,
        baseUrl: body.baseUrl,
        model: body.model,
        timeoutMs: body.timeoutMs,
        source: "administrator",
        version: 1,
      };
    }
    await route.fulfill({ json: { data: settings } });
  });
  await page.goto("/platform-admin/credentials?section=ai");
  await expect(page.getByRole("heading", { name: "AI 服务配置" })).toBeVisible();
  await page.getByLabel("供应商名称").fill("新供应商");
  await page.getByLabel("模型 ID", { exact: true }).fill("new-model");
  await page.getByLabel("API 基础地址").fill("https://new.example.cn/v1");
  await page.getByLabel("API 密钥", { exact: true }).fill("fixture-new-key");
  await page.getByLabel("我已确认该服务").check();
  await page.getByRole("button", { name: "保存并启用" }).click();
  await expect(page.getByRole("status")).toContainText("已保存并启用");
  await expect(page.getByLabel("API 密钥", { exact: true })).toHaveValue("");
  await expect(page.locator(".ai-provider-settings")).toContainText("新供应商 · new-model");
  await page.getByRole("button", { name: "检查已保存接口与模型列表" }).click();
  await expect(page.getByRole("status")).toContainText("尚未验证推理");
  expect(writes).toBe(1);
  expect(probes).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});
test("conflict prevents repeat writes and requires authoritative reread", async ({ page }) => {
  let writes = 0;
  await page.route("**/api/v1/me/navigation**", (route) =>
    route.fulfill({ json: { data: navigation } }),
  );
  await page.route("**/api/v1/platform/ai-provider-settings", (route) => {
    if (route.request().method() === "PUT") {
      writes++;
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: "ai_settings_version_conflict",
            message: "配置已被其他管理员更新，未覆盖。",
            action_hint: "重新读取配置。",
          },
        },
      });
    }
    return route.fulfill({ json: { data: initial } });
  });
  await page.goto("/platform-admin/credentials?section=ai");
  await page.getByLabel("我已确认该服务").check();
  await page.getByRole("button", { name: "保存并启用" }).click();
  await expect(page.getByRole("alert")).toContainText("未覆盖");
  await expect(page.getByRole("button", { name: "保存并启用" })).toBeDisabled();
  expect(writes).toBe(1);
  await page.getByRole("button", { name: "重新读取配置" }).click();
  await expect(page.getByLabel("供应商名称")).toBeEnabled();
});
