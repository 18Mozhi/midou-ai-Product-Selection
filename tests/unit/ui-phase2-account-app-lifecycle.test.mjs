import { readPreSelectionRebuild } from "../fixtures/pre-selection-rebuild-snapshot.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  accountAppFixture,
  accountFixtureFile,
} from "../../scripts/lib/ui-phase2-account-app-fixture.mjs";
import { assertCaptureSourceRevision } from "../../scripts/lib/ui-phase2-token-copy-baseline.mjs";

const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const root = "output/playwright/p43-actual-app-lifecycle-r1";
const currentRoot = "output/playwright/p43-actual-app-lifecycle-r8";
const priorCurrentRoot = "output/playwright/p43-actual-app-lifecycle-r7";
const manifestHash = "742a2d8290fd0ae1ac6afce0197e7779c75187cb782cdb0f1e6a03f20d484aed";

test("actual App fixtures retain original account, navigation, dashboard and known membership omission", () => {
  const fixture = accountAppFixture(read(accountFixtureFile));
  assert.equal(fixture.detail.user.id, fixture.overview.users[0].id);
  assert.equal(fixture.navigation.shell, "platform_admin");
  assert.equal(fixture.dashboard.window, "24h");
  assert.equal(fixture.platformRoles.length, 3);
  assert.equal(fixture.detail.memberships[0].organization_id, undefined);
});

test("fixture extraction fails closed on missing fields or disagreeing repeated dashboard facts", () => {
  const source = read(accountFixtureFile);
  assert.throws(
    () => accountAppFixture(source.replace("const overview =", "const differentOverview =")),
    /Fixture declaration overview/,
  );
  assert.throws(
    () => accountAppFixture(source.replaceAll('device_label: "Chrome"', 'device_label: "Changed"')),
    /Original Chrome/,
  );
  assert.throws(() =>
    accountAppFixture(source.replace("active_organizations: 0", "active_organizations: 99")),
  );
});

test("actual App lifecycle evidence pins all 16 combinations, 224 checks and 48 exact screenshots", () => {
  const bytes = readFileSync(`${root}/evidence.json`);
  assert.equal(hash(bytes), manifestHash);
  const evidence = JSON.parse(bytes);
  assert.equal(evidence.functionalOnly, true);
  assert.equal(evidence.processesClosed, true);
  assert.equal(evidence.designApproval, "not_requested");
  assert.equal(evidence.runs.length, 16);
  assert.equal(
    evidence.runs.reduce((sum, run) => sum + run.checks.length, 0),
    224,
  );
  assert.equal(evidence.screenshots.length, 48);
  for (const width of [390, 1440])
    for (const action of ["create", "password"])
      for (const destination of ["shared-account-route", "cached-dashboard"])
        for (const outcome of ["success", "failure"])
          assert.equal(
            evidence.runs.filter(
              (run) =>
                run.width === width &&
                run.action === action &&
                run.destination === destination &&
                run.outcome === outcome,
            ).length,
            1,
          );
  for (const shot of evidence.screenshots) {
    assert.match(shot.file, /^[a-z0-9-]+\.png$/);
    const png = readFileSync(`${root}/${shot.file}`);
    assert.equal(hash(png), shot.sha256);
    assert.equal(png.readUInt32BE(16), shot.pixelWidth);
    assert.equal(png.readUInt32BE(20), shot.pixelHeight);
  }
  for (const run of evidence.runs) {
    assert.equal(run.requests.filter((request) => request.key.startsWith("POST ")).length, 1);
    assert.ok(
      run.checks.some(
        (check) =>
          check.name === "same cached account instance after history" && check.actual === true,
      ),
    );
    assert.ok(
      run.checks.some(
        (check) => check.name === "replacement remains open" && check.actual === true,
      ),
    );
  }
  assert.ok(!bytes.toString().includes("Local-fixture-43!"));
});

test("r1 App source inventory stays pinned as historical evidence", () => {
  const evidence = JSON.parse(read(`${root}/evidence.json`));
  for (const file of [
    "apps/web/src/App.vue",
    "apps/web/src/router.ts",
    "apps/web/src/components/NavigationShell.vue",
    "apps/web/src/components/PlatformAccountCenter.vue",
    "apps/web/src/use-user-creation-owner.ts",
  ])
    assert.ok(file in evidence.sourceHashes, file);
  assert.equal(Object.keys(evidence.sourceHashes).length, 168);
  for (const [file, expected] of Object.entries(evidence.sourceHashes))
    assert.match(expected, /^[a-f0-9]{64}$/, file);
  assert.notEqual(
    evidence.sourceHashes["apps/web/src/components/AccountShell.vue"],
    hash(read("apps/web/src/components/AccountShell.vue")),
    "r1 remains bound to its captured AccountShell revision",
  );
  const driver = read("scripts/verify-ui-phase2-account-app-lifecycle.mjs");
  assert.ok(!driver.includes("transformIndexHtml"));
  assert.ok(!driver.includes("__p43_review"));
  assert.ok(driver.includes("page.goForward()") && driver.includes("page.goBack()"));
});

test("r7 App capture remains a historical source snapshot after verifier formatting", () => {
  const evidence = JSON.parse(readFileSync(`${priorCurrentRoot}/evidence.json`));
  assert.equal(evidence.kind, "P43-ACTUAL-APP-LIFECYCLE-r7");
  assert.equal(evidence.functionalOnly, true);
  assert.equal(evidence.processesClosed, true);
  assert.equal(evidence.runs.length, 16);
  assert.equal(evidence.screenshots.length, 48);
  assert.equal(Object.keys(evidence.sourceHashes).length, 142);
  assert.notEqual(
    evidence.sourceHashes["scripts/verify-ui-phase2-account-app-lifecycle.mjs"],
    hash(read("scripts/verify-ui-phase2-account-app-lifecycle.mjs")),
  );
  for (const shot of evidence.screenshots) {
    const png = readFileSync(`${priorCurrentRoot}/${shot.file}`);
    assert.equal(hash(png), shot.sha256);
    assert.equal(png.readUInt32BE(16), shot.pixelWidth);
    assert.equal(png.readUInt32BE(20), shot.pixelHeight);
  }
});

test("r8 App inventory preserves capture-time router/KeepAlive sources separately from the current shell", () => {
  const bytes = readFileSync(`${currentRoot}/evidence.json`),
    evidence = JSON.parse(bytes);
  assert.equal(evidence.kind, "P43-ACTUAL-APP-LIFECYCLE-r8");
  assert.equal(evidence.functionalOnly, true);
  assert.equal(evidence.processesClosed, true);
  assert.equal(evidence.runs.length, 16);
  assert.equal(evidence.screenshots.length, 48);
  assert.equal(Object.keys(evidence.sourceHashes).length, 142);
  for (const [file, expected] of Object.entries(evidence.sourceHashes))
    assertCaptureSourceRevision(file, readPreSelectionRebuild(file), expected);
  for (const shot of evidence.screenshots) {
    const png = readFileSync(`${currentRoot}/${shot.file}`);
    assert.equal(hash(png), shot.sha256);
    assert.equal(png.readUInt32BE(16), shot.pixelWidth);
    assert.equal(png.readUInt32BE(20), shot.pixelHeight);
  }
  assert.ok(!bytes.toString().includes("Local-fixture-43!"));
});

test("capture duplicate is rejected before starting a browser or server without changing original bytes", () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/verify-ui-phase2-account-app-lifecycle.mjs", "--capture"],
    { encoding: "utf8", timeout: 20000 },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EEXIST/);
  assert.ok(!result.stdout.includes("P43 actual App lifecycle http"));
  assert.equal(hash(readFileSync(`${root}/evidence.json`)), manifestHash);
});

test("r8 capture duplicate is rejected before starting a browser or server", () => {
  const bytes = readFileSync(`${currentRoot}/evidence.json`),
    result = spawnSync(
      process.execPath,
      ["scripts/verify-ui-phase2-account-app-lifecycle.mjs", "--capture-r8"],
      { encoding: "utf8", timeout: 20000 },
    );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /EEXIST/);
  assert.ok(!result.stdout.includes("P43 actual App lifecycle http"));
  assert.equal(hash(readFileSync(`${currentRoot}/evidence.json`)), hash(bytes));
});

test("current account keeps the captured section routing without legacy scope or duplicate logout", () => {
  const file = "apps/web/src/components/AccountShell.vue";
  const script = (source) => {
    const match = source.match(/<script setup lang="ts">([\s\S]*?)<\/script>/);
    assert.ok(match, "account script must exist");
    return match[1];
  };
  const currentSource = read(file);
  const current = script(currentSource);
  assert.match(current, /import ThemeStudio from/);
  assert.match(current, /key: "appearance"/);
  const priorLifecycle = current
    .replace(/import ThemeStudio from "\.\/ThemeStudio.vue";\s*/, "")
    .replace(/\{ key: "appearance", label: "外观偏好", description: "主题与密度" \},?\s*/, "")
    .replace(/;\s*organizationName\?: string \| null;\s*workspaceName\?: string \| null;/, "");
  const compact = (value) => value.replace(/\s+/g, "").replace(/,\]/g, "]");
  const captured = script(readPreSelectionRebuild(file));
  assert.match(captured, /import SessionLogout from/);
  assert.doesNotMatch(current, /import SessionLogout from/);
  assert.doesNotMatch(currentSource, /<SessionLogout\b/);
  assert.equal(
    compact(priorLifecycle),
    compact(captured.replace(/import SessionLogout from "\.\/SessionLogout.vue";\s*/, "")),
  );
  assert.doesNotMatch(
    read(file),
    /organizationName|workspaceName|organization-name|workspace-name/,
  );
  const center = read("apps/web/src/components/PersonalCenter.vue");
  assert.doesNotMatch(center, /organizationName|workspaceName|midou-profile-context/);
  const shell = read("apps/web/src/components/NavigationShell.vue");
  const menu = read("apps/web/src/components/NavigationAccountMenu.vue");
  assert.match(shell, /import NavigationAccountMenu from "\.\/NavigationAccountMenu.vue"/);
  assert.equal((shell.match(/<NavigationAccountMenu\b/g) ?? []).length, 1);
  assert.match(shell, /<NavigationAccountMenu[\s\S]*?:api-base-url="apiBaseUrl"/);
  assert.doesNotMatch(shell, /<SessionLogout\b/);
  assert.match(menu, /import SessionLogout from "\.\/SessionLogout.vue"/);
  assert.equal((menu.match(/<SessionLogout\b/g) ?? []).length, 1);
  assert.match(menu, /<SessionLogout :api-base-url="apiBaseUrl"/);
});
