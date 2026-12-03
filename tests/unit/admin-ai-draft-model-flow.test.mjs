import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const dist = resolve(process.env.AI_DRAFT_UI_DIST || "apps/web/dist-ai-native");
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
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

test("native draft model selection and automatic discovery", async (t) => {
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
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await new Promise((done) => server.close(done));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function fixture(modelResponse) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const calls = { models: [], tests: [], writes: [], restores: 0, legacyChecks: 0 };
    let active = {
      provider: "saved supplier",
      baseUrl: "https://saved.example.cn/v1",
      model: "saved-model",
      timeoutMs: 30000,
      version: 7,
      source: "administrator",
      keyConfigured: true,
      updatedAt: null,
    };
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url());
      const respond = (data) => route.fulfill({ json: { data } });
      if (url.pathname === "/api/v1/me/navigation") return respond(navigation);
      if (url.pathname === "/api/v1/auth/session-status")
        return respond({ authenticated: true, account_rehearsal: true });
      if (url.pathname === "/api/v1/platform/ai-provider-settings") {
        if (route.request().method() === "PUT") {
          const body = route.request().postDataJSON();
          calls.writes.push(body);
          active = {
            ...active,
            provider: body.provider,
            baseUrl: body.baseUrl,
            model: body.model,
            version: active.version + 1,
          };
        }
        return respond(active);
      }
      if (url.pathname.endsWith("/ai-provider-settings/history")) return respond([active]);
      if (url.pathname.endsWith("/ai-provider-settings/check")) {
        calls.legacyChecks++;
        return respond({ reachable: false, status: 502, modelListed: false });
      }
      if (url.pathname.endsWith("/ai-provider-settings/models")) {
        const body = route.request().postDataJSON();
        calls.models.push(body);
        return respond(await modelResponse(body, calls.models.length));
      }
      if (url.pathname.endsWith("/ai-provider-settings/test")) {
        calls.tests.push(route.request().postDataJSON());
        return respond({ status: 200, elapsedMs: 3, inferenceVerified: true });
      }
      if (url.pathname.endsWith("/ai-provider-settings/restore")) {
        calls.restores++;
        return respond(active);
      }
      return respond({});
    });
    await page.goto(base + "/platform-admin/ai-settings");
    await page.getByLabel("API 密钥", { exact: true }).waitFor({ timeout: 5000 });
    return { context, page, calls, active: () => active };
  }
  const success = (ids) => ({
    reachable: true,
    status: 200,
    models: ids.map((id) => ({ id })),
    inferenceVerified: false,
  });
  async function enter(page, url = "https://draft.example.cn/v1", key = "fixture-draft-key") {
    await page.getByLabel("API 基础地址", { exact: false }).fill(url);
    await page.getByLabel("API 密钥", { exact: true }).fill(key);
  }

  await t.test(
    "typing current address/key automatically loads models and selecting one never uses history",
    async () => {
      const f = await fixture(() => success(["chosen-model", "not-used-model"]));
      try {
        await enter(f.page, "https://open.bigmodel.cn/api/paas/v4");
        await pause(800);
        assert.equal(
          f.calls.models.length,
          0,
          "no credential transmission before endpoint confirmation",
        );
        await f.page.getByLabel("我已确认该服务").check();
        await f.page
          .getByRole("combobox", { name: "模型 ID", exact: true })
          .selectOption("chosen-model", { timeout: 3000 });
        assert.equal(f.calls.models.length, 1);
        assert.equal(f.calls.models[0].baseUrl, "https://open.bigmodel.cn/api/paas/v4");
        assert.equal(f.calls.models[0].apiKey, "fixture-draft-key");
        assert.equal(f.calls.models[0].expectedVersion, 7);
        assert.equal(f.calls.legacyChecks, 0);
        assert.equal(f.calls.writes.length, 0);
        assert.equal(f.active().model, "saved-model");
        assert.equal(
          await f.page.evaluate(() =>
            [localStorage, sessionStorage].some((storage) =>
              Object.values(storage).some((value) => String(value).includes("fixture-draft-key")),
            ),
          ),
          false,
        );

        await f.page.getByRole("button", { name: "测试所选模型", exact: true }).click();
        await f.page
          .getByRole("status")
          .filter({ hasText: "当前所选模型调用测试通过" })
          .waitFor({ timeout: 2000 });
        assert.equal(f.calls.tests[0].model, "chosen-model");
        assert.equal(f.calls.tests[0].apiKey, "fixture-draft-key");
        assert.equal(
          await f.page.getByLabel("API 密钥", { exact: true }).inputValue(),
          "fixture-draft-key",
        );
        assert.equal(f.calls.writes.length, 0);
        await f.page.getByRole("button", { name: "保存并使用所选模型", exact: true }).click();
        await f.page.getByRole("status").filter({ hasText: "已保存并启用" }).waitFor();
        assert.equal(f.calls.writes.length, 1);
        assert.equal(f.calls.writes[0].model, "chosen-model");
        assert.equal(f.calls.restores, 0);
        assert.equal(f.active().model, "chosen-model");
        assert.equal(await f.page.getByLabel("API 密钥", { exact: true }).inputValue(), "");
        assert.equal(
          await f.page
            .getByRole("button", { name: "检查已保存接口与模型列表", exact: true })
            .count(),
          0,
        );
      } finally {
        await f.context.close();
      }
    },
  );

  await t.test(
    "HTTP502 belongs to current draft, does not retry, and changing endpoint requires new confirmation",
    async () => {
      const f = await fixture((body) =>
        body.baseUrl.includes("bad.example")
          ? { reachable: false, status: 502, models: [] }
          : success(["healthy-model"]),
      );
      try {
        await enter(f.page, "https://bad.example.cn/v1");
        await f.page.getByLabel("我已确认该服务").check();
        await f.page
          .getByRole("alert")
          .filter({ hasText: "当前输入的接口读取模型失败（HTTP 502）" })
          .waitFor({ timeout: 3000 });
        await pause(1000);
        assert.equal(f.calls.models.length, 1, "no automatic retry loop after provider failure");
        await enter(f.page, "https://healthy.example.cn/v1", "fixture-healthy-key");
        assert.equal(await f.page.getByLabel("我已确认该服务").isChecked(), false);
        assert.equal(await f.page.getByRole("alert").filter({ hasText: "HTTP 502" }).count(), 0);
        await pause(800);
        assert.equal(f.calls.models.length, 1);
        await f.page.getByLabel("我已确认该服务").check();
        await f.page
          .getByRole("combobox", { name: "模型 ID", exact: true })
          .selectOption("healthy-model", { timeout: 3000 });
        assert.equal(f.calls.models.length, 2);
        assert.equal(f.calls.models[1].apiKey, "fixture-healthy-key");
        assert.equal(f.calls.legacyChecks, 0);
        assert.equal(f.calls.writes.length, 0);
      } finally {
        await f.context.close();
      }
    },
  );

  await t.test(
    "edits stay enabled while loading; requests serialize and stale results cannot replace latest models",
    async () => {
      let release;
      const gate = new Promise((done) => {
        release = done;
      });
      let running = 0,
        maximum = 0;
      const f = await fixture(async (body, index) => {
        running++;
        maximum = Math.max(maximum, running);
        if (index === 1) await gate;
        running--;
        return success([body.apiKey === "fixture-new-key" ? "new-model" : "stale-model"]);
      });
      try {
        await enter(f.page);
        await f.page.getByLabel("我已确认该服务").check();
        await f.page
          .getByRole("status")
          .filter({ hasText: "正在读取当前输入接口" })
          .waitFor({ timeout: 3000 });
        assert.equal(await f.page.getByLabel("API 密钥", { exact: true }).isEnabled(), true);
        await f.page.getByLabel("API 密钥", { exact: true }).fill("fixture-new-key");
        await pause(900);
        assert.equal(f.calls.models.length, 1);
        release();
        await f.page
          .getByRole("combobox", { name: "模型 ID", exact: true })
          .selectOption("new-model", { timeout: 4000 });
        assert.equal(f.calls.models.length, 2);
        assert.equal(maximum, 1);
        assert.equal(
          await f.page.getByRole("option", { name: "stale-model", exact: true }).count(),
          0,
        );
        assert.equal(f.calls.writes.length, 0);
      } finally {
        release();
        await f.context.close();
      }
    },
  );

  await t.test(
    "a new endpoint never borrows the saved key and explicit no-key discovery is supported",
    async () => {
      const f = await fixture(() => success(["no-key-model"]));
      try {
        await enter(f.page, "https://no-key.example.cn/v1", "");
        await f.page.getByLabel("我已确认该服务").check();
        await pause(800);
        assert.equal(f.calls.models.length, 0);
        await f.page.getByLabel("此接口无需密钥，清除已有密钥", { exact: true }).check();
        await f.page
          .getByRole("combobox", { name: "模型 ID", exact: true })
          .selectOption("no-key-model", { timeout: 3000 });
        assert.equal(f.calls.models.length, 1);
        assert.equal(f.calls.models[0].apiKey, "");
        assert.equal(f.calls.models[0].clearApiKey, true);
        assert.equal(f.calls.writes.length, 0);
      } finally {
        await f.context.close();
      }
    },
  );

  await t.test(
    "leaving the page cancels pending discovery and never persists draft keys",
    async () => {
      const f = await fixture(() => success(["a-model"]));
      try {
        await enter(f.page);
        await f.page.getByLabel("我已确认该服务").check();
        await f.page.goto(base + "/platform-admin");
        await pause(800);
        assert.equal(f.calls.models.length, 0);
        assert.equal(f.calls.writes.length, 0);
        await f.page.goto(base + "/platform-admin/ai-settings");
        await f.page.getByLabel("API 密钥", { exact: true }).waitFor();
        assert.equal(await f.page.getByLabel("API 密钥", { exact: true }).inputValue(), "");
      } finally {
        await f.context.close();
      }
    },
  );
});
