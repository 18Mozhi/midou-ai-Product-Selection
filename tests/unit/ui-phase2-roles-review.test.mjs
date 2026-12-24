import { assertCaptureSourceRevision } from "../../scripts/lib/ui-phase2-token-copy-baseline.mjs";
import test from "node:test";
import {
  readPreSelectionRebuild,
  preSelectionRebuildSourceFiles,
  preSelectionRebuildPageSpecIds,
} from "../fixtures/pre-selection-rebuild-snapshot.mjs";
import { verifyResponsiveFocusDependencies } from "../../scripts/lib/ui-phase2-responsive-focus-contract.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import ts from "typescript";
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
  dependencies,
  buildRolesReview as buildReview,
} from "../../scripts/build-ui-phase2-roles-review.mjs";

const sources = Object.fromEntries(
  dependencies.map((file) => [file, readPreSelectionRebuild(file)]),
);
const evidence = JSON.parse(readFileSync(`${base}/design/roles-direction-c/evidence.json`, "utf8"));
const controlsEvidence = JSON.parse(
  readFileSync(`${base}/design/roles-controls-direction-c/evidence.json`, "utf8"),
);
const fieldEvidence = JSON.parse(
  readFileSync(`${base}/design/roles-fields-direction-c/evidence.json`, "utf8"),
);
const buildRolesReview = (sources, evidence) =>
  buildReview(sources, evidence, controlsEvidence, fieldEvidence);
test(
  "P31 captured controls and extension evidence bind twenty-two Vue screenshots separately from production acceptance",
  { skip: !existsSync("output/playwright/p31-approved-controls-review/evidence.json") },
  () => {
    const entry = buildRolesReview(sources, evidence).actualVueControlEvidence;
    const proof = JSON.parse(readFileSync(entry.evidence, "utf8"));
    assert.equal(proof.checks.length, 54);
    assert.equal(proof.screenshots.length, 22);
    assert.match(entry.scope, /actual Vue and production acceptance remain pending/);
    // Current focus dependencies have their own exact binding. Historical role
    // screenshots cannot attest the later organization-profile CSS fix.
    verifyResponsiveFocusDependencies();
    for (const [file, expected] of Object.entries(proof.sourceHashes)) {
      assertCaptureSourceRevision(file, readPreSelectionRebuild(file), expected);
    }
    const directory = entry.evidence.slice(0, -"evidence.json".length);
    const scenes = [
      "keyboard-focus",
      "disabled-reset",
      "selected-disabled",
      "revoke-confirm",
      "revoke-disabled",
      "neighbor-dialog-unchanged",
      "extension-default",
      "extension-not-later",
      "extension-corrected",
      "extension-pending",
      "extension-failed",
    ];
    assert.deepEqual(
      proof.screenshots.map((shot) => shot.file).sort(),
      [1440, 390].flatMap((width) => scenes.map((scene) => `${width}-${scene}.png`)).sort(),
    );
    for (const shot of proof.screenshots)
      assert.equal(
        createHash("sha256")
          .update(readFileSync(directory + shot.file))
          .digest("hex"),
        shot.sha256,
      );
  },
);
const packages = new Map([
  ["roles-direction-c", evidence],
  ["roles-controls-direction-c", controlsEvidence],
  ["roles-fields-direction-c", fieldEvidence],
]);
const context = {
  candidates: [parentFile, childFile].flatMap((f) => scanSource(sources[f], f).candidates),
  sourceHashes: Object.fromEntries(
    Object.entries(sources).map(([f, s]) => [f, createHash("sha256").update(s).digest("hex")]),
  ),
  contracts: runContractAudit(
    readPreSelectionRebuild,
    preSelectionRebuildSourceFiles(),
    preSelectionRebuildPageSpecIds(),
  ).records,
  packages,
  files: new Set([
    "scripts/verify-ui-phase2-roles-c.mjs",
    "scripts/verify-ui-phase2-roles-controls-c.mjs",
  ]),
};
const review = () => JSON.parse(readFileSync(`${base}/action-reviews/P31.json`, "utf8"));
const plain = (v) => JSON.parse(JSON.stringify(v));

test("Archived P31 covers 34 sites with 20 actions and six exact forwards without implying production acceptance", () => {
  const r = review(),
    result = validateActionReview(r, context);
  assert.equal(result.sourceSites, 34);
  assert.equal(result.semanticGroups, 26);
  assert.equal(result.routeActions, 20);
  assert.equal(result.writeActions, 3);
  assert.equal(result.wiringGroups, 1);
  assert.equal(result.excludedGroups, 5);
  assert.equal(result.unmappedVisualSlots, 44);
  const wire = r.actions.find((a) => a.kind === "wiring");
  assert.equal(wire.forwardBindings.length, 6);
  assert.equal(wire.forwardsTo.length, 8);
  assert.deepEqual(r, buildRolesReview(sources, evidence));
});
test("Archived P31 preserves explicit F04 source semantics rather than deriving them from button text", () => {
  for (const a of review().actions)
    for (const id of a.sourceCandidateIds)
      assert.ok(
        context.contracts.some(
          (r) =>
            r.candidateId === id &&
            r.document !== review().contract &&
            ["identity-current", "line-moved"].includes(r.status) &&
            a.priorContractKeys.some((key) => r.claim.includes(key)),
        ),
        id,
      );
});
test("Archived P31 registers 20 models, one controlled type and shared reason separately", () => {
  const r = review(),
    result = validateReviewSurfaces(r.surfaceReview, { sources, packages });
  assert.equal(result.localModelBindings, 20);
  assert.equal(result.callerContainers, 4);
  assert.equal(result.consumerVariants, 20);
  const values = [];
  function visit(n) {
    if (n.type === 1 && ["input", "textarea", "select"].includes(n.tag)) {
      const binding = n.props.find(
        (p) => p.type === 7 && p.name === "bind" && p.arg?.content === "value",
      );
      // Checkbox :value=action is an option value, not a controlled field.
      if (binding && !n.props.some((p) => p.type === 7 && p.name === "model"))
        values.push(binding.exp.content);
    }
    for (const c of n.children ?? []) visit(c);
  }
  visit(baseParse(parse(sources[childFile]).descriptor.template.content));
  assert.deepEqual(
    values,
    r.controlledInputs.map((i) => i.value),
  );
  assert.equal(r.sharedReasonInput.maximumLength, null);
  assert.doesNotMatch(sources[parentFile], /<AuditedReasonDialog[\s\S]*?maximumLength=/);
  assert.match(sources[childFile], /v-model.trim="grantForm.reason"/);
  assert.match(sources[childFile], /maxlength="500"/);
});
test("Archived P31 rejects omitted identities, changed wiring, fields and invented approval while tracking current source separately", () => {
  for (const mutation of ["omit", "handler", "target", "approval"]) {
    const r = review(),
      wire = r.actions.find((a) => a.kind === "wiring");
    if (mutation === "omit") r.actions.pop();
    if (mutation === "handler") wire.forwardBindings[0].handler = "invented";
    if (mutation === "target") wire.forwardsTo.push("unknown");
    if (mutation === "approval") r.approval = "approved";
    assert.throws(() => validateActionReview(r, context));
  }
  const r = review();
  r.surfaceReview.inputs.pop();
  assert.throws(
    () => validateReviewSurfaces(r.surfaceReview, { sources, packages }),
    /input omissions/,
  );
  const drifted = buildRolesReview(
    { ...sources, [childFile]: sources[childFile] + "\n<!-- drift -->" },
    evidence,
  );
  assert.notEqual(drifted.sourceHashes[childFile], review().sourceHashes[childFile]);
  assert.equal(
    evidence.sourceHashes[childFile],
    "aaaf903611aad9a0af38a2da040780c1904003841aa63a2b9faaa6a47d002415",
  );
});
test("Archived P31 keeps 48 contextual images distinct from 76 exact representative references and 44 missing slots", () => {
  assert.equal(evidence.screenshots.length, 48);
  for (const a of review().actions.filter((a) => !["wiring", "excluded"].includes(a.kind))) {
    if (["OG-REFRESH", "OG-RETRY"].includes(a.actionId)) {
      assert.ok(Object.values(a.visualStates).every((v) => v === "not-mapped"));
      assert.equal(a.visualStateReferences, undefined);
    } else
      assert.ok(
        Object.values(a.visualStateReferences).every(
          (ref) => ref.package === "roles-controls-direction-c",
        ),
      );
  }
  const missing = structuredClone(evidence);
  missing.screenshots = missing.screenshots.filter(
    (s) => !(s.scene === "revoke" && (s.width ?? s.viewport.width) === 390),
  );
  assert.throws(
    () =>
      validateActionReview(review(), {
        ...context,
        packages: new Map([...packages, ["roles-direction-c", missing]]),
      }),
    /missing scene\/viewport/,
  );
});

test("Archived P31 control catalog covers 42 controls, 18 representatives and 24 variants without inventing enabled pages", () => {
  const e = controlsEvidence;
  assert.equal(Object.keys(e.controlReferences).length, 42);
  assert.equal(Object.keys(e.actionVisualReferences).length, 18);
  assert.equal(Object.keys(e.controlVariantReferences).length, 24);
  assert.equal(e.screenshots.length, 378);
  assert.equal(e.checks.length, 378);
  assert.equal(e.interactions.length, 78);
  assert.equal(
    Object.values(e.actionVisualReferences).reduce(
      (n, ref) => n + Object.keys(ref.states).length,
      0,
    ),
    76,
  );
  assert.equal(
    Object.values(e.controlVariantReferences).reduce(
      (n, ref) => n + Object.keys(ref.states).length,
      0,
    ),
    113,
  );
  for (const id of ["page-prev", "page-next", "create-no-actions"])
    assert.deepEqual(Object.keys(e.controlReferences[id].states), ["disabled"]);
  assert.deepEqual(Object.keys(e.controlReferences["resource-type"].states), [
    "default",
    "hover",
    "focus",
  ]);
  for (const part of ["confirm", "cancel", "close"])
    assert.equal(e.controlReferences[`reason-${part}`].states.busy, undefined);
});
test("Archived P31 offline control evidence preserves capture-time hashes and exact selector states", () => {
  const dir = `${base}/design/roles-controls-direction-c`;
  assert.notEqual(controlsEvidence.sourceHashes[parentFile], review().sourceHashes[parentFile]);
  assert.equal(
    controlsEvidence.sourceHashes[parentFile],
    "3a7cb53678305b9699614f67e180d3c75f283f60e1831f3f7cf748a1577fec93",
  );
  for (const shot of controlsEvidence.screenshots) {
    assert.equal(
      createHash("sha256")
        .update(readFileSync(`${dir}/${shot.file}`))
        .digest("hex"),
      shot.sha256,
    );
    assert.ok(
      controlsEvidence.checks.some(
        (c) =>
          `P31-${c.id}` === shot.control.key &&
          c.state === shot.control.state &&
          c.width === shot.width,
      ),
    );
  }
  const missing = structuredClone(controlsEvidence);
  missing.screenshots = missing.screenshots.filter(
    (s) => s.scene !== "reason-confirm-focus" || s.width !== 390,
  );
  assert.throws(
    () =>
      validateActionReview(review(), {
        ...context,
        packages: new Map([...packages, ["roles-controls-direction-c", missing]]),
      }),
    /missing scene\/viewport/,
  );
});
test("Archived P31 selected and available variants are explicit while click counters are not backend acceptance", () => {
  for (const prefix of [
    "section-roles",
    "section-scopes",
    "section-grants",
    "role-auditor",
    "role-organization_admin",
    "status-all",
    "status-active",
    "status-expired",
    "status-revoked",
  ]) {
    assert.equal(controlsEvidence.controlReferences[`${prefix}-selected`].selected, true);
    assert.equal(controlsEvidence.controlReferences[`${prefix}-available`].selected, false);
  }
  assert.ok(
    controlsEvidence.interactions.every(
      (i) => i.outcome === "passed-offline-input-demo-not-Vue-or-API",
    ),
  );
  assert.equal(review().approval, "user-approved-remaining-pages-auto");
});

const ref = (value) => ({ value });
test("Archived P31 fields bind all sixteen sources and nine combinations without implying production acceptance", () => {
  const e = fieldEvidence,
    r = review();
  assert.equal(Object.keys(e.fieldVisualReferences).length, 16);
  assert.equal(e.checks.length, 184);
  assert.equal(e.screenshots.length, 202);
  assert.equal(e.combinations.length, 9);
  assert.equal(e.interactions.length, 18);
  const expected = [
    ...r.surfaceReview.inputs.filter((i) => i.file === childFile).map((i) => i.binding),
    r.controlledInputs[0].value,
    r.sharedReasonInput.binding,
  ];
  assert.deepEqual(Object.keys(e.fieldVisualReferences).sort(), expected.sort());
  for (const input of r.surfaceReview.inputs.filter((i) => i.file === childFile))
    assert.deepEqual(input.visualReferences, {
      package: "roles-fields-direction-c",
      ...e.fieldVisualReferences[input.binding],
    });
  assert.deepEqual(r.controlledInputs[0].visualReferences, {
    package: "roles-fields-direction-c",
    ...e.fieldVisualReferences["grantForm.resource_type"],
  });
  assert.deepEqual(r.sharedReasonInput.visualReferences, {
    package: "roles-fields-direction-c",
    ...e.fieldVisualReferences.reason,
  });
  assert.equal(r.approval, "user-approved-remaining-pages-auto");
});
test("Archived P31 field evidence preserves capture-time source hashes and screenshot fingerprints", () => {
  assert.notEqual(fieldEvidence.sourceHashes[parentFile], review().sourceHashes[parentFile]);
  assert.equal(
    fieldEvidence.sourceHashes[parentFile],
    "3a7cb53678305b9699614f67e180d3c75f283f60e1831f3f7cf748a1577fec93",
  );
  for (const s of fieldEvidence.screenshots)
    assert.equal(
      createHash("sha256")
        .update(readFileSync(`${base}/design/roles-fields-direction-c/${s.file}`))
        .digest("hex"),
      s.sha256,
    );
  const missing = structuredClone(fieldEvidence);
  missing.screenshots = missing.screenshots.filter(
    (s) => s.scene !== "extend-not-later-form" || s.width !== 390,
  );
  assert.throws(
    () =>
      validateReviewSurfaces(review().surfaceReview, {
        sources,
        packages: new Map([...packages, ["roles-fields-direction-c", missing]]),
      }),
    /missing consumer scene\/viewport/,
  );
});
test("Archived P31 field checks distinguish shared501, invitation-free grant reasons500 and existing expiry rejection", () => {
  for (const width of [1440, 390]) {
    const c = (id, state) =>
      fieldEvidence.checks.find((c) => c.id === id && c.state === state && c.width === width);
    assert.equal(c("revoke-reason", "long").metrics.invalid, false);
    assert.equal(c("revoke-reason", "short").metrics.invalid, true);
    assert.equal(c("create-reason", "limit").metrics.invalid, false);
    assert.equal(c("extend-reason", "spaces").metrics.invalid, true);
    assert.equal(c("extend-expiry", "not-extended").metrics.invalid, true);
    assert.equal(c("resource-id", "invalid").metrics.invalid, true);
    assert.equal(c("grant-actions", "none").metrics.invalid, true);
  }
  assert.ok(fieldEvidence.checks.every((c) => c.metrics.help && !c.metrics.disabled));
});
test("Archived P31 fixture-only controls do not claim extra workspaces, all OS popups or server acceptance", () => {
  const e = fieldEvidence.fieldVisualReferences;
  assert.deepEqual(Object.keys(e["grantForm.workspace_id"].states), ["default", "hover", "focus"]);
  for (const value of ["task", "opportunity", "competitor", "sourcing"])
    assert.ok(e["grantForm.resource_type"].states[value]);
  for (const value of ["own", "team", "workspace", "organization"])
    assert.ok(e.scopeFilter.states[value]);
  assert.equal(e["grantForm.resource_type"].states.pressed, undefined);
  assert.ok(
    fieldEvidence.interactions.every((i) => i.outcome === "offline-field-combination-only"),
  );
});
const computed = (fn) => ({
  get value() {
    return fn();
  },
});
function run(code, bindings) {
  const box = { exports: {}, ...bindings };
  vm.runInNewContext(
    ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    box,
  );
  return box.exports;
}
const frozen = Date.parse("2026-08-28T10:00:00.000Z");
class ReviewDate extends Date {
  constructor(...args) {
    super(...(args.length ? args : [frozen]));
  }
  static now() {
    return frozen;
  }
}
function childHarness() {
  const box = { window: {} };
  vm.runInNewContext(readFileSync(`${base}/design/roles-direction-c/data.js`, "utf8"), box);
  const d = plain(box.window.SCOUTOPS_ROLE_DESIGN);
  const props = {
    ...d,
    grants: [d.grant],
    workspaces: [d.workspace],
    grantMeta: { total: 1, limit: 20, page: 1 },
    grantCounts: { active: 1, expired: 0, revoked: 0 },
    capabilities: ["organization:manage", "membership:manage", "audit:read"],
    grantTargets: d.members.filter((m) => d.grantTargets.includes(m.id)),
    capabilityText: (v) =>
      ({
        "organization:manage": "管理组织",
        "membership:manage": "管理成员",
        "audit:read": "审计记录",
        "opportunity:read": "查看机会",
        "opportunity:decide": "采纳机会",
      })[v] ?? v,
  };
  const script = parse(sources[childFile]).descriptor.scriptSetup.content;
  const ast = ts.createSourceFile("child.ts", script, ts.ScriptTarget.Latest, true);
  const watches = [];
  const exposed = [
    "roleQuery",
    "filteredRoles",
    "selectedRole",
    "selectedRoleCode",
    "capabilityQuery",
    "capabilityGroup",
    "filteredCapabilities",
    "scopeCounts",
    "scopeQuery",
    "scopeFilter",
    "filteredScopeMembers",
    "grantQuery",
    "filteredGrants",
    "selectedGrant",
    "grantMutation",
    "minGrantExpiry",
    "maxGrantExpiry",
    "minMutationExpiry",
    "mutationExpiryError",
    "canManage",
  ];
  const h = run(
    ast.statements
      .filter((n) => !ts.isImportDeclaration(n))
      .map((n) => n.getFullText(ast))
      .join("\n") + `\nexport {${exposed.join(",")}}`,
    {
      ref,
      computed,
      Date: ReviewDate,
      defineProps: () => props,
      defineEmits: () => () => {},
      watch: (source, cb, opts) => {
        watches.push({ source, cb });
        if (opts?.immediate) cb(typeof source === "function" ? source() : source.value);
      },
    },
  );
  return { h, props, watches };
}
test("Archived P31 extension fields keep the existing expiry rule and clear only their derived error", () => {
  const { h, props } = childHarness();
  const original = Date.parse(props.grants[0].expires_at);
  const expectedMinimum = (Math.floor(original / 60000) + 1) * 60000;
  assert.equal(new Date(h.minMutationExpiry.value).valueOf(), expectedMinimum);
  h.grantMutation.value.expires_at = new Date(original).toISOString().slice(0, 16);
  // Use local input values, as datetime-local deliberately has no timezone suffix.
  const local = (time) => {
    const d = new Date(time);
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
  };
  for (const time of [original - 60000, original]) {
    h.grantMutation.value.expires_at = local(time);
    assert.match(h.mutationExpiryError.value, /必须晚于当前授权/);
  }
  h.grantMutation.value.reason = "保留草稿";
  h.grantMutation.value.expires_at = local(expectedMinimum);
  assert.equal(h.mutationExpiryError.value, "");
  assert.equal(h.grantMutation.value.reason, "保留草稿");
  h.grantMutation.value.expires_at = "";
  assert.equal(h.mutationExpiryError.value, "");
});
test("Archived P31 extension minimum handles subminute expiry and unavailable expiry without guessing", () => {
  const { h, props } = childHarness();
  props.grants[0].expires_at = new Date(frozen + 2 * 86400000 + 30000).toISOString();
  assert.equal(new Date(h.minMutationExpiry.value).valueOf(), frozen + 2 * 86400000 + 60000);
  props.grants[0].expires_at = "invalid";
  assert.equal(h.minMutationExpiry.value, h.minGrantExpiry);
  assert.equal(h.mutationExpiryError.value, "");
});
test("Archived P31 actual computed search boundaries distinguish roles, raw capabilities and current-page grants", () => {
  const { h, props } = childHarness();
  assert.equal(h.filteredRoles.value.length, 2);
  h.roleQuery.value = props.roles[0].code;
  assert.equal(h.filteredRoles.value.length, 0);
  h.roleQuery.value = "  审计  ";
  assert.equal(h.selectedRole.value.code, "auditor");
  h.capabilityQuery.value = "AUDIT:READ";
  assert.deepEqual(plain(h.filteredCapabilities.value), ["audit:read"]);
  h.capabilityGroup.value = "供应链";
  assert.equal(h.filteredCapabilities.value.length, 0);
  h.grantQuery.value = props.grants[0].resource_id;
  assert.equal(h.filteredGrants.value.length, 0);
  h.grantQuery.value = props.grants[0].reason;
  assert.equal(h.filteredGrants.value.length, 0);
  h.grantQuery.value = "采购";
  assert.equal(h.filteredGrants.value.length, 1);
});
test("Archived P31 actual scope counts overlap and permission derives from capability not selected role", () => {
  const { h, props } = childHarness();
  assert.deepEqual(plain(h.scopeCounts.value), { own: 0, team: 0, workspace: 1, organization: 2 });
  props.members[0].scopes.push("workspace");
  assert.equal(
    Object.values(h.scopeCounts.value).reduce((a, b) => a + b, 0),
    4,
  );
  h.scopeQuery.value = "采购协作组";
  h.scopeFilter.value = "workspace";
  assert.equal(h.filteredScopeMembers.value.length, 1);
  props.authorization.capabilities = ["role:read"];
  h.selectedRoleCode.value = props.roles[0].code;
  assert.equal(h.canManage.value, false);
});
test("Archived P31 manually invoked actual watcher reproduces refresh draft reset without claiming mounted Vue", () => {
  const { h, props, watches } = childHarness();
  assert.equal(watches.length, 4);
  h.grantMutation.value.reason = "未提交的新原因";
  watches[3].cb({ ...props.grants[0] });
  assert.equal(h.grantMutation.value.reason, "");
  assert.equal(new Date(h.grantMutation.value.expires_at).valueOf(), frozen + 7 * 86400000);
  h.grantMutation.value.reason = "筛选后仍留存";
  watches[3].cb(undefined);
  assert.equal(h.grantMutation.value.reason, "筛选后仍留存");
  assert.equal(new Date(h.minGrantExpiry).valueOf(), frozen + 60000);
  assert.equal(new Date(h.maxGrantExpiry).valueOf(), frozen + 30 * 86400000);
});
function parentHarness(overrides = {}) {
  const names = [
    "defaultGrantExpiry",
    "updateResourceGrantType",
    "validateGrantExpiry",
    "createResourceGrant",
    "updateResourceGrantStatus",
    "updateResourceGrantPage",
    "extendResourceGrant",
    "revokeResourceGrant",
  ];
  const ast = ts.createSourceFile(
    "parent.ts",
    parse(sources[parentFile]).descriptor.scriptSetup.content,
    ts.ScriptTarget.Latest,
    true,
  );
  const nodes = ast.statements.filter(
    (n) =>
      (ts.isFunctionDeclaration(n) && names.includes(n.name?.text)) ||
      (ts.isVariableStatement(n) &&
        n.declarationList.declarations.some((d) => d.name.getText(ast) === "resourceActions")),
  );
  assert.equal(nodes.length, names.length + 1);
  const calls = [],
    submits = [],
    loads = [];
  const b = {
    Date: ReviewDate,
    busy: ref(false),
    refreshing: ref(false),
    props: { organizationId: "org-a", routePath: "/org-admin/roles" },
    resourceGrantPage: ref(3),
    resourceGrantStatus: ref("active"),
    resourceGrantForm: ref({
      workspace_id: "workspace-a",
      resource_type: "opportunity",
      resource_id: "resource-a",
      grantee_membership_id: "member-a",
      actions: ["opportunity:read", "opportunity:read"],
      reason: " 核对报价 ",
      expires_at: "2026-09-01T10:00:00.000Z",
    }),
    notice: ref(""),
    noticeKind: ref(""),
    requestId: ref(""),
    api: async (...args) => {
      calls.push(args);
      return { request_id: "write-a" };
    },
    submit: async (...args) => {
      submits.push(args);
      return true;
    },
    load: async (...args) => {
      loads.push(args);
    },
    auditedReason: async () => "核验撤销",
    applyFailure: () => assert.fail("unexpected failure"),
    rethrowUnexpectedError: (e) => {
      throw e;
    },
    ApiClientError: class extends Error {},
    ...overrides,
  };
  const h = run(
    nodes.map((n) => n.getFullText(ast)).join("\n") +
      `\nexport {${names.join(",")},resourceActions}`,
    b,
  );
  return { h, b, calls, submits, loads };
}
test("Archived P31 actual create keeps exact payload, deduplicates actions and resets only existing success fields", async () => {
  const { h, b, calls, loads } = parentHarness();
  await h.createResourceGrant();
  assert.equal(calls[0][0], "/org/org-a/resource-grants");
  assert.equal(calls[0][1].method, "POST");
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    workspace_id: "workspace-a",
    resource_type: "opportunity",
    resource_id: "resource-a",
    grantee_membership_id: "member-a",
    actions: ["opportunity:read"],
    reason: "核对报价",
    expires_at: "2026-09-01T10:00:00.000Z",
  });
  assert.equal(b.resourceGrantForm.value.workspace_id, "workspace-a");
  assert.equal(b.resourceGrantForm.value.resource_id, "");
  assert.equal(b.resourceGrantStatus.value, "all");
  assert.equal(b.resourceGrantPage.value, 1);
  assert.deepEqual(plain(loads), [[{ background: true, preserveNotice: true }]]);
});
test("Archived P31 actual expiry rejects now/past/invalid/over30 days and busy or empty actions never submit", async () => {
  const { h, b, calls } = parentHarness();
  for (const v of [
    "invalid",
    new Date(frozen).toISOString(),
    new Date(frozen - 1).toISOString(),
    new Date(frozen + 30 * 86400000 + 1).toISOString(),
  ])
    assert.equal(h.validateGrantExpiry(v), null);
  assert.equal(
    h.validateGrantExpiry(new Date(frozen + 30 * 86400000).toISOString()),
    new Date(frozen + 30 * 86400000).toISOString(),
  );
  b.busy.value = true;
  await h.createResourceGrant();
  b.busy.value = false;
  b.resourceGrantForm.value.actions = [];
  await h.createResourceGrant();
  assert.equal(calls.length, 0);
});
test("Archived P31 actual type changes keep four whitelists and reproduce in-flight draft clearing", async () => {
  let finish;
  const calls = [];
  const { h, b } = parentHarness({
    api: (...args) => {
      calls.push(args);
      return new Promise((r) => {
        finish = r;
      });
    },
  });
  assert.deepEqual(plain(h.resourceActions), {
    task: ["task:read", "task:update"],
    opportunity: ["opportunity:read", "opportunity:decide"],
    competitor: ["competitor:read"],
    sourcing: ["sourcing:read", "supplier_quote:manage", "cost:confirm"],
  });
  const pending = h.createResourceGrant();
  h.updateResourceGrantType("sourcing");
  b.resourceGrantForm.value.resource_id = "later-resource";
  b.resourceGrantForm.value.reason = "后来草稿";
  finish({ request_id: "original" });
  await pending;
  assert.equal(JSON.parse(calls[0][1].body).resource_id, "resource-a");
  assert.equal(b.resourceGrantForm.value.resource_type, "sourcing");
  assert.equal(b.resourceGrantForm.value.resource_id, "");
  assert.equal(b.resourceGrantForm.value.reason, "");
  assert.deepEqual(plain(b.resourceGrantForm.value.actions), ["sourcing:read"]);
});
test("Archived P31 actual extend and revoke carry versions and cancelled reason causes zero writes", async () => {
  const { h, submits } = parentHarness();
  const grant = { id: "grant-a", version: 7, expires_at: "2026-09-20T10:00:00.000Z" };
  await h.extendResourceGrant({
    grant,
    reason: " 核对有效期 ",
    expires_at: "2026-09-01T10:00:00.000Z",
  });
  await h.revokeResourceGrant(grant);
  assert.deepEqual(plain(submits), [
    [
      "/org/org-a/resource-grants/grant-a/expiry",
      { expected_version: 7, reason: "核对有效期", expires_at: "2026-09-01T10:00:00.000Z" },
      "PATCH",
      { preserveForm: true },
    ],
    [
      "/org/org-a/resource-grants/grant-a/revoke",
      { expected_version: 7, reason: "核验撤销" },
      "POST",
      { preserveForm: true },
    ],
  ]);
  const cancelled = parentHarness({ auditedReason: async () => null });
  await cancelled.h.revokeResourceGrant(grant);
  assert.equal(cancelled.submits.length, 0);
});
test("Archived P31 actual revoke keeps the original organization, target and version across reason entry", async () => {
  let answer;
  const { h, b, submits } = parentHarness({
    auditedReason: () =>
      new Promise((r) => {
        answer = r;
      }),
  });
  const grant = { id: "grant-a", version: 7 },
    pending = h.revokeResourceGrant(grant);
  b.props.organizationId = "org-b";
  grant.version = 8;
  answer("继续撤销");
  await pending;
  assert.equal(submits.length, 0, "an organization switch cancels the stale confirmation");

  let routeAnswer;
  const changedRoute = parentHarness({
    auditedReason: () =>
      new Promise((resolve) => {
        routeAnswer = resolve;
      }),
  });
  const routeGrant = { id: "grant-a", version: 7 },
    pendingRouteConfirmation = changedRoute.h.revokeResourceGrant(routeGrant);
  changedRoute.b.props.routePath = "/org-admin/members";
  routeAnswer("继续撤销");
  await pendingRouteConfirmation;
  assert.equal(changedRoute.submits.length, 0, "leaving the page cancels the stale confirmation");

  let confirm;
  const sameOrganization = parentHarness({
    auditedReason: () =>
      new Promise((resolve) => {
        confirm = resolve;
      }),
  });
  const stillSelected = { id: "grant-a", version: 7 },
    pendingConfirmation = sameOrganization.h.revokeResourceGrant(stillSelected);
  stillSelected.version = 8;
  confirm("继续撤销");
  await pendingConfirmation;
  assert.equal(sameOrganization.submits[0][0], "/org/org-a/resource-grants/grant-a/revoke");
  assert.equal(sameOrganization.submits[0][1].expected_version, 7);
});
test("Archived P31 actual status and page readers reset or reject in-flight edits without local paging", async () => {
  const { h, b, loads } = parentHarness();
  b.refreshing.value = true;
  await h.updateResourceGrantStatus("revoked");
  await h.updateResourceGrantPage(2);
  assert.equal(loads.length, 0);
  assert.equal(b.resourceGrantPage.value, 3);
  b.refreshing.value = false;
  await h.updateResourceGrantStatus("expired");
  assert.equal(b.resourceGrantPage.value, 1);
  assert.equal(b.resourceGrantStatus.value, "expired");
  await h.updateResourceGrantPage(0);
  assert.equal(loads.length, 1);
  await h.updateResourceGrantPage(2);
  assert.equal(loads.length, 2);
});
