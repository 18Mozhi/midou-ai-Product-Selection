import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const entry = resolve("scripts/lib/task-cleanup-approved-policy.mjs");
const source = await readFile(process.env.SCOUTOPS_TASK_APPROVAL_SOURCE || entry, "utf8");
const hash = (b) => createHash("sha256").update(b).digest("hex");
const build = "a".repeat(40);
async function fixture(run) {
  const directory = await mkdtemp(join(tmpdir(), "scoutops-approved-policy-"));
  const root = directory.replaceAll("\\", "/");
  try {
    const config = root + "/config";
    await mkdir(config);
    await mkdir(config + "/account-release-" + build);
    const fsAdapter =
      "data:text/javascript;base64," +
      Buffer.from(
        `
import * as fs from 'node:fs/promises';
export const {readFile,open}=fs;
export const realpath=async p=>(await fs.realpath(p)).replaceAll('\\\\','/');
export const lstat=async p=>{const i=await fs.lstat(p);return {...i,uid:0,mode:i.isDirectory()?0o40700:0o100600,
isFile:i.isFile.bind(i),isDirectory:i.isDirectory.bind(i),isSymbolicLink:i.isSymbolicLink.bind(i)};};
`,
      ).toString("base64");
    // Actual byte IO/hash chains/exclusive files. Only Linux-only uid/mode and
    // canonical separator metadata are adapted for the Windows fixture.
    let code = source
      .replace('const ROOT = "/www/wwwroot/ai选品";', "const ROOT = " + JSON.stringify(root) + ";")
      .replaceAll("process.getuid()", "0")
      .replace('from "node:fs/promises"', "from " + JSON.stringify(fsAdapter))
      .replace(
        'from "./task-compatibility-runner.mjs"',
        "from " +
          JSON.stringify(new URL("./task-compatibility-runner.mjs", pathToFileURL(entry)).href),
      );
    const api = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
    const manifest = Buffer.from('{"fixture":"approved manifest"}');
    await writeFile(config + "/account-release-" + build + "/manifest.json", manifest);
    await writeFile(config + "/release.env", "BUILD_SHA=fixture-old\n");
    const binding = {
      manifestSha256: hash(manifest),
      expectedSchemaSha256: "b".repeat(64),
      accountPlanSha: "c".repeat(64),
      moduleChangesSha256: "d".repeat(64),
      releaseBeforeSha256: hash("BUILD_SHA=fixture-old\n"),
      pythonHashes: { "fixture.py": "e".repeat(64) },
      identity: { python_identity: { pid: 99, start_ticks: 100 }, pause_owner: "fixture-owner" },
    };
    const preflight = {
      protocol: "task-cleanup-preflight-v1",
      status: "passed",
      build_sha: build,
      schema_sha256: binding.expectedSchemaSha256,
      manifest_sha256: binding.manifestSha256,
      checks: Object.fromEntries(
        [
          "capacity",
          "explain",
          "maintenance",
          "metadata_visibility",
          "mysql57",
          "ownership",
          "retention",
          "schema",
        ].map((k) => [k, true]),
      ),
    };
    const preflightPath = config + "/task-cleanup-preflight-" + build + ".json";
    const preflightBytes = JSON.stringify(preflight);
    await writeFile(preflightPath, preflightBytes);
    const approval = {
      protocol: "task-cleanup-approval-v1",
      production_root: root,
      build_sha: build,
      actions: ["compatibility", "purge_history", "node_only_restart"],
      approved_by: "fixture-operator",
      approval_event_sha256: "f".repeat(64),
      preflight_sha256: hash(preflightBytes),
      window_start: new Date(Date.now() - 10000).toISOString(),
      window_end: new Date(Date.now() + 300000).toISOString(),
      manifest_sha256: binding.manifestSha256,
      schema_sha256: binding.expectedSchemaSha256,
      account_plan_sha256: binding.accountPlanSha,
      module_changes_sha256: binding.moduleChangesSha256,
      release_before_sha256: binding.releaseBeforeSha256,
      python_identity: binding.identity.python_identity,
      python_sources_sha256: hash(api.stableTaskCleanupJson(binding.pythonHashes)),
    };
    const approvalPath = config + "/task-cleanup-approval-" + build + ".json";
    const saveApproval = async () => {
      const raw = JSON.stringify(approval);
      await writeFile(approvalPath, raw);
      return hash(raw);
    };
    const approvalSha = await saveApproval();
    await run({
      api,
      config,
      binding,
      approval,
      approvalPath,
      approvalSha,
      saveApproval,
      preflight,
      preflightPath,
      root,
      code,
      auditPath: config + "/task-cleanup-" + build + "-audit.jsonl",
    });
  } finally {
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
    assert.ok(basename(directory).startsWith("scoutops-approved-policy-"));
    await rm(directory, { recursive: true, force: true });
  }
}

test("actual independent exclusive audit/compatibility files retain verifiable hash chain", () =>
  fixture(async (f) => {
    const policy = await f.api.createApprovedTaskCleanupPolicy(build, f.approvalSha, f.binding);
    await policy.audit({
      phase: "compatibility_intent",
      schema_sha256: f.binding.expectedSchemaSha256,
    });
    await policy.journal.append({ kind: "started", index: 0, sha256: "1".repeat(64) });
    assert.deepEqual((await policy.journal.read())[0].kind, "started");
    await policy.close(true);
    const raw = await readFile(f.auditPath, "utf8"),
      rows = raw.trim().split("\n").map(JSON.parse);
    let previous = "0".repeat(64);
    rows.forEach((row, i) => {
      const { sha256, ...payload } = row;
      assert.equal(row.sequence, i);
      assert.equal(row.previous_sha256, previous);
      assert.equal(sha256, hash(f.api.stableTaskCleanupJson(payload)));
      previous = sha256;
    });
    assert.deepEqual(
      rows.map((x) => x.phase),
      ["approved", "compatibility_intent", "closed"],
    );
    await assert.rejects(
      f.api.createApprovedTaskCleanupPolicy(build, f.approvalSha, f.binding),
      /EEXIST/,
    );
    assert.equal(await readFile(f.auditPath, "utf8"), raw);
  }));
test("wrong approval hash, version, scope and incomplete preflight cannot create a policy", () =>
  fixture(async (f) => {
    await assert.rejects(
      f.api.createApprovedTaskCleanupPolicy(build, "0".repeat(64), f.binding),
      /hash_changed/,
    );
    await assert.rejects(
      f.api.createApprovedTaskCleanupPolicy(build, f.approvalSha, {
        ...f.binding,
        moduleChangesSha256: "0".repeat(64),
      }),
      /version_or_python/,
    );
    f.approval.actions = ["purge_history"];
    await assert.rejects(
      f.api.createApprovedTaskCleanupPolicy(build, await f.saveApproval(), f.binding),
      /scope_or_window/,
    );
    f.approval.actions = ["compatibility", "purge_history", "node_only_restart"];
    f.preflight.checks.capacity = false;
    const raw = JSON.stringify(f.preflight);
    await writeFile(f.preflightPath, raw);
    f.approval.preflight_sha256 = hash(raw);
    await assert.rejects(
      f.api.createApprovedTaskCleanupPolicy(build, await f.saveApproval(), f.binding),
      /preflight_not_approved/,
    );
    await assert.rejects(readFile(f.auditPath), /ENOENT/);
  }));
test("expiry is checked again during operation and recorded as interruption, not recovery", () =>
  fixture(async (f) => {
    const policy = await f.api.createApprovedTaskCleanupPolicy(build, f.approvalSha, f.binding);
    const now = Date.now;
    try {
      Date.now = () => Date.parse(f.approval.window_end) + 1;
      await assert.rejects(
        policy.audit({ phase: "purge_intent", schema_sha256: f.binding.expectedSchemaSha256 }),
        /maintenance_expired/,
      );
    } finally {
      Date.now = now;
      await policy.close(false);
    }
    assert.equal(
      JSON.parse((await readFile(f.auditPath, "utf8")).trim().split("\n").at(-1)).phase,
      "interrupted",
    );
  }));
test("audit tampering is not overwritten and both owned descriptors are closed", () =>
  fixture(async (f) => {
    const policy = await f.api.createApprovedTaskCleanupPolicy(build, f.approvalSha, f.binding);
    await writeFile(f.auditPath, "tampered\n");
    await assert.rejects(
      policy.audit({ phase: "purge_intent", schema_sha256: f.binding.expectedSchemaSha256 }),
      /audit_drift/,
    );
    await assert.rejects(policy.close(false), /audit_drift/);
    assert.equal(await readFile(f.auditPath, "utf8"), "tampered\n");
  }));
test("read-only authorization verification creates no audit and never grants defaults", () =>
  fixture(async (f) => {
    const verified = await f.api.verifyTaskCleanupAuthorization(build, f.approvalSha, f.binding);
    assert.equal(verified.build, build);
    await assert.rejects(readFile(f.auditPath), /ENOENT/);
  }));
test("real CLI subprocess checks approval without DB and loaded body cannot change default action", () =>
  fixture(async (f) => {
    const policyFile = f.root + "/fixture-policy.mjs",
      mainFile = f.root + "/fixture-session.mjs";
    await writeFile(policyFile, f.code);
    const mainEntry = resolve("scripts/serve-task-cleanup-node-only.mjs");
    const main = (await readFile(mainEntry, "utf8")).replace(
      /from (["'])(\.[^"']+)\1/g,
      (_, q, rel) =>
        "from " +
        JSON.stringify(
          rel === "./lib/task-cleanup-approved-policy.mjs"
            ? pathToFileURL(policyFile).href
            : new URL(rel, pathToFileURL(mainEntry)).href,
        ),
    );
    await writeFile(mainFile, main);
    const binding = { ...f.binding, pristineSchema: {}, sealedRecords: "20440" };
    const run = (args, input) =>
      spawnSync(process.execPath, [mainFile, ...args], {
        input: JSON.stringify(input) + "\n",
        encoding: "utf8",
        timeout: 10000,
        env: { ...process.env, DB_HOST: "fixture-must-not-connect" },
      });
    const check = run(["--internal-check-approval", build, f.approvalSha], binding);
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout), { status: "approval_verified", build_sha: build });
    await assert.rejects(readFile(f.auditPath), /ENOENT/);
    const denied = run(["--internal-verify-stdio"], {
      ...binding,
      policy: { applyCompatibility: true, purgeHistory: true },
    });
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /binding_fields_invalid/);
    await assert.rejects(readFile(f.auditPath), /ENOENT/);
  }));
