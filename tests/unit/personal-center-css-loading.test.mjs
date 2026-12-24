import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import postcss from "postcss";

const parent = "3571a0a7b17042c4c7b9cec8deb119c526058d6e";
const commonFile = "apps/web/src/midou-workspace.css";
const profileFile = "apps/web/src/components/personal-center/midou-profile-workspace.css";
const owned = (rule) =>
  rule.selectors.every((selector) =>
    /\.midou-profile-[\w-]+|\.(?:account-shell|account-content-only)\b/.test(selector),
  );
const compact = (text) => text.replace(/\s+/g, " ").trim();
function shapes(tree, predicate = () => true, correctFontFloor = false) {
  const rows = [];
  tree.walkRules((rule) => {
    if (!predicate(rule)) return;
    const parents = [];
    for (let p = rule.parent; p && p.type !== "root"; p = p.parent)
      parents.unshift([p.name, compact(p.params)]);
    rows.push({
      parents,
      selector: compact(rule.selector),
      declarations: rule.nodes
        .filter((node) => node.type === "decl")
        .map((node) => [
          node.prop,
          correctFontFloor && node.prop === "font-size" && /^(?:11|12)px$/.test(node.value)
            ? "13px"
            : node.value,
          Boolean(node.important),
        ]),
    });
  });
  return rows;
}

test("personal styles retain every original selector, declaration, breakpoint and cascade order", async () => {
  const original = postcss.parse(
    execFileSync("git", ["show", `${parent}:${commonFile}`], { encoding: "utf8" }),
  );
  const common = postcss.parse(await readFile(commonFile, "utf8"));
  const profile = postcss.parse(await readFile(profileFile, "utf8"));
  assert.equal(shapes(original).length, 693);
  assert.equal(shapes(profile).length, 76);
  assert.equal(shapes(common).length, 617);
  assert.deepEqual(shapes(profile), shapes(original, owned, true));
  assert.deepEqual(
    shapes(common),
    shapes(original, (rule) => !owned(rule), true),
  );
});

test("personal styling belongs to its lazy component and precedes existing personal overrides", async () => {
  const center = await readFile("apps/web/src/components/PersonalCenter.vue", "utf8");
  const navigation = await readFile("apps/web/src/components/NavigationShell.vue", "utf8");
  const extracted = center.indexOf('import "./personal-center/midou-profile-workspace.css";');
  const existing = center.indexOf('import "./personal-center/personal-center.css";');
  assert.ok(extracted >= 0 && existing > extracted);
  assert.doesNotMatch(navigation, /midou-profile-workspace/);
  const registry = await readFile("apps/web/src/components/navigation-surface-registry.ts", "utf8");
  assert.match(registry, /import\("\.\/PersonalCenter\.vue"\)/);
});
