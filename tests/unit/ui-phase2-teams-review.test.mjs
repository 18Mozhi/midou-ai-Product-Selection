import { readPreRebuildTeamsBoundary } from "../fixtures/pre-rebuild-teams-boundary.mjs";
import test from "node:test";
import {
  readPreSelectionRebuild,
  preSelectionRebuildSourceFiles,
  preSelectionRebuildPageSpecIds,
} from "../fixtures/pre-selection-rebuild-snapshot.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "@vue/compiler-sfc";
import { baseParse } from "@vue/compiler-dom";
import { scanSource } from "../../scripts/lib/ui-phase2-inventory.mjs";
import { validateActionReview } from "../../scripts/lib/ui-phase2-action-coverage.mjs";
import { validateReviewSurfaces } from "../../scripts/lib/ui-phase2-review-surfaces.mjs";
import { runContractAudit } from "../../scripts/audit-ui-phase2-contracts.mjs";
import { buildTeamsDesignData } from "../../scripts/lib/ui-phase2-teams-design-data.mjs";
import {
  teamsHistoricalCapture,
  assertTeamsCurrentSources,
} from "../../scripts/lib/ui-phase2-teams-historical-capture.mjs";
import {
  base,
  parentFile,
  childFile,
  dependencies,
  packageNames,
  buildTeamsReview,
  validateTeamsEvidenceBindings,
} from "../../scripts/build-ui-phase2-teams-review.mjs";

for (const name of packageNames) assertTeamsCurrentSources(name, readPreRebuildTeamsBoundary);
// Archived pre-rebuild review inputs. Current layout and writes have separate browser checks.
const sources = Object.fromEntries(dependencies.map((f) => [f, readPreSelectionRebuild(f)]));
const packages = new Map(
  packageNames.map((p) => [
    p,
    JSON.parse(readFileSync(`${base}/design/${p}/evidence.json`, "utf8")),
  ]),
);
const build = () => buildTeamsReview(sources, packages);
const copy = (v) => JSON.parse(JSON.stringify(v));
const context = {
  candidates: [parentFile, childFile].flatMap((f) => scanSource(sources[f], f).candidates),
  sourceHashes: build().surfaceReview.dependencyHashes,
  contracts: runContractAudit(
    readPreSelectionRebuild,
    preSelectionRebuildSourceFiles(),
    preSelectionRebuildPageSpecIds(),
  ).records,
  packages,
  files: new Set(build().actions.flatMap((a) => a.testReferences.map((r) => r.file))),
};
test("Archived pre-rebuild P33 current action review covers all 34 parent and child sites without counting function props as events", () => {
  const r = JSON.parse(readFileSync(`${base}/action-reviews/P33.json`, "utf8")),
    currentContext = {
      ...context,
      candidates: [parentFile, childFile].flatMap(
        (file) => scanSource(readPreSelectionRebuild(file), file).candidates,
      ),
      sourceHashes: r.sourceHashes,
      files: new Set(r.actions.flatMap((action) => action.testReferences.map((ref) => ref.file))),
    },
    result = validateActionReview(r, currentContext);
  assert.deepEqual(result, {
    pageId: "P33",
    actionApproval: "pending-user-review",
    visualApproval: "user-approved-remaining-pages-auto",
    sourceSites: 35,
    semanticGroups: 21,
    routeActions: 14,
    wiringGroups: 0,
    excludedGroups: 7,
    writeActions: 2,
    sourceAbsentProposals: 0,
    sourceInapplicableVisualSlots: 0,
    testEvidenceTypes: ["offline-proposal-check-not-Vue"],
    unmappedVisualSlots: 20,
  });
  assert.deepEqual(JSON.parse(readFileSync(`${base}/action-reviews/P33.json`, "utf8")), r);
  assert.equal(r.approval, "pending-user-review");
  const omitted = copy(r);
  omitted.actions.pop();
  assert.throws(() => validateActionReview(omitted, currentContext), /unmapped candidates/);
  const approved = copy(r);
  approved.approval = "approved";
  assert.throws(
    () => validateActionReview(approved, currentContext),
    /cannot grant action approval/,
  );
});
test("Archived pre-rebuild P33 41 business control variants and seven fields bind all catalog states and both viewports", () => {
  assert.deepEqual(validateTeamsEvidenceBindings(build(), packages), {
    controls: 44,
    sourceSignatures: 20,
    fields: 7,
    fieldStates: 49,
  });
  assert.deepEqual(
    build().proposalOnlyControls.map((c) => c.id),
    ["filters-closed", "filters-open"],
  );
  for (const type of ["control", "field", "signature", "package"]) {
    const r = build();
    if (type === "control")
      r.actions.find((a) => a.actionId === "OG-T-MEMBER").controlCatalogBindings.pop();
    if (type === "field") r.surfaceReview.inputs.at(-1).fieldEvidence.selector = "#wrong-member";
    if (type === "signature")
      r.actions.find(
        (a) => a.actionId === "OG-T-CREATE",
      ).controlCatalogBindings[0].sourceCandidateIds = [];
    if (type === "package") r.surfaceReview.inputs.at(-1).fieldEvidence.package = packageNames[0];
    assert.throws(() => validateTeamsEvidenceBindings(r, packages));
  }
});
test("Archived pre-rebuild P33 generic representative validation rejects catalog cross-action, selector, page, state and viewport forgery", () => {
  for (const type of ["action", "selector", "page", "state", "viewport", "proposal", "mixed"]) {
    const r = build(),
      e = copy(packages.get(packageNames[1]));
    const ref = r.actions.find((a) => a.actionId === "OG-T-CREATE").visualStateReferences.focus;
    if (type === "action") ref.catalogControlId = "assign";
    if (type === "selector") ref.selector = "#wrong";
    if (type === "page") r.pageId = "P32";
    if (type === "state") ref.scene = "create-hover";
    if (type === "viewport")
      e.screenshots = e.screenshots.filter((s) => !(s.scene === "create-focus" && s.width === 390));
    if (type === "proposal") ref.catalogControlId = "filters-open";
    if (type === "mixed") ref.pageId = "P33";
    assert.throws(() =>
      validateActionReview(r, {
        ...context,
        packages: new Map([...packages, [packageNames[1], e]]),
      }),
    );
  }
});
test("Archived pre-rebuild P33 nonrepresentative control and field scenes cannot silently lose mobile coverage", () => {
  for (const [pkg, scene] of [
    [packageNames[1], "remove-archived-focus"],
    [packageNames[2], "member-locked"],
    [packageNames[2], "composition-member-missing"],
  ]) {
    const e = copy(packages.get(pkg));
    e.screenshots = e.screenshots.filter((s) => !(s.scene === scene && s.width === 390));
    assert.throws(
      () => validateTeamsEvidenceBindings(build(), new Map([...packages, [pkg, e]])),
      /missing exact scene/,
    );
  }
});
test("Archived pre-rebuild P33 thirteen models and three containers preserve one shared dialog versus inline creation", () => {
  assert.deepEqual(validateReviewSurfaces(build().surfaceReview, { sources, packages }), {
    callerFiles: 2,
    localModelBindings: 13,
    reviewedInputBindings: 13,
    sourceCallerContainers: 3,
    callerContainers: 3,
    consumerVariants: 14,
    runtimeAcceptance: "unproven",
  });
  for (const key of ["inputs", "containers"]) {
    const r = build();
    r.surfaceReview[key].pop();
    assert.throws(() => validateReviewSurfaces(r.surfaceReview, { sources, packages }));
  }
  assert.equal(build().sharedReasonInput.maximumLength, null);
  assert.match(sources[dependencies[2]], /:maxlength="maximumLength"/);
  assert.match(sources[dependencies[2]], /maximumLength\?: number/);
  assert.throws(
    () => buildTeamsReview({ ...sources, [childFile]: sources[childFile] + "\n" }, packages),
    /stale team source/,
  );
});
function bindings(source) {
  let found;
  const visit = (n) => {
    if (n.type === 1 && n.tag === "OrganizationTeamPanel") found = n;
    for (const c of n.children || []) visit(c);
  };
  visit(baseParse(parse(source).descriptor.template.content));
  assert.ok(found);
  return Object.fromEntries(
    found.props
      .filter((p) => p.type === 7 && p.name === "bind")
      .map((p) => [p.arg.content, p.exp.content]),
  );
}
test("Archived pre-rebuild P33 actual function props and data/busy bindings match the registered child consumers", () => {
  const r = build(),
    actual = bindings(sources[parentFile]);
  assert.deepEqual(actual, {
    teams: "data?.teams ?? []",
    members: "data?.members ?? []",
    busy: "busy",
    refreshing: "refreshing || teamRecoveryRefreshing",
    "create-refresh-failure": "teamCreateReadFailure",
    "create-team": "createTeam",
    "refresh-team-list": "retryTeamListAfterCreate",
    "perform-member-action": "teamMemberAction",
  });
  for (const p of r.functionProps) {
    assert.equal(actual[p.attribute], p.handler);
    assert.ok(sources[childFile].includes(p.consumer + "("));
  }
  assert.equal(
    bindings(
      sources[parentFile].replace(':create-team="createTeam"', ':create-team="createWorkspace"'),
    )["create-team"],
    "createWorkspace",
  );
});
test("Archived pre-rebuild P33 extracted behavior verifies real write contracts while retaining explicit unresolved OG-G02", async () => {
  const data = await buildTeamsDesignData(process.cwd());
  assert.equal(data.sourceChecks.length, 5);
  assert.ok(data.sourceChecks.some((s) => s.includes("OG-G02")));
  assert.ok(data.sourceChecks.some((s) => s.includes("no expected_version")));
  assert.ok(build().compositionGaps.some((s) => s.includes("OG-G02")));
});
