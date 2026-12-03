import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build, loadConfigFromFile } from "vite";

export const FRONTEND_BASE = "97078d9a42fe3ad019d02c1c48f94cfb0528b32e";
export const NATIVE_AI_FILES = new Set([
  "apps/web/src/router.ts",
  "apps/web/src/route-catalog.generated.json",
  "apps/web/src/components/navigation-surface-registry.ts",
  "apps/web/src/components/AiProviderSettings.vue",
  "apps/web/src/components/AdminAiSettingsPage.vue",
]);
export const NATIVE_ADMIN_PRESENTATION_FILES = new Set([
  "apps/web/src/components/NavigationShell.vue",
  "apps/web/src/components/PlatformPageHeader.vue",
  "apps/web/src/components/PlatformHelp.vue",
  "apps/web/src/components/SecurityOperationsCenter.vue",
  "apps/web/src/platform-admin-presentation.ts",
  "apps/web/src/platform-admin-clean.css",
]);
export async function buildNativeAiFrontend({ baseline = false, adminPresentation = false } = {}) {
  process.env.NODE_ENV = "production";
  const root = process.cwd();
  const changed = execFileSync(
    "git",
    ["diff", "--name-only", FRONTEND_BASE, "--", "apps/web/src"],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  const overrides = new Map();
  for (const name of changed) {
    if (
      !baseline &&
      (NATIVE_AI_FILES.has(name) ||
        (adminPresentation && NATIVE_ADMIN_PRESENTATION_FILES.has(name)))
    )
      continue;
    try {
      overrides.set(
        resolve(root, name),
        execFileSync("git", ["show", `${FRONTEND_BASE}:${name}`], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
    } catch {
      /* Added files are not imported by the baseline graph. */
    }
  }
  const loaded = await loadConfigFromFile(
    { command: "build", mode: "production" },
    resolve(root, "apps/web/vite.config.ts"),
  );
  if (!loaded) throw new Error("native_ai_vite_config_missing");
  const outDir = resolve(
    root,
    baseline ? "apps/web/dist-ai-native-baseline" : "apps/web/dist-ai-native",
  );
  await build({
    ...loaded.config,
    configFile: false,
    plugins: [
      {
        name: "preserve-live-frontend-source",
        enforce: "pre",
        load(id) {
          if (id.includes("?")) return null;
          const name = resolve(id);
          if (!name.startsWith(resolve(root, "apps/web/src")) || !/\.(vue|ts|css|json)$/.test(name))
            return null;
          // The deployed frontend was built from a CRLF Windows checkout. Reproduce that
          // source encoding in memory; never rewrite the working files.
          return (overrides.get(name) ?? readFileSync(name, "utf8")).replace(/\r?\n/g, "\r\n");
        },
      },
      ...loaded.config.plugins,
    ],
    copyPublicDir: false,
    build: { ...loaded.config.build, outDir, emptyOutDir: true },
  });
  const html = readFileSync(resolve(outDir, "index.html"), "utf8");
  if (html.includes("scoutops-admin-ai-root") || html.includes("admin-ai-settings-"))
    throw new Error("native_ai_legacy_launcher_present");
  if (baseline && (!html.includes("index-IZmQSTm9.js") || !html.includes("index-Cj7_me88.css")))
    throw new Error("native_ai_live_frontend_baseline_not_reproduced");
  return {
    outDir,
    baseline,
    preservedBase: FRONTEND_BASE,
    adminPresentation,
    sourceOverrides: [...overrides.keys()].map((x) => x.slice(root.length + 1)),
  };
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename))
  console.log(
    JSON.stringify(
      await buildNativeAiFrontend({
        baseline: process.argv.includes("--baseline"),
        adminPresentation: process.argv.includes("--admin-presentation"),
      }),
    ),
  );
