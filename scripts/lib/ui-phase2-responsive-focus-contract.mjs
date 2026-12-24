import { readLegacyCssFileSync as readFileSync } from "./retired-runtime-css.mjs";
import {
  expandPlatformDashboardCss,
  platformDashboardCss,
  platformDashboardLayoutCss,
} from "./platform-dashboard-css.mjs";
import {
  beforePublishedPresentation,
  publishedPresentationRevisions,
} from "./ui-phase2-published-presentation-baseline.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { execFileSync } from "node:child_process";

export const responsiveFocusRevision = Object.freeze({
  file: "apps/web/src/components/ResponsiveDataView.vue",
  baseline: "ea005452",
  before: "28fa47d1a8beac1666c0cf8be1316484abd39729682a68adb4fed803742f2aaa",
  focusAfter: "b9e635a3708a3733fd66ead2be6ac840fd70872e0b5af94b3fab171407245d99",
  after: "52738f13651a70aab3601928e163fe32fb88cc992d0b09dfe67297754e44b39c",
  governanceBaseline: "6c8ebaa63dc0f1a3ac0e9946dafc019f5ec130b6",
  governanceAfter: "739ac85b109ec7c2557909d1f267d1b67a8384aa385afb80f2fd512502d17f7a",
  contentBaseline: "388b311d8e470a8f54467da4c38f14c051d350de",
  contentAfter: "6d3088d1c82d962e748dec1b68ae9b4dd5eeff6895fa3e42ba84c6f59a01f8ac",
  paletteBaseline: "af239b08b69f7d97cd0372f9840a70009eeef0c7",
  paletteCommit: "699ac3f3",
  paletteAfter: "8669cbd3ecba514b449a3f4ec992e7b17fe45335cb6d2f40a1eae7032affdccf",
  // Published a7dbd797 reference UI; current desktop/mobile focus replay passed.
  currentAfter: "340c316e2cf7a560f1ea0c252812960e5cc472c89afb16ac154ed817b45317dc",
  paletteFile: "apps/web/src/design/platform-overlay-tokens.css",
  paletteBeforeNotifications: "92238301dcc6212a6c8f498bba7b2d35e75770bc968c894df8e46df7e33b4c9b",
  paletteSha256: "1ac279a72962b120c1f5153a9abb30e258e84be9c1519df1b7944f7190dd69b5",
  focusCapture: "635e5538a96493fcf62e95938c78fb07aebcc9b7",
  tableControlsFile: "apps/web/src/components/TableViewControls.vue",
  tableControlsAfter: "f77a6b5b32f2eb850c50987e942ef4e81404e7d36fb4d7cb1f879ff60dc93122",
  reasonFile: "apps/web/src/components/AuditedReasonDialog.vue",
  // Async first-mount focus fix; desktop/mobile account regressions recorded in
  // docs/selection-backend-preservation.md. Original capture stays immutable.
  reasonAfter: "431e13431dcfbaff643d17d7c708edb4c5e2c5e6cddc743b76144f0fd94ccd24",
  currentDependencyHashes: Object.freeze({
    "scripts/verify-responsive-data-view-focus.mjs":
      "f891a55fde3c5732f05e19266a4396a25280308d322cdbd3aba5bf2bfd6ae2ef",
    "apps/web/src/components/ResponsiveDataView.vue":
      "340c316e2cf7a560f1ea0c252812960e5cc472c89afb16ac154ed817b45317dc",
    "apps/web/src/components/TableViewControls.vue":
      "f77a6b5b32f2eb850c50987e942ef4e81404e7d36fb4d7cb1f879ff60dc93122",
    "apps/web/src/components/ConfirmDialog.vue":
      "119e1e1504943377a42540c00f2e635b80a1b5c7cc3e44a099cad96d7aecc8dd",
    "apps/web/src/components/AuditedReasonDialog.vue":
      "431e13431dcfbaff643d17d7c708edb4c5e2c5e6cddc743b76144f0fd94ccd24",
    "apps/web/src/use-modal-dialog.ts":
      "df61e09f82df7a24176a1c71873e8d1cd9a4f72500659f9e8b6fbd93a6b9d745",
    "apps/web/src/ui/state-contract.ts":
      // 0711899a only renamed the not-found return action to the selection workspace.
      "42b528ffdc2a267624971f65b972fca61aac7d6d87c44e843f83a15cd297e1e5",
    // Current entrypoint from a7dbd797: removed the retired global CSS import.
    // Capture-time source hashes above remain bound to their original Git revision.
    "apps/web/src/main.ts": "e45e9dafaa6d839ad40b2d2d00ae3bb664d3a2a05c3444eb1c17614f7d08b3ab",
    "apps/web/src/styles.css": "e6ba0f5c4b3c06fa231cfb825ea08f3dc99a41ce8670c9e4f5bfb266480c6a43",
    "apps/web/src/styles/access-governance.css":
      "4d72fca094271626fa64c5f866b0a02e555e837787b77b9a24b4e763991af57c",
    "apps/web/src/styles/onboarding-navigation.css":
      // 06ae8f667 authorized commerce shell rebuild; original capture manifest remains unchanged.
      "84a4f304b611890f5f65fa018f15f21093c111e1022f6e4c917f25dbeba5be98",
    "apps/web/src/styles/platform-operations.css":
      // Collection layout/runtime-state releases, plus the restored 13px metadata floor.
      "50ca65a8885d42c7f958ed92c538ed5635035e47fb946dfc78157c3842b5f809",
    "apps/web/src/styles/platform-dashboard.css":
      // a7dbd797 published the reference overview; original capture stays immutable.
      "1931fd4ba9ffa040e6a1a99cbb64b2018e618aaae1805e772a75a4cff1d61cb0",
    "apps/web/src/design/tokens.css":
      "e519e16a6983f5cb1eb67cdb939efabe429a4dbbed4fe07b0f13a69bd3ce4278",
    "apps/web/src/accessibility.css":
      "f1b19e1c04ed9c6a963fac44edc12c32a8b324638d5f444b898144db2158e835",
    "apps/web/src/responsive-baselines.css":
      "8e1ea14910599ce87869bb18e02b031551a5bdf2b4423d169c6ded1eeb1cc829",
    "apps/web/src/signal-ledger.css":
      // Entry workspace removed retired tenancy overrides; see docs/selection-entry-workspace.md.
      "0ee6004a181ee0a70ded70807059b828ed46a374b11026dd37fb51ddc6143ac5",
  }),
});
const hash = (value) => createHash("sha256").update(value).digest("hex");
const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const at = (revision, file) =>
  execFileSync("git", ["show", `${revision}:${file}`], { encoding: "utf8" }).replaceAll(
    "\r\n",
    "\n",
  );

export function verifyResponsivePalette(source = read) {
  const revision = responsiveFocusRevision,
    current = source(revision.file),
    extracted = at(revision.paletteCommit, revision.file),
    palette = beforePublishedPresentation(revision.paletteFile, source(revision.paletteFile));
  assert.equal(
    hash(source(revision.paletteFile)),
    publishedPresentationRevisions[revision.paletteFile].current,
    "unreviewed overlay palette",
  );
  assert.equal(hash(current), revision.currentAfter, "unreviewed current responsive source");
  assert.equal(hash(extracted), revision.paletteAfter, "unreviewed extracted palette revision");
  assert.equal(hash(palette), revision.paletteSha256, "unreviewed overlay palette");
  // Only add the omitted notification scope; retain every prior selector and color byte.
  assert.equal(
    hash(palette.replace(",\n.responsive-filter-drawer--notifications", "")),
    revision.paletteBeforeNotifications,
    "notification scope must preserve the prior palette",
  );
  const values = new Map(
    [...palette.matchAll(/(--so-workspace-overlay-[\w-]+):\s*(#[0-9a-f]{6});/g)].map((match) => [
      match[1],
      match[2],
    ]),
  );
  const imported = '@import "../design/platform-overlay-tokens.css";\n\n';
  assert.equal(current.split(imported).length, 2, "one explicit palette import");
  const expanded = extracted
    .replace(imported, "")
    .replace(/var\((--so-workspace-overlay-[\w-]+)\)/g, (_, name) => {
      assert.ok(values.has(name), `missing palette role ${name}`);
      return values.get(name);
    });
  assert.equal(
    hash(expanded),
    revision.contentAfter,
    "palette extraction must preserve full prior source",
  );
  assert.equal(hash(at(revision.paletteBaseline, revision.file)), revision.contentAfter);
  return revision.paletteAfter;
}

export function verifyResponsiveFocusDependencies(source = read) {
  const revision = responsiveFocusRevision,
    manifest = "output/playwright/responsive-data-view-focus/evidence.json",
    evidence = JSON.parse(read(manifest));
  assert.deepEqual(evidence, JSON.parse(at(revision.focusCapture, manifest)));
  for (const [file, commit] of [
    ["apps/web/src/components/ConfirmDialog.vue", "af70b4344c4a"],
    ["apps/web/src/use-modal-dialog.ts", "c11b2d3ee3cf"],
  ])
    assert.equal(
      hash(at(commit, file)),
      revision.currentDependencyHashes[file],
      file + ": reviewed source revision",
    );
  for (const [file, fingerprint] of Object.entries(evidence.sourceHashes)) {
    assert.equal(hash(at(revision.focusCapture, file)), fingerprint, `${file}: capture source`);
    const currentExpected =
      file === revision.file
        ? revision.currentAfter
        : file === revision.tableControlsFile
          ? revision.tableControlsAfter
          : file === revision.reasonFile
            ? revision.reasonAfter
            : (revision.currentDependencyHashes[file] ?? fingerprint);
    const actual =
      file === platformDashboardCss
        ? expandPlatformDashboardCss(source(file), source(platformDashboardLayoutCss))
        : source(file);
    assert.equal(hash(actual), currentExpected, `${file}: unreviewed current dependency`);
  }
  return Object.keys(evidence.sourceHashes).length;
}

// Historical contract tables stay untouched. Permit only this explicitly tested revision,
// not arbitrary future source drift; every proposal still must recapture current source hashes.
export function responsiveFocusContractHash(file, expected) {
  const revision = responsiveFocusRevision;
  if (file !== revision.file) return expected;
  if (expected === revision.contentAfter) return verifyResponsivePalette();
  if (expected === revision.governanceAfter) {
    assert.equal(
      hash(
        execFileSync("git", ["show", `${revision.contentBaseline}:${file}`], {
          encoding: "utf8",
        }).replaceAll("\r\n", "\n"),
      ),
      revision.governanceAfter,
    );
    return verifyResponsivePalette();
  }
  if (expected === revision.after) {
    assert.equal(
      hash(
        execFileSync("git", ["show", `${revision.governanceBaseline}:${file}`], {
          encoding: "utf8",
        }).replaceAll("\r\n", "\n"),
      ),
      revision.after,
    );
    return verifyResponsivePalette();
  }
  assert.equal(expected, revision.before, "unknown historical responsive-view contract");
  assert.equal(
    hash(
      execFileSync("git", ["show", `${revision.baseline}:${file}`], {
        encoding: "utf8",
      }).replaceAll("\r\n", "\n"),
    ),
    revision.before,
  );
  const currentHash = verifyResponsivePalette();
  assert.match(read(file), /<slot name="desktop" :show="show"/);
  const lifecycle = JSON.parse(read("output/playwright/p38-shell-lifecycle/current/evidence.json"));
  assert.equal(lifecycle.mode, "current-regression");
  assert.equal(lifecycle.sourceHashes[file], revision.focusAfter);
  assert.equal(lifecycle.processesClosed, true);
  assert.equal(lifecycle.observations.length, 8);
  assert.ok(lifecycle.observations.every((v) => v.dialogs === 0 && v.appInert === false));
  const evidence = JSON.parse(read("output/playwright/responsive-data-view-focus/evidence.json"));
  assert.deepEqual(
    evidence,
    JSON.parse(
      at(revision.focusCapture, "output/playwright/responsive-data-view-focus/evidence.json"),
    ),
  );
  assert.equal(evidence.sourceHashes[file], revision.focusAfter);
  assert.equal(evidence.checks.length, 10);
  assert.equal(evidence.processesClosed, true);
  assert.equal(evidence.approval, "pending");
  verifyResponsiveFocusDependencies();
  for (const shot of evidence.screenshots)
    assert.equal(
      hash(readFileSync(`output/playwright/responsive-data-view-focus/${shot.file}`)),
      shot.sha256,
      shot.file,
    );
  return currentHash;
}
