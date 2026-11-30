import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const load = (name) => readFile(name, "utf8");
const catalog = JSON.parse(await load("config/route-catalog.json"));
const generated = JSON.parse(await load("apps/web/src/route-catalog.generated.json"));
const retired = ["commercial", "api-coverage", "operations", "releases", "topology", "capacity"];
test("quota and five explicitly retired admin pages have no frontend route or lazy surface", async () => {
  assert.deepEqual(generated, catalog);
  const registry = await load("apps/web/src/components/navigation-surface-registry.ts");
  for (const name of retired)
    assert.equal(
      catalog.routes.some((r) => r.path === "/platform-admin/" + name),
      false,
      name,
    );
  for (const component of [
    "CommercialOperationsCenter",
    "BackupRecoveryCenter",
    "ReleaseRolloutCenter",
    "RuntimeTopologyCenter",
    "CapacityBoundaryCenter",
  ])
    assert.equal(registry.includes(`lazy("${component}")`), false, component);
  assert.equal(
    (await load("apps/web/src/components/PlatformManagementCenter.vue")).includes(
      'import("./ApiCoverageDashboard.vue")',
    ),
    false,
  );
  assert.ok(catalog.routes.some((r) => r.path === "/platform-admin/security"));
  assert.ok(catalog.routes.some((r) => r.path === "/platform-admin/permissions"));
  assert.ok(catalog.routes.some((r) => r.path === "/platform-admin/crawler-scheduler"));
});
test("collection sidebar has exactly one everyday entry; source, progress, Cookie and verification share one navigation", async () => {
  const entries = catalog.routes.filter((r) => r.navigation?.group === "采集与数据");
  assert.deepEqual(
    entries.map((r) => r.path),
    ["/platform-admin/collection/overview"],
  );
  const nav = await load("apps/web/src/components/CollectionNavigation.vue");
  for (const label of ["采集来源", "任务与进度", "Cookie 与登录", "人工验证"])
    assert.ok(nav.includes(label));
  assert.match(nav, /capabilities\?\.includes\('platform:superadmin'\)/);
  const surfaces = await Promise.all(
    ["CollectionRuntimeSurface", "ProviderRuntimeSurface"].map((n) =>
      load(`apps/web/src/components/${n}.vue`),
    ),
  );
  assert.ok(surfaces.every((s) => s.includes("<CollectionNavigation")));
});
test("backend quota, audit and recovery APIs remain in OpenAPI; retiring UI never authorizes service operations", async () => {
  const spec = await load("docs/openapi.yaml");
  assert.ok(spec.includes("/platform/commercial"));
  assert.ok(spec.includes("/platform/operations/crawler-scheduler"));
  const source = await load("apps/web/src/components/CollectionSourceCenter.vue");
  assert.match(source, /method: "POST"/);
  assert.equal(source.includes("/recover"), false);
  assert.equal(source.includes("/replay"), false);
  assert.equal(source.includes("restart"), false);
});
