import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { chromium } from "@playwright/test";
import { securityReviewFixtures } from "../../scripts/lib/security-review-fixtures.mjs";
import { openReviewFixtures } from "../../scripts/lib/open-review-fixtures.mjs";
import { statusReviewFixtures } from "../../scripts/lib/status-review-fixtures.mjs";
import { logReviewFixtures } from "../../scripts/lib/log-review-fixtures.mjs";
const dist = resolve(process.env.ADMIN_UI_DIST || "apps/web/dist-ai-native");
const preview = process.env.ADMIN_UI_PREVIEW;
const catalog = JSON.parse(await readFile("config/route-catalog.json", "utf8"));
const entries = catalog.routes.filter((r) => r.shell === "platform_admin");
const envelope = (data) => ({
  data,
  request_id: "admin-ui-local-fixture",
  trace_id: "admin-ui-local-fixture",
});
const profiles = [
  {
    id: "local-example",
    name: "本地示例配置",
    provider: "示例供应商",
    baseUrl: "https://example.invalid/v1",
    model: "example-model",
    timeoutMs: 30000,
    keyConfigured: true,
    active: true,
  },
];
async function fixture(
  page,
  { status = 503, theme = "deep-ocean", empty = false, responses = {} } = {},
) {
  await page.addInitScript((theme) => localStorage.setItem("scoutops:ui-theme", theme), theme);
  let writes = 0;
  await page.route("**/api/**", async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname;
    if (request.method() !== "GET") {
      writes++;
      return route.fulfill({
        status: 503,
        json: { error: { code: "fixture_write_forbidden", message: "禁止写入" } },
      });
    }
    let data;
    if (path === "/api/v1/auth/session-status")
      data = { authenticated: true, account_rehearsal: true };
    else if (path === "/api/v1/me/navigation")
      data = {
        shell: "platform_admin",
        roles: [],
        capabilities: [],
        platform_roles: ["platform_super_admin"],
        platform_capabilities: [
          "platform:superadmin",
          "platform:operate",
          "platform:secure",
          "audit:read",
          "platform_token:manage",
        ],
        guard_reason: "navigation_platform_admin_allowed",
        account_rehearsal: true,
        organization_id: null,
        workspace_id: null,
      };
    else if (path === "/api/v1/me/ui-preferences")
      data = { theme, density: "comfortable", motion_enabled: false, version: 1 };
    else if (Object.hasOwn(responses, path)) data = responses[path];
    else if (status === 200 && path.endsWith("/ai-provider-settings/configurations"))
      data = {
        revision: 1,
        activeConfigurationId: empty ? null : profiles[0].id,
        configurations: empty ? [] : profiles,
      };
    else if (status === 200 && path.endsWith("/ai-provider-settings"))
      data = { ...profiles[0], version: 1, source: "administrator", updatedAt: null };
    else
      return route.fulfill({
        status: status === 200 ? 503 : status,
        json: {
          error: {
            code: status === 403 ? "permission_denied" : "platform_dependency_unavailable",
            message: status === 403 ? "本地权限拒绝样本" : "本地读取失败样本",
          },
          request_id: "fixture",
          trace_id: "fixture",
        },
      });
    return route.fulfill({ json: envelope(data) });
  });
  return () => writes;
}
async function openBrowser(t) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const publicFile = ["/midou-logo.jpg", "/favicon.svg"].includes(url.pathname);
    const name =
      publicFile || url.pathname.startsWith("/assets/") ? url.pathname.slice(1) : "index.html";
    const file = publicFile ? resolve("apps/web/public", name) : resolve(dist, name);
    if (!publicFile && !file.startsWith(dist + sep)) {
      res.writeHead(400);
      res.end();
      return;
    }
    try {
      const body = await readFile(file);
      const ext = name.split(".").pop();
      res.setHeader(
        "content-type",
        { js: "text/javascript", css: "text/css", svg: "image/svg+xml", jpg: "image/jpeg" }[ext] ||
          "text/html",
      );
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({ headless: true });
  t.after(async () => {
    await browser.close();
    await new Promise((r) => server.close(r));
  });
  return { browser, base: `http://127.0.0.1:${server.address().port}` };
}
async function geometry(page, label) {
  const measured = await page.evaluate(() => ({
    width: innerWidth,
    scroll: document.documentElement.scrollWidth,
    padding: parseFloat(getComputedStyle(document.querySelector(".role-content")).paddingLeft),
    headers: [
      ...document.querySelectorAll(
        ".platform-page-header,.security-hero,.admin-ai-workspace-heading",
      ),
    ].map((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right };
    }),
  }));
  assert.ok(
    measured.scroll <= measured.width + 1,
    `${label}: document overflow ${JSON.stringify(measured)}`,
  );
  assert.equal(
    measured.padding,
    measured.width <= 640 ? 12 : measured.width <= 1100 ? 16 : 24,
    `${label}: scoped spacing`,
  );
  for (const h of measured.headers)
    assert.ok(h.left >= -1 && h.right <= measured.width + 1, `${label}: header outside viewport`);
}
test("all 29 catalog routes preserve retirement and clean failure layouts at three widths", async (t) => {
  const { browser, base } = await openBrowser(t);
  for (const width of [1440, 1024, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
    try {
      const page = await ctx.newPage(),
        errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const writes = await fixture(page);
      for (const entry of entries) {
        await page.goto(
          base + entry.path.replace(":organizationId", "00000000-0000-4000-8000-000000000001"),
        );
        if (entry.path.startsWith("/platform-admin/organizations")) {
          await page.waitForFunction(() => !document.querySelector(".account-center"));
          continue;
        }
        await page
          .locator('main[data-shell="platform_admin"] .role-content > section')
          .first()
          .waitFor();
        await page.waitForTimeout(80);
        await geometry(page, `${width} ${entry.path}`);
        assert.ok((await page.locator(".role-content").innerText()).trim().length > 5, entry.path);
      }
      assert.deepEqual(errors, [], `${width}: Vue errors`);
      assert.equal(writes(), 0);
    } finally {
      await ctx.close();
    }
  }
});
test("all active route permission failures or manual instructions stay visible", async (t) => {
  const { browser, base } = await openBrowser(t),
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await ctx.newPage(),
      errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const writes = await fixture(page, { status: 403 });
    for (const e of entries.filter((r) => !r.path.startsWith("/platform-admin/organizations"))) {
      await page.goto(base + e.path);
      await page
        .locator('main[data-shell="platform_admin"] .role-content > section')
        .first()
        .waitFor();
      await page.waitForTimeout(60);
      await geometry(page, e.path);
      const text = await page.locator(".role-content").innerText();
      if (e.path === "/platform-admin/collection/browser-runtime") {
        assert.ok(text.includes("没有验证会话不代表采集已恢复"));
        assert.ok(text.includes("两条采集支路都通过"));
      } else
        assert.ok(
          /权限|不可|无法|失败|禁止|错误|重试|读取/.test(text),
          `${e.path}: failure not visible: ${text.slice(-1000)}`,
        );
    }
    assert.deepEqual(errors, []);
    assert.equal(writes(), 0);
  } finally {
    await ctx.close();
  }
});
test("title help supports hover, pin, Escape, touch, themes and narrow viewports", async (t) => {
  const { browser, base } = await openBrowser(t);
  for (const theme of ["deep-ocean", "aurora-purple", "cloud-white"])
    for (const width of [1440, 1024, 390]) {
      const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
      try {
        const page = await ctx.newPage(),
          writes = await fixture(page, { status: 200, theme });
        await page.goto(base + "/platform-admin/ai-settings");
        await page.getByLabel("配置名称", { exact: true }).waitFor({ timeout: 5000 });
        await geometry(page, `${theme} ${width} populated`);
        const help = page.getByRole("button", { name: "AI 模型配置说明", exact: true });
        await help.waitFor({ timeout: 2500 });
        const note = page.getByRole("note", { name: "AI 模型配置说明", exact: true });
        await help.hover();
        await note.waitFor();
        await page.mouse.move(1, 1);
        await note.waitFor({ state: "hidden" });
        await help.focus();
        await note.waitFor();
        await page.keyboard.press("Escape");
        await note.waitFor({ state: "hidden" });
        await page.keyboard.press("Enter");
        await note.waitFor();
        assert.equal(await help.getAttribute("aria-expanded"), "true");
        const box = await note.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width + 1);
        await page.mouse.click(1, 1);
        await note.waitFor({ state: "hidden" });
        await help.click();
        await note.waitFor();
        await help.click();
        await note.waitFor({ state: "hidden" });
        if (preview && theme === "deep-ocean" && width !== 1024) {
          await mkdir(preview, { recursive: true });
          await page.mouse.move(1, 1);
          await page.keyboard.press("Escape");
          await page.screenshot({
            path: resolve(preview, `admin-ai-${width}.png`),
            fullPage: true,
          });
        }
        assert.equal(writes(), 0);
      } finally {
        await ctx.close();
      }
    }
});
test("empty AI page and missing Popover API retain keyboard-accessible help", async (t) => {
  const { browser, base } = await openBrowser(t),
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await ctx.newPage(),
      writes = await fixture(page, { status: 200, empty: true });
    await page.addInitScript(() =>
      Object.defineProperty(HTMLElement.prototype, "showPopover", {
        value: undefined,
        configurable: true,
      }),
    );
    await page.goto(base + "/platform-admin/ai-settings");
    await page.getByLabel("配置名称", { exact: true }).waitFor({ timeout: 5000 });
    const summary = page.locator(".admin-ai-workspace-heading summary");
    await summary.focus();
    await page.keyboard.press("Enter");
    assert.equal(
      await page.locator(".admin-ai-workspace-heading details").getAttribute("open"),
      "",
    );
    await page.locator(".platform-help__fallback").first().waitFor();
    await geometry(page, "native details fallback");
    assert.equal(writes(), 0);
  } finally {
    await ctx.close();
  }
});

test("same input observes title explanation placement without any writes", async (t) => {
  const { browser, base } = await openBrowser(t);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const page = await ctx.newPage();
    const writes = await fixture(page, { status: 200 });
    await page.goto(base + "/platform-admin/ai-settings");
    await page.getByLabel("配置名称", { exact: true }).waitFor();
    const result = {
      title: await page.locator("#admin-ai-title").innerText(),
      title_help_count: await page.locator(".admin-ai-workspace-heading .platform-help").count(),
      inline_intro_visible: await page.locator(".admin-ai-workspace-heading > p").isVisible(),
      configuration_count: await page.locator(".ai-model-configurations > li").count(),
      writes: writes(),
    };
    assert.equal(result.title, "AI 服务配置");
    assert.equal(result.configuration_count, 1);
    assert.equal(result.writes, 0);
    console.log("ADMIN_UI_OBSERVED=" + JSON.stringify(result));
  } finally {
    await ctx.close();
  }
});

test("populated security, open-platform, status and log fixtures keep readable desktop/mobile layouts", async (t) => {
  const { browser, base } = await openBrowser(t);
  const sec = await securityReviewFixtures();
  const samples = [
    ["security", "/platform/security/operations", sec.snapshot("events"), ".security-grid"],
    ["open-platform", "/platform/open", (await openReviewFixtures()).fixture, ".open-platform"],
    [
      "status",
      "/platform/management",
      (await statusReviewFixtures()).fixture,
      ".platform-service-topology",
    ],
    [
      "logs",
      "/platform/management",
      (await logReviewFixtures()).fixture,
      ".platform-log-table-wrap",
    ],
  ];
  for (const width of [1440, 390])
    for (const [name, endpoint, data, content] of samples) {
      const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
      try {
        const page = await ctx.newPage(),
          errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        const writes = await fixture(page, { responses: { ["/api/v1" + endpoint]: data } });
        await page.goto(base + "/platform-admin/" + name);
        if (name === "status")
          await page.getByRole("button", { name: "依赖目录", exact: true }).click();
        await page.locator(content).first().waitFor();
        await page.waitForTimeout(120);
        await geometry(page, `${name} populated ${width}`);
        if (name === "security") {
          const rail = page.locator(".security-view-nav");
          const colors = await rail.locator("a").evaluateAll((nodes) =>
            nodes.map((n) => ({
              text: n.textContent.trim(),
              color: getComputedStyle(n).color,
              background: getComputedStyle(n.parentElement).backgroundColor,
            })),
          );
          for (const item of colors) {
            assert.ok(item.text.length > 0);
            const lum = (c) => {
              const v = c
                .match(/\d+(?:\.\d+)?/g)
                .slice(0, 3)
                .map(Number)
                .map((x) => x / 255)
                .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
              return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
            };
            const a = lum(item.color),
              b = lum(item.background);
            assert.ok(
              (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5,
              JSON.stringify(item),
            );
          }
          if (width > 640) {
            const height = await page
              .locator(".security-hero")
              .evaluate((n) => n.getBoundingClientRect().height);
            assert.ok(height <= 100, `security header unnecessarily tall: ${height}`);
          }
        }

        assert.ok(
          (await page.locator('.role-content :is(td,[role="cell"],.responsive-record)').count()) >
            0 || name === "status",
          name + " populated records",
        );
        assert.deepEqual(errors, [], name);
        assert.equal(writes(), 0);
        if (preview) {
          await mkdir(preview, { recursive: true });
          await page.screenshot({
            path: resolve(preview, `admin-${name}-${width}.png`),
            fullPage: true,
          });
        }
      } finally {
        await ctx.close();
      }
    }
});
