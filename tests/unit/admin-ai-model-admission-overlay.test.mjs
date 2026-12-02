import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
const original = `import { loadRuntimeConfig } from "@scoutops/config";
const immutableSql = "SELECT account_id FROM collection_tasks WHERE lease_expires_at>?";
function modelConnectivityAdmission(probe) { return () => probe(); }
function productionModelAdmission() { const endpoint=new URL(loadRuntimeConfig().ai.baseUrl); return modelConnectivityAdmission(()=>Boolean(endpoint)); }
export function leaseGuard() { return immutableSql + " AND lease_owner=?"; }
`;
test("AST-selected admission overlay preserves every byte outside the exact model function", () => {
  const raw = execFileSync("node", ["scripts/build-admin-ai-model-admission-overlay.mjs"], {
    input: JSON.stringify({ original: Buffer.from(original).toString("base64") }),
    encoding: "utf8",
  });
  const result = JSON.parse(raw),
    after = Buffer.from(result.content, "base64").toString("utf8");
  const imports =
    'import { configuredAiStore } from "./configured-ai-provider.js";\nimport { resolveAiEndpoint } from "@scoutops/credentials";\n';
  assert.equal(
    after,
    imports + original.replace(result.proof.before_function, result.proof.after_function),
  );
  assert.equal(
    createHash("sha256").update(original.replace(result.proof.before_function, "")).digest("hex"),
    result.proof.outside_sha256,
  );
  assert.match(after, /SELECT account_id FROM collection_tasks WHERE lease_expires_at>\?/u);
  assert.match(after, /configuredAiStore/u);
  assert.match(after, /resolveAiEndpoint/u);
});
test("loaded text cannot change overlay action or select an unrelated function", () => {
  for (const input of [
    { original: Buffer.from(original).toString("base64"), action: "purge" },
    {
      original: Buffer.from(
        original.replace("function productionModelAdmission()", "function unrelated() "),
      ).toString("base64"),
    },
  ]) {
    const result = spawnSync("node", ["scripts/build-admin-ai-model-admission-overlay.mjs"], {
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
  }
});
