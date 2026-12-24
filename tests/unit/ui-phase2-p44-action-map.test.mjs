import assert from "node:assert/strict";
import test from "node:test";
import {
  readPreSelectionRebuild,
  preSelectionRebuildSourceFiles,
  preSelectionRebuildPageSpecIds,
} from "../fixtures/pre-selection-rebuild-snapshot.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { scanSource } from "../../scripts/lib/ui-phase2-inventory.mjs";
import { validateActionReview } from "../../scripts/lib/ui-phase2-action-coverage.mjs";
import { validateReviewSurfaces } from "../../scripts/lib/ui-phase2-review-surfaces.mjs";
import { runContractAudit } from "../../scripts/audit-ui-phase2-contracts.mjs";

const base = "design-plans/ui-phase-2-2026-09-07";
const review = JSON.parse(readFileSync(`${base}/action-reviews/P44.json`, "utf8"));
const sources = Object.fromEntries(
  Object.keys(review.sourceHashes).map((file) => [file, readPreSelectionRebuild(file)]),
);
const sourceHashes = Object.fromEntries(
  Object.entries(sources).map(([file, source]) => [
    file,
    createHash("sha256").update(source).digest("hex"),
  ]),
);
const candidates = Object.entries(sources).flatMap(
  ([file, source]) => scanSource(source, file).candidates,
);
const packages = new Map([
  [
    "user-admin-direction-c",
    JSON.parse(readFileSync(`${base}/design/user-admin-direction-c/evidence.json`, "utf8")),
  ],
]);
const files = new Set(
  review.actions.flatMap((action) => action.testReferences.map((reference) => reference.file)),
);
const context = {
  candidates,
  sourceHashes,
  contracts: runContractAudit(
    readPreSelectionRebuild,
    preSelectionRebuildSourceFiles(),
    preSelectionRebuildPageSpecIds(),
  ).records,
  packages,
  files,
};

test("P44 maps every current admins-route source candidate without granting action approval", () => {
  const result = validateActionReview(review, context);
  assert.equal(result.sourceSites, 73);
  assert.equal(review.route, "/platform-admin/admins");
  assert.equal(review.visualApproval, "user-approved-remaining-pages-auto");
  assert.equal(review.actionApproval, "pending-user-review");
  assert.equal(
    candidates.some((candidate) => candidate.file.endsWith("PlatformUserRecords.vue")),
    false,
  );
  assert.equal(
    review.actions.some((action) => action.actionId === "PA44-ROLE-RESET"),
    true,
  );
  assert.equal(
    review.actions.find((action) => action.actionId === "PA44-ROLE-RESET").kind,
    "local",
  );
});

test("P44 preserves shared dialog and detail scope as unaccepted local evidence", () => {
  const result = validateReviewSurfaces(review.surfaceReview, { sources, packages });
  assert.equal(result.runtimeAcceptance, "unproven");
  assert.equal(review.dialogs.kind, "local-callers-and-listed-shared-only");
  assert.match(review.compositionGaps.join(" "), /真实RBAC/u);
  assert.match(review.surfaceReview.sharedRemaining.join(" "), /完整消费者/u);
});
