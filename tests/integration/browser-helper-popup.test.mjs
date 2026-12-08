import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { chromium } from "playwright";

for (const mode of [
  "grant",
  "deny",
  "missing",
  "error",
  "wrong-tab",
  "disconnected",
  "background-platform",
  "multiple-platform",
  "stale-choice",
])
  test(`permission popup ${mode} uses an explicit button without reading Cookie`, async () => {
    let browser;
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage({
        viewport: { width: 360, height: 480 },
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("https://helper-fixture.invalid/**", async (route) => {
        const file = new URL(route.request().url()).pathname.slice(1);
        if (!["permissions.html", "permissions.js", "permissions.css"].includes(file))
          return route.abort();
        await route.fulfill({
          body: await readFile(resolve("browser-helper/scoutops-browser-helper", file)),
          contentType: file.endsWith("js")
            ? "application/javascript"
            : file.endsWith("css")
              ? "text/css"
              : "text/html",
        });
      });
      await page.addInitScript(
        ({ mode }) => {
          window.__calls = [];
          window.__missingIntent = mode === "missing";
          window.__intentReads = {};
          window.chrome = {
            tabs: {
              query: async (query) => {
                if (["background-platform", "multiple-platform", "stale-choice"].includes(mode)) {
                  if (query.active) return [{ id: 99, url: "https://www.amazon.com" }];
                  return [
                    { id: 8, url: "https://midouai.medouai.com/platform-admin/credentials" },
                    { id: 77, url: "https://untrusted.test/?pretend=midouai.medouai.com" },
                    ...(["multiple-platform", "stale-choice"].includes(mode)
                      ? [
                          {
                            id: 10,
                            url: "https://midouai.medouai.com/platform-admin/credentials?second",
                          },
                        ]
                      : []),
                  ];
                }
                return [
                  {
                    id: 7,
                    url:
                      mode === "wrong-tab"
                        ? "https://www.amazon.com"
                        : "https://midouai.medouai.com/platform-admin/credentials",
                  },
                ];
              },
              sendMessage: async (id) => {
                window.__intentReads[id] = (window.__intentReads[id] || 0) + 1;
                if (mode === "stale-choice" && id === 8 && window.__intentReads[id] > 1)
                  return { ok: false, error: "browser_cookie_intent_missing" };
                if (id === 77 || id === 99)
                  throw Error("Untrusted tab must never receive metadata request");
                if (mode === "disconnected") throw Error("receiving end does not exist");
                return window.__missingIntent
                  ? { ok: false }
                  : { ok: true, target_origin: "https://www.amazon.com" };
              },
            },
            runtime: {
              sendMessage: async () => ({
                ok: true,
                data: {
                  origin: "https://www.amazon.com",
                  origins: ["https://www.amazon.com/*", "https://amazon.com/*"],
                },
              }),
            },
            permissions: {
              contains: async () => false,
              request: (input) => {
                window.__calls.push({
                  input,
                  activeGesture: navigator.userActivation.isActive,
                });
                if (mode === "error") throw Error("synthetic permission API failure");
                return Promise.resolve(mode === "grant");
              },
            },
            cookies: {
              getAll: () => {
                throw Error("Cookie must not be read in authorization popup");
              },
            },
          };
        },
        { mode },
      );
      await page.goto("https://helper-fixture.invalid/permissions.html");
      const button = page.getByRole("button", {
        name: "确认授权此来源",
        exact: true,
      });
      if (mode === "wrong-tab" || mode === "disconnected") {
        await page
          .getByRole("heading", {
            name: mode === "wrong-tab" ? "未找到本平台页面" : "本平台页面尚未连接助手",
            exact: true,
          })
          .waitFor();
        assert.equal(await button.isDisabled(), true);
        assert.deepEqual(await page.evaluate(() => window.__calls), []);
      } else if (["background-platform", "multiple-platform", "stale-choice"].includes(mode)) {
        if (["multiple-platform", "stale-choice"].includes(mode)) {
          await page.getByRole("heading", { name: "请选择待授权页面", exact: true }).waitFor();
          assert.equal(await button.isDisabled(), true);
          assert.deepEqual(await page.evaluate(() => window.__calls), []);
          await page
            .getByRole("combobox", { name: "待授权的平台页面", exact: true })
            .selectOption("8");
        }
        if (mode === "stale-choice") {
          await page.getByRole("heading", { name: "暂无待授权来源", exact: true }).waitFor();
          assert.equal(await button.isDisabled(), true);
        } else {
          await page
            .getByRole("heading", { name: "https://www.amazon.com", exact: true })
            .waitFor();
          await page.waitForFunction(() => !document.getElementById("grant").disabled);
        }
        assert.deepEqual(await page.evaluate(() => window.__calls), []);
      } else if (mode === "missing") {
        await page.getByRole("heading", { name: "暂无待授权来源" }).waitFor();
        assert.equal(await button.isDisabled(), true);
        await page.evaluate(() => {
          window.__missingIntent = false;
        });
        await page.getByRole("button", { name: "重新读取来源", exact: true }).click();
        await page.getByRole("heading", { name: "https://www.amazon.com", exact: true }).waitFor();
        assert.deepEqual(await page.evaluate(() => window.__calls), []);
      } else {
        await page.getByRole("heading", { name: "https://www.amazon.com", exact: true }).waitFor();
        await page.waitForFunction(() => !document.getElementById("grant").disabled);
        assert.deepEqual(await page.evaluate(() => window.__calls), []);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
        );
        if (process.env.SCOUTOPS_POPUP_SCREENSHOT_DIR && mode === "grant") {
          await mkdir(process.env.SCOUTOPS_POPUP_SCREENSHOT_DIR, {
            recursive: true,
          });
          await page.screenshot({
            path: join(process.env.SCOUTOPS_POPUP_SCREENSHOT_DIR, "permission-popup-ready.png"),
            fullPage: true,
          });
        }
        await button.focus();
        await page.keyboard.press("Enter");
        await page
          .getByRole("status")
          .filter({
            hasText: mode === "grant" ? "授权成功" : mode === "error" ? "授权未完成" : "未授权",
          })
          .waitFor();
        assert.deepEqual(await page.evaluate(() => window.__calls), [
          {
            input: { origins: ["https://www.amazon.com/*", "https://amazon.com/*"] },
            activeGesture: true,
          },
        ]);
        assert.equal(await button.isDisabled(), mode === "grant");
      }
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
    }
  });
