import {
  readPreSelectionRebuild,
  preSelectionRebuildSourceFiles,
  preSelectionRebuildPageSpecIds,
} from "../fixtures/pre-selection-rebuild-snapshot.mjs";
import test from "node:test";
import { readCaptureSourceRevision } from "../../scripts/lib/ui-phase2-token-copy-baseline.mjs";
import { assertCaptureSource } from "../../scripts/lib/ui-phase2-capture-source-compatibility.mjs";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parse } from "@vue/compiler-sfc";
import { baseParse } from "@vue/compiler-dom";
import { scanSource } from "../../scripts/lib/ui-phase2-inventory.mjs";
import { validateActionReview } from "../../scripts/lib/ui-phase2-action-coverage.mjs";
import { validateReviewSurfaces } from "../../scripts/lib/ui-phase2-review-surfaces.mjs";
import { runContractAudit } from "../../scripts/audit-ui-phase2-contracts.mjs";
import {
  base,
  parentFile,
  childFile,
  failureFile,
  historicalDependencies,
  readFeedbackFile,
  dependencies,
  routeLifecycleEvidence,
  packageNames,
  buildOrgApprovalsReview,
  validateOrgApprovalsBindings,
  readOrgApprovalsReviewInputs,
  proposalSourceCommit,
  currentRouteEvidence,
} from "../../scripts/build-ui-phase2-org-approvals-review.mjs";

const { packages } = readOrgApprovalsReviewInputs();
const sources = Object.fromEntries(
  dependencies.map((file) => [file, readPreSelectionRebuild(file)]),
);
const build = () => buildOrgApprovalsReview(sources, packages);
const context = {
  candidates: dependencies.flatMap((f) => scanSource(sources[f], f).candidates),
  sourceHashes: build().sourceHashes,
  contracts: runContractAudit(
    readPreSelectionRebuild,
    preSelectionRebuildSourceFiles(),
    preSelectionRebuildPageSpecIds(),
  ).records,
  packages,
  files: new Set(build().actions.flatMap((a) => a.testReferences.map((r) => r.file))),
};
const copy = (v) => JSON.parse(JSON.stringify(v));
test("Archived P34 maps all33 source sites into8 read-only page actions,one forwarding and5 exclusions", () => {
  const review = build(),
    r = validateActionReview(review, context);
  assert.equal(r.sourceSites, 33);
  assert.equal(r.semanticGroups, 14);
  assert.equal(r.routeActions, 8);
  assert.equal(r.wiringGroups, 1);
  assert.equal(r.excludedGroups, 5);
  assert.equal(r.writeActions, 0);
  assert.deepEqual(JSON.parse(readFileSync(`${base}/action-reviews/P34.json`, "utf8")), review);
  assert.equal(review.visualApproval, "user-approved-remaining-pages-auto");
  assert.equal(review.approval, "pending-user-review");
  const missing = build();
  missing.actions.find((a) => a.actionId === "OG-TECH").sourceCandidateIds.pop();
  assert.throws(() => validateActionReview(missing, context));
  const promoted = build();
  promoted.approval = "approved";
  assert.throws(() => validateActionReview(promoted, context), /cannot grant action approval/);
  const forward = build();
  forward.actions.find((a) => a.kind === "wiring").forwardBindings[0].handler =
    "load({ background: true })";
  assert.throws(() => validateActionReview(forward, context), /forward event omitted or changed/);
});

test("Archived P34 distinguishes25 existing control variants,7 historical proposal controls and one mobile implementation", () => {
  assert.deepEqual(validateOrgApprovalsBindings(build(), packages), {
    controls: 25,
    proposalOnlyControls: 7,
    sourceSites: 33,
    fields: 10,
    fieldStates: 67,
    fieldCompositions: 8,
    parentStates: 17,
  });
  for (const mutate of [
    (r) => r.actions.find((a) => a.actionId === "OG-A-VIEW").controlCatalogBindings.pop(),
    (r) =>
      r.actions
        .find((a) => a.actionId === "OG-REFRESH")
        .controlCatalogBindings[0].sourceCandidateIds.splice(0, 1),
    (r) => r.proposalOnlyControls.find((c) => c.id === "back-directory").widths.push(1440),
    (r) => r.implementedBindings[0].widths.push(1440),
    (r) =>
      (r.surfaceReview.inputs.find((i) => i.file === childFile).fieldEvidence.selector = "#wrong"),
    (r) => (r.surfaceReview.inputs.at(-1).fieldEvidence.states.focus = "template-query-focus"),
    (r) => (r.parentStates.find((s) => s.id === "background-permission-forbidden").replace = false),
    (r) => r.fieldCompositions.pop(),
  ]) {
    const r = copy(build());
    mutate(r);
    assert.throws(() => validateOrgApprovalsBindings(r, packages));
  }
  const missingShot = new Map([...packages].map(([k, v]) => [k, copy(v)]));
  missingShot.get(packageNames[1]).screenshots = missingShot
    .get(packageNames[1])
    .screenshots.filter((s) => s.file !== "back-directory-focus-390.png");
  assert.throws(() => validateOrgApprovalsBindings(build(), missingShot), /missing exact image/);
});

test("Archived P34 registers16 model sites but excludes6 parent fields and does not invent local dialogs", () => {
  const r = build();
  assert.deepEqual(validateReviewSurfaces(r.surfaceReview, { sources, packages }), {
    callerFiles: 4,
    localModelBindings: 16,
    reviewedInputBindings: 16,
    sourceCallerContainers: 2,
    callerContainers: 2,
    consumerVariants: 2,
    runtimeAcceptance: "unproven",
  });
  assert.equal(r.surfaceReview.inputs.filter((i) => i.file === childFile).length, 10);
  assert.ok(
    r.surfaceReview.inputs
      .filter((i) => i.file === parentFile)
      .every((i) => i.meaning.includes("排除")),
  );
  assert.deepEqual(
    r.surfaceReview.containers.map((c) => [c.tag, c.variants[0].evidenceScope]),
    [
      ["form", "route-excluded-reference"],
      ["AuditedReasonDialog", "route-excluded-reference"],
    ],
  );
  assert.match(r.dialogs.remaining, /P34无业务弹窗/);
  const changed = copy(r);
  changed.surfaceReview.containers[1].shape = "inline-aside";
  assert.throws(
    () => validateReviewSurfaces(changed.surfaceReview, { sources, packages }),
    /shape mismatch/,
  );
});

test("Archived P34 pass-through props and zero child emits are checked against actual SFC AST", () => {
  const root = baseParse(parse(sources[parentFile]).descriptor.template.content),
    found = [];
  function visit(n) {
    if (n.type === 1 && n.tag === "OrganizationApprovalPanel") found.push(n);
    for (const c of n.children ?? []) visit(c);
  }
  visit(root);
  assert.equal(found.length, 1);
  const node = found[0],
    record = build().propBindings[0];
  assert.deepEqual(
    Object.fromEntries(
      node.props
        .filter((p) => p.type === 7 && p.name === "bind")
        .map((p) => [p.arg.content, p.exp.content]),
    ),
    record.props,
  );
  assert.deepEqual(
    node.props.filter((p) => p.type === 7 && p.name === "on"),
    record.events,
  );
  assert.equal(
    node.props.find((p) => p.type === 7 && p.name === "else-if").exp.content,
    "view === 'approvals'",
  );
  assert.doesNotMatch(sources[childFile], /defineEmits|\bfetch\(/);
  assert.match(sources[failureFile], /emit\('reload'\)/);
  assert.match(sources[readFeedbackFile], /emit\('reload'\)/);
});

test("Archived P34 implementation evidence and narrow approval records resolve without promoting design packages", () => {
  const r = build();
  for (const ref of r.implementationEvidence) {
    assert.ok(existsSync(`${base}/${ref.review}`));
    const e = JSON.parse(readFileSync(ref.evidence, "utf8"));
    const legacy = {
      "output/playwright/p34-first-failure-vue/evidence.json":
        "d2d566c2fceeef6ab1754f409475e2cf7582b8ef",
      "output/playwright/p34-mobile-template-filters/evidence.json": proposalSourceCommit,
      "output/playwright/p34-rate-limit-vue/evidence.json": proposalSourceCommit,
    };
    assert.equal(ref.asOfCommit ?? undefined, legacy[ref.evidence]);
    if (ref.snapshotKind === "immutable-captured-worktree-not-commit") {
      assert.equal(ref.evidence, routeLifecycleEvidence);
      for (const file of historicalDependencies) assert.ok(e.sourceHashes[file]);
      continue;
    }
    if (!ref.asOfCommit)
      assert.ok(
        [currentRouteEvidence, "output/playwright/p34-parent-read-states/evidence.json"].includes(
          ref.evidence,
        ),
      );
    for (const [f, h] of Object.entries(e.sourceHashes)) {
      const source = ref.asOfCommit
        ? execFileSync("git", ["show", `${ref.asOfCommit}:${f}`], { encoding: "utf8" })
        : readCaptureSourceRevision(f, h);
      assertCaptureSource(f, source, h);
    }
  }
  for (const file of r.approvalRecords) assert.ok(existsSync(`${base}/${file}`));
  assert.equal(packages.get(packageNames[3]).approval, "pending-concrete-parent-section-review");
  assert.ok(r.proposalOnlyControls.some((c) => c.id === "template-clear-empty"));
  assert.deepEqual(r.implementedBindings[0].widths, [390]);
});

test("Archived P34 maps current bindings separately from immutable proposal snapshots", () => {
  const r = build();
  assert.equal(r.propBindings[0].props["owner-path"], "props.routePath");
  assert.ok(
    r.implementationEvidence.some(
      (ref) => ref.evidence === currentRouteEvidence && !ref.asOfCommit,
    ),
  );
  assert.ok(
    r.implementationEvidence.some(
      (ref) =>
        ref.evidence === routeLifecycleEvidence &&
        ref.snapshotKind === "immutable-captured-worktree-not-commit",
    ),
  );
  assert.ok(r.approvalRecords.includes("P34-PERMISSION-VUE-C-APPROVAL.md"));
  assert.ok(r.limits.some((text) => text.includes(proposalSourceCommit)));
  assert.equal(r.approval, "pending-user-review");
  for (const file of dependencies)
    assert.throws(
      () =>
        buildOrgApprovalsReview(
          { ...sources, [file]: sources[file] + "\n<!-- changed -->" },
          packages,
        ),
      /stale current P34 evidence/,
    );
  const changed = new Map([...packages].map(([key, value]) => [key, copy(value)]));
  changed.get(packageNames[0]).sourceHashes[childFile] = "deadbeef".repeat(8);
  assert.throws(() => buildOrgApprovalsReview(sources, changed), /stale historical P34 proposal/);
});
