import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { chromium } from "@playwright/test";

const dist = resolve(process.env.AI_LAYOUT_DIST || "apps/web/dist-ai-native");
const screenshots = process.env.AI_LAYOUT_SCREENSHOTS;
const label = process.env.AI_LAYOUT_LABEL || "candidate";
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
const profiles = [
  {
    id: "daily",
    name: "日常分析",
    provider: "示例供应商 A",
    baseUrl: "https://model-a.example.cn/v1",
    model: "model-daily",
    timeoutMs: 30000,
    keyConfigured: true,
    active: true,
  },
  {
    id: "backup",
    name: "备用方案",
    provider: "示例供应商 B",
    baseUrl: "https://model-b.example.cn/" + "compatible-inference-".repeat(8),
    model: "model-backup-" + "long-model-name-".repeat(5),
    timeoutMs: 30000,
    keyConfigured: true,
    active: false,
  },
];
function ratio(a, b) {
  const luminance = (c) => {
    const v = c
      .match(/\d+(?:\.\d+)?/g)
      .slice(0, 3)
      .map((x) => Number(x) / 255)
      .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return v[0] * 0.2126 + v[1] * 0.7152 + v[2] * 0.0722;
  };
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
test("UI redesign leaves provider requests, consent, saving and activation logic unchanged", async () => {
  const parent = execFileSync(
    "git",
    [
      "show",
      "a2d607ed652091d04871f5111c1fb91de8b5339d:apps/web/src/components/AiProviderSettings.vue",
    ],
    { encoding: "utf8" },
  );
  const candidate = await readFile("apps/web/src/components/AiProviderSettings.vue", "utf8");
  const parse = (s) =>
    ts.createSourceFile(
      "component.ts",
      s.slice(s.indexOf(">") + 1, s.indexOf("</script>")),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
  const normalize = (s) => s.replace(/\s+/gu, "");
  const functions = (s) =>
    new Map(
      parse(s)
        .statements.filter(ts.isFunctionDeclaration)
        .map((n) => [n.name?.text, n]),
    );
  const before = functions(parent),
    after = functions(candidate);
  for (const name of [
    "save",
    "useConfiguration",
    "load",
    "loadModels",
    "scheduleModels",
    "cancelModelLoad",
    "explain",
  ])
    assert.equal(
      normalize(after.get(name).getText()),
      normalize(before.get(name).getText()),
      name + " transport/save semantics must not change",
    );
  assert.equal(
    normalize(
      after
        .get("editConfiguration")
        .getText()
        .replace("void nextTick(() => configurationNameInput.value?.focus());", ""),
    ),
    normalize(before.get("editConfiguration").getText()),
  );
  const calls = (n) => {
    const found = [];
    const visit = (x) => {
      if (ts.isCallExpression(x) && x.expression.getText() === "request")
        found.push(x.arguments.map((a) => normalize(a.getText())));
      ts.forEachChild(x, visit);
    };
    visit(n);
    return found;
  };
  assert.deepEqual(
    calls(after.get("testModel")),
    calls(before.get("testModel")),
    "new test diagnostics may change feedback, never its endpoint, method, consent or payload",
  );
});

test("AI settings layout uses the actual native Vue shell with scoped responsive controls", async (t) => {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const stable = ["/midou-logo.jpg", "/favicon.svg"].includes(url.pathname);
    const name =
      stable || url.pathname.startsWith("/assets/") ? url.pathname.slice(1) : "index.html";
    const file = stable ? resolve("apps/web/public", name) : resolve(dist, name);
    if (!stable && !file.startsWith(dist + sep)) {
      res.writeHead(400);
      res.end();
      return;
    }
    try {
      const body = await readFile(file);
      res.setHeader(
        "content-type",
        name.endsWith(".js")
          ? "text/javascript"
          : name.endsWith(".css")
            ? "text/css"
            : name.endsWith(".jpg")
              ? "image/jpeg"
              : name.endsWith(".svg")
                ? "image/svg+xml"
                : "text/html",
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
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const cases = [
    ...[1440, 1280, 1024, 768, 390, 320].map((width) => ({
      width,
      theme: "deep-ocean",
      empty: false,
    })),
    { width: 1440, theme: "aurora-purple", empty: false },
    { width: 1440, theme: "cloud-white", empty: false },
    { width: 1440, theme: "deep-ocean", empty: true },
    { width: 390, theme: "deep-ocean", empty: true },
  ];
  for (const item of cases)
    await t.test(
      `${item.width}px ${item.theme} ${item.empty ? "empty" : "populated"}`,
      async () => {
        const ctx = await browser.newContext({ viewport: { width: item.width, height: 1000 } });
        try {
          await ctx.addInitScript(
            (theme) => localStorage.setItem("scoutops:ui-theme", theme),
            item.theme,
          );
          const page = await ctx.newPage();
          const errors = [];
          page.on("pageerror", (e) => errors.push(e.message));
          let writes = 0;
          await page.route("**/api/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            if (route.request().method() !== "GET") {
              writes++;
              return route.fulfill({
                status: 503,
                json: { error: { code: "fixture_no_write", message: "not a live endpoint" } },
              });
            }
            const data =
              path === "/api/v1/me/navigation"
                ? navigation
                : path === "/api/v1/auth/session-status"
                  ? { authenticated: true, account_rehearsal: true }
                  : path === "/api/v1/platform/ai-provider-settings/configurations"
                    ? {
                        revision: 2,
                        activeConfigurationId: item.empty ? null : "daily",
                        configurations: item.empty ? [] : profiles,
                      }
                    : path === "/api/v1/platform/ai-provider-settings"
                      ? { ...profiles[0], version: 2, source: "administrator", updatedAt: null }
                      : {};
            return route.fulfill({ json: { data } });
          });
          await page.goto(`http://127.0.0.1:${server.address().port}/platform-admin/ai-settings`);
          await page.getByLabel("配置名称", { exact: true }).waitFor();
          await page.evaluate(() => document.fonts.ready);
          if (screenshots && item.theme === "deep-ocean" && [1440, 390].includes(item.width))
            await page.screenshot({
              path: resolve(
                screenshots,
                `${label}-${item.width}-${item.empty ? "empty" : "profiles"}.png`,
              ),
              fullPage: item.width > 640,
            });
          const geometry = await page.evaluate(() => {
            const box = (s) => {
              const el = document.querySelector(s);
              if (!el) return null;
              const b = el.getBoundingClientRect();
              return {
                x: b.x,
                y: b.y,
                width: b.width,
                height: b.height,
                right: b.right,
                bottom: b.bottom,
              };
            };
            const panel = document.querySelector(".ai-provider-settings");
            return {
              viewport: innerWidth,
              document: document.documentElement.scrollWidth,
              library: box(".ai-library"),
              editor: box(".ai-editor"),
              fields: [...panel.querySelectorAll('input:not([type="checkbox"]),select')]
                .filter((el) => el.getClientRects().length)
                .map((el) => ({
                  width: el.getBoundingClientRect().width,
                  height: el.getBoundingClientRect().height,
                })),
              checkbox: [...panel.querySelectorAll('input[type="checkbox"]')].map((el) => ({
                width: el.getBoundingClientRect().width,
                height: el.getBoundingClientRect().height,
              })),
              primary: [...panel.querySelectorAll("button.ai-button-primary")].map((el) => ({
                foreground: getComputedStyle(el).color,
                background: getComputedStyle(el).backgroundColor,
                disabled: el.disabled,
              })),
              rootWidth: document.querySelector("#app").getBoundingClientRect().width,
            };
          });
          assert.ok(
            geometry.library && geometry.editor,
            "separate configuration library and editor panels must exist",
          );
          assert.ok(geometry.document <= geometry.viewport + 1, JSON.stringify(geometry));
          assert.ok(
            geometry.rootWidth >= geometry.viewport - 2,
            "checkbox scope must never shrink #app",
          );
          if (item.width > 1100)
            assert.ok(
              geometry.library.right + 12 <= geometry.editor.x,
              "desktop library must be beside, not above, editor",
            );
          else
            assert.ok(
              geometry.library.bottom + 12 <= geometry.editor.y,
              "narrow layout must stack without overlap",
            );
          for (const field of geometry.fields) {
            assert.ok(field.width > 100);
            assert.ok(field.height >= 43);
          }
          for (const box of geometry.checkbox) {
            assert.ok(box.width >= 16 && box.width <= 22);
            assert.ok(box.height >= 16 && box.height <= 22);
          }
          for (const color of geometry.primary.filter((x) => !x.disabled))
            assert.ok(ratio(color.foreground, color.background) >= 4.5, JSON.stringify(color));
          for (const name of ["连接与凭证", "选择与测试模型", "保存这套配置"])
            assert.equal(await page.getByRole("heading", { name, exact: true }).count(), 1);
          assert.equal(
            await page.getByRole("button", { name: "新增模型配置", exact: true }).count(),
            1,
          );
          assert.equal(await page.getByText("配置历史与切换", { exact: false }).count(), 0);
          await page.getByLabel("配置名称", { exact: true }).focus();
          await page.keyboard.press("Tab");
          assert.equal(
            await page
              .getByLabel("供应商名称", { exact: true })
              .evaluate((el) => el === document.activeElement),
            true,
          );
          assert.equal(writes, 0, "layout/reading must never save, test or switch implicitly");
          assert.deepEqual(errors, []);
          if (item.width === 1440 && item.theme === "deep-ocean" && !item.empty) {
            await page
              .getByRole("listitem", { name: "备用方案", exact: true })
              .getByRole("button", { name: "编辑配置", exact: true })
              .click();
            assert.equal(
              await page.getByLabel("配置名称", { exact: true }).inputValue(),
              "备用方案",
            );
            assert.equal(
              await page
                .getByLabel("配置名称", { exact: true })
                .evaluate((el) => el === document.activeElement),
              true,
              "editing should focus and reveal the editor without changing saved data",
            );
          }
        } finally {
          await ctx.close();
        }
      },
    );
});
