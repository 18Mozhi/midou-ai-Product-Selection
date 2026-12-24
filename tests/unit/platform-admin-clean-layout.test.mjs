import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { parse } from "@vue/compiler-sfc";
import ts from "typescript";
const read = (name) => readFileSync(name, "utf8");
const parent = "a185fd38269d164a6aba9ebdb9847cd867bcb48d";
test("platform-only presentation covers every catalog route without reviving legacy routes", () => {
  const routes = JSON.parse(read("config/route-catalog.json")).routes.filter(
    (r) => r.shell === "platform_admin",
  );
  const map = JSON.parse(read("docs/feature-map.json")).platformAdminCleanLayout;
  assert.equal(routes.length, 29);
  assert.deepEqual(
    map.routes.map((r) => r.path),
    routes.map((r) => r.path),
  );
  assert.equal(map.routes.filter((r) => r.legacy).length, 3);
  const shell = read("apps/web/src/components/NavigationShell.vue");
  assert.ok(shell.replace(/\s+/g, "").includes('computed(()=>props.shell==="platform_admin")'));
  assert.match(shell, /platform-admin-clean.css/);
  const css = read("apps/web/src/platform-admin-clean.css");
  assert.doesNotMatch(css, /display:\s*none|visibility:\s*hidden|font-size:\s*(?:[0-9]|10|11)px/);
  for (const rule of css.matchAll(/([^{}]+)\{/g)) {
    if (rule[1].includes("@media")) continue;
    assert.ok(rule[1].includes('[data-shell="platform_admin"]'), rule[1]);
  }
});
test("business handlers and request contracts remain identical to parent", () => {
  for (const name of [
    "NavigationShell",
    "SecurityOperationsCenter",
    "AdminAiSettingsPage",
    "AiProviderSettings",
  ]) {
    const path = `apps/web/src/components/${name}.vue`;
    const old = execFileSync("git", ["show", `${parent}:${path}`], { encoding: "utf8" });
    const current = read(path);
    const funcs = (s, vue = true) => {
      const script = vue ? parse(s).descriptor.scriptSetup?.content || "" : s;
      return ts
        .createSourceFile("x.ts", script, ts.ScriptTarget.Latest, true)
        .statements.filter(ts.isFunctionDeclaration)
        .map((n) => n.getText().replace(/\s+/g, ""));
    };
    const actual = funcs(current);
    if (name === "NavigationShell") {
      const compact = (value) => value.replace(/\s+/g, "");
      const drawer = funcs(read("apps/web/src/use-navigation-shell-drawer.ts"), false);
      const scrollbar = drawer.find((body) =>
        body.startsWith("exportfunctionhasClassicScrollbar("),
      );
      assert.ok(scrollbar);
      const menu = read("apps/web/src/components/NavigationAccountMenu.vue");
      const handlers = funcs(menu);
      assert.equal(handlers.length, 1);
      assert.equal(
        actual[1],
        "functioncloseAccountMenu(restoreFocus=false){accountMenu.value?.close(restoreFocus);}",
      );
      assert.match(
        current,
        /import \{ hasClassicScrollbar, useNavigationShellDrawer \} from "\.\.\/use-navigation-shell-drawer"/,
      );
      assert.match(current, /import NavigationAccountMenu from "\.\/NavigationAccountMenu.vue"/);
      assert.match(current, /ref<InstanceType<typeof NavigationAccountMenu> \| null>\(null\)/);
      assert.match(current, /<NavigationAccountMenu\s+ref="accountMenu"/);
      assert.ok(compact(menu).includes("constmenu=ref<HTMLDetailsElement|null>(null);"));
      assert.ok(compact(menu).includes("defineExpose({close:closeAccountMenu});"));
      assert.match(
        menu,
        /<details ref="menu"[^>]*@keydown.esc.stop.prevent="closeAccountMenu\(true\)"/,
      );
      // Reassemble the same functions across their explicit imports, preserving
      // the old inventory/order and checking the delegating bridge separately.
      actual[1] = handlers[0].replace(/\bmenu\b/g, "accountMenu");
      actual.splice(1, 0, scrollbar.replace(/^export/, ""));
    }
    assert.deepEqual(actual, funcs(old), path);
  }
});
test("help is explicit, keyboard-capable, mobile-capable, dismissible and has native fallback", () => {
  const help = read("apps/web/src/components/PlatformHelp.vue");
  for (const part of [
    'popover="auto"',
    'popovertargetaction="show"',
    '@click.prevent="click"',
    '@pointerenter="reveal"',
    '@focus="reveal"',
    '@keydown.esc="hide"',
    ':aria-expanded="expanded"',
    "<details v-else",
    "onDeactivated(hide)",
    "clearTimeout(timer)",
    'title=""',
  ])
    assert.ok(help.includes(part), part);
  const header = read("apps/web/src/components/PlatformPageHeader.vue");
  assert.ok(header.includes('v-if="helpText && cleanAdmin"'));
  assert.ok(header.includes('v-else-if="description"'));
  assert.ok(
    read("apps/web/src/components/SecurityOperationsCenter.vue").includes(
      "零摘要不代表没有历史记录",
    ),
  );
});
test("native build must not activate the eight pending functional surfaces", () => {
  const builder = read("scripts/build-admin-ai-native-frontend.mjs");
  const list = builder.slice(
    builder.indexOf("export const NATIVE_ADMIN_PRESENTATION_FILES"),
    builder.indexOf("export async function"),
  );
  for (const name of [
    "CollectionRuntimeSurface",
    "CollectionSourceCenter",
    "CollectionTaskCenter",
    "CollectionVerificationCenter",
    "ConfirmDialog",
    "CredentialAssetCenter",
    "ProviderRuntimeSurface",
    "source-1688-operator-action",
  ])
    assert.ok(!list.includes(name));
  assert.ok(builder.includes("adminPresentation = false"));
  assert.ok(builder.includes('process.argv.includes("--admin-presentation")'));
  assert.match(builder, /97078d9a42fe3ad019d02c1c48f94cfb0528b32e/);
});

test("the UI commit changed only its requested presentation contract", () => {
  const before = JSON.parse(
    execFileSync("git", ["show", `${parent}:docs/feature-map.json`], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    }),
  );
  const after = JSON.parse(
    execFileSync(
      "git",
      ["show", "7ec1eee7f50587ccdaad32b731357fa26f60cc4d:docs/feature-map.json"],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    ),
  );
  delete after.platformAdminCleanLayout;
  assert.deepEqual(after, before);
});
