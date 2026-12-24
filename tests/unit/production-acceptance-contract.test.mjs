import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";

const read = (path) => readFile(path, "utf8");

test("production acceptance locks the 240 path, 277 operation, 55 route and six role baseline", async () => {
  const [manifest, routeCatalog, openapi, evidenceSchema] = await Promise.all([
    read("infra/baota/production-acceptance-manifest.json").then(JSON.parse),
    read("config/route-catalog.json").then(JSON.parse),
    read("docs/openapi.yaml"),
    read("verification/api-operation-evidence.schema.json").then(JSON.parse),
  ]);
  const paths = openapi.split(/\r?\n/).filter((line) => /^  \/[^:]+:$/.test(line));
  const operations = openapi
    .split(/\r?\n/)
    .filter((line) => /^    (get|post|put|patch|delete):$/.test(line));
  assert.equal(paths.length, manifest.baseline.pathCount);
  assert.equal(operations.length, manifest.baseline.operationCount);
  assert.equal(
    routeCatalog.routes.filter((route) => route.acceptance === "protected").length,
    manifest.baseline.protectedRouteCount,
  );
  assert.equal(routeCatalog.productionAcceptance.roles.length, manifest.baseline.roleCount);
  assert.equal(
    routeCatalog.routes.find(
      (route) => route.path === "/platform-admin/organizations/:organizationId",
    )?.productionResolver?.resourceIdKey,
    "organizationId",
  );
  assert.equal(
    routeCatalog.routes.find((route) => route.path === "/opportunities/:opportunityId")
      ?.productionResolver?.parentPath,
    "/opportunities?view=all",
  );
  assert.equal(manifest.baseline.realCoreScreenshotCount, 4);
  assert.equal(manifest.baseline.apiReportSchemaVersion, 3);
  assert.equal(manifest.baseline.operationIdPolicy, "method_path_v1");
  assert.deepEqual(manifest.apiProbe.evidenceDimensions, [
    "normal",
    "authorization",
    "parameters",
    "idempotency",
    "fault",
  ]);
  assert.equal(evidenceSchema.properties.operation_count.const, 277);
  assert.equal(evidenceSchema.properties.path_count.const, 240);
  assert.equal(evidenceSchema.properties.operations.minItems, 277);
  assert.equal(evidenceSchema.properties.operations.maxItems, 277);
  assert.equal(evidenceSchema.properties.operation_id_policy.const, "method_path_v1");
  assert.deepEqual(evidenceSchema.properties.operations.items.properties.evidence.required, [
    "normal",
    "authorization",
    "parameters",
    "idempotency",
    "fault",
  ]);
  assert.equal(manifest.task.schedule, "manual");
  assert.equal(manifest.task.daemon, false);
  assert.equal(manifest.cleanup.verifyZeroReferences, true);
});

test("production acceptance only probes writes through safe blocking and always cleans exact markers", async () => {
  const [runner, apiCoverage, routeCoverage, coreE2e, deployer] = await Promise.all([
    read("scripts/run-baota-production-acceptance.mjs"),
    read("scripts/verify-production-api-coverage.mjs"),
    read("scripts/verify-production-product.mjs"),
    read("scripts/verify-production-core-e2e.mjs"),
    read("scripts/deploy-baota.py"),
  ]);
  assert.match(apiCoverage, /validation_or_authorization_block_only|isWrite/);
  assert.match(apiCoverage, /operation_id_policy:\s*"method_path_v1"/);
  assert.match(apiCoverage, /unauthorizedProfile[\s\S]*\?\? null/);
  assert.match(apiCoverage, /kind:\s*"authorization",\s*probeProfile:\s*null/);
  assert.match(apiCoverage, /openapi_operation_route_not_found/);
  assert.doesNotMatch(apiCoverage, /route\.fulfill|page\.route/);
  assert.match(runner, /finally[\s\S]*cleanup\(\)/);
  assert.match(runner, /SET FOREIGN_KEY_CHECKS=0/);
  assert.match(runner, /SET FOREIGN_KEY_CHECKS=1/);
  assert.match(runner, /remaining_rows/);
  assert.match(runner, /cleanup_failure/);
  assert.match(runner, /ER_LOCK_DEADLOCK/);
  assert.match(runner, /ER_LOCK_WAIT_TIMEOUT/);
  assert.match(runner, /attempt <= 3/);
  assert.match(runner, /directIds\[table\] \?\? \[\]/);
  assert.doesNotMatch(runner, /direct\[table\] \?\? rootIds/);
  assert.match(runner, /SCOUTOPS_ACCEPTANCE_PASSWORD/);
  assert.doesNotMatch(runner, /Qa-Platform|Qa-Member|password:\s*["'][^"']{12}/);
  assert.match(routeCoverage, /SCOUTOPS_QA_TRACE_ID/);
  assert.match(routeCoverage, /getByLabel\("账号（邮箱或用户名）"\)/);
  assert.doesNotMatch(routeCoverage, /input\[type=["']email["']\]/);
  assert.match(routeCoverage, /SCOUTOPS_PLAYWRIGHT_EXECUTABLE_PATH/);
  assert.match(routeCoverage, /executablePath: browserExecutablePath/);
  assert.match(runner, /verify-production-core-e2e\.mjs/);
  for (const table of [
    "trend_topics",
    "trend_monitoring_rules",
    "opportunity_rule_matches",
    "score_rules",
    "opportunity_score_runs",
    "opportunity_score_components",
    "collection_tasks",
    "raw_evidence",
    "sourcing_candidates",
    "opportunity_cost_inputs",
    "opportunity_profit_runs",
  ])
    assert.match(runner, new RegExp(`INSERT INTO ${table}`));
  assert.match(
    runner,
    /opportunity_cost_inputs[\s\S]*is_current,submitted_by,confirmed_by[\s\S]*state\.users\.selection_manager[\s\S]*state\.users\.organization_admin/,
  );
  assert.match(coreE2e, /dependencies\?\.mysql === "available"/);
  assert.match(coreE2e, /dependencies\?\.redis === "available"/);
  assert.match(coreE2e, /extraHTTPHeaders: \{ "x-trace-id": traceId \}/);
  assert.match(coreE2e, /SCOUTOPS_PLAYWRIGHT_EXECUTABLE_PATH/);
  assert.match(coreE2e, /executablePath: browserExecutablePath/);
  assert.match(coreE2e, /getByLabel\("账号（邮箱或用户名）"\)/);
  assert.doesNotMatch(coreE2e, /input\[type=["']email["']\]/);
  assert.match(coreE2e, /SCOUTOPS_QA_ORGANIZATION_ADMIN_EMAIL/);
  assert.match(coreE2e, /SCOUTOPS_QA_ORGANIZATION_ADMIN_PASSWORD/);
  assert.doesNotMatch(coreE2e, /SCOUTOPS_QA_SELECTION_MANAGER_(?:EMAIL|PASSWORD)/);
  assert.match(coreE2e, /task mobile secondary actions overflowed the viewport/);
  assert.match(coreE2e, /approval_decision_desk/);
  assert.match(coreE2e, /getByRole\("heading", \{ name: "建议采纳", exact: true \}\)/);
  assert.match(coreE2e, /getByText\("5\/5 已通过", \{ exact: true \}\)/);
  assert.match(coreE2e, /getByRole\("button", \{ name: "采纳建议", exact: true \}\)/);
  assert.doesNotMatch(coreE2e, /getByRole\("button", \{ name: "继续观察", exact: true \}\)/);
  assert.match(runner, /recommendation_status[^\n]*'recommend'/);
  assert.match(runner, /coverage_status[^\n]*'complete'/);
  assert.match(runner, /recommendation_min_source_count/);
  assert.match(runner, /dimension_code[^\n]*risk/);
  assert.match(runner, /INSERT INTO approval_templates/);
  assert.match(runner, /INSERT INTO approval_requests/);
  assert.match(routeCoverage, /SCOUTOPS_ACCEPTANCE_RESOURCE_IDS/);
  assert.match(routeCoverage, /resolver\.resourceIdKey/);
  assert.match(routeCoverage, /seeded acceptance resource id is invalid/);
  assert.match(routeCoverage, /getByRole\("link", \{ name: "新建组织", exact: true \}\)/);
  assert.match(routeCoverage, /platform create action route drifted/);
  assert.doesNotMatch(coreE2e, /page\.route\s*\(/);
  for (const file of [
    "production-route-catalog.mjs",
    "verify-production-product.mjs",
    "verify-production-api-coverage.mjs",
    "verify-production-core-e2e.mjs",
    "run-baota-production-acceptance.mjs",
    "api-operation-evidence.schema.json",
  ])
    assert.match(deployer, new RegExp(file.replaceAll(".", "\\.")));
});

test("production acceptance preflight is read-only and reports the current machine baselines", () => {
  const result = spawnSync(process.execPath, ["scripts/run-baota-production-acceptance.mjs"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(
    result.status,
    0,
    JSON.stringify({ stderr: result.stderr, errorCode: result.error?.code, signal: result.signal }),
  );
  const report = JSON.parse(result.stdout);
  assert.deepEqual(
    {
      status: report.status,
      production_verified: report.production_verified,
      paths: report.paths,
      operations: report.operations,
      protected_routes: report.protected_routes,
      roles: report.roles,
    },
    {
      status: "preflight_passed",
      production_verified: false,
      paths: 240,
      operations: 277,
      protected_routes: 55,
      roles: 6,
    },
  );
});

test("production QA expects organization members at the workbench and preserves platform-only fallbacks", async () => {
  const catalog = JSON.parse(await read("config/route-catalog.json"));
  const roles = catalog.productionAcceptance.roles;
  for (const key of ["member", "selection_manager", "organization_admin"])
    assert.equal(roles.find((item) => item.key === key).landingPath, "/home", key);
  assert.equal(
    roles.find((item) => item.key === "platform_security_admin").landingPath,
    "/platform-admin/security",
  );
  for (const key of ["platform_operations_admin", "platform_super_admin"])
    assert.equal(roles.find((item) => item.key === key).landingPath, "/platform-admin", key);
});

test("production logout stays in each role shell and confirms server revocation without tenant context", async () => {
  const source = await read("scripts/verify-production-product.mjs");
  const ast = ts.createSourceFile("production.mjs", source, ts.ScriptTarget.Latest, true);
  const declaration = ast.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "verifySessionLogout",
  );
  assert.ok(declaration);
  const catalog = JSON.parse(await read("config/route-catalog.json"));
  for (const profile of catalog.productionAcceptance.roles) {
    const events = [];
    const sandbox = { baseUrl: "https://app.example", assert, routeManifest: catalog };
    vm.runInNewContext(declaration.getText(ast) + "\nthis.verify = verifySessionLogout;", sandbox);
    const result = await sandbox.verify(profile, {
      page: {
        goto: async (url) => {
          const route = catalog.routes.find((item) => item.path === new URL(url).pathname);
          assert.ok(route, url);
          assert.equal(route.path, profile.landingPath, profile.key);
          events.push("shell");
        },
        waitForResponse: async (predicate) => {
          const response = {
            url: () => "https://app.example/api/v1/auth/logout",
            request: () => ({ method: () => "POST" }),
            status: () => 204,
          };
          assert.ok(predicate(response));
          return response;
        },
        getByRole: () => ({
          waitFor: async () => {},
          click: async () => {
            events.push("logout");
          },
        }),
        waitForURL: async (predicate) => {
          assert.ok(predicate(new URL("https://app.example/login")));
        },
        getByLabel: (label) => {
          if (label === "账号菜单") {
            return {
              isVisible: async () => true,
              click: async () => events.push("account_menu"),
            };
          }
          assert.equal(label, "账号（邮箱或用户名）");
          return { waitFor: async () => {} };
        },
      },
      context: {
        request: {
          get: async (url) => {
            assert.equal(new URL(url).pathname, "/api/v1/me/sessions");
            events.push("revocation");
            return { status: () => 401 };
          },
        },
      },
    });
    assert.deepEqual(events, ["shell", "account_menu", "logout", "revocation"]);
    assert.equal(result.logout_status, 204);
    assert.equal(result.protected_read_status, 401);
  }
});
