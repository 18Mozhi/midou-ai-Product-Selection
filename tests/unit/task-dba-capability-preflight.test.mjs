import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const entry = resolve("scripts/lib/task-dba-capability-preflight.mjs");
let code;
try {
  code = await readFile(process.env.SCOUTOPS_DBA_PREFLIGHT_SOURCE || entry, "utf8");
} catch (error) {
  if (error.code !== "ENOENT" || !process.argv.includes("--observe-preflight")) throw error;
  console.log(
    JSON.stringify({ scope: "local_modeled_dba_preupload_gate", capability: "unavailable" }),
  );
  process.exit(0);
}
code = code.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, name) => "from " + JSON.stringify(new URL(name, pathToFileURL(entry)).href),
);
const { verifyTaskDbaCapability } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const hash = (b) => createHash("sha256").update(b).digest("hex");
function fixture(change = () => {}) {
  const root = "/www/wwwroot/ai选品",
    user = "scoutops_dba_20261206_01234567",
    uuid = "11111111-1111-1111-1111-111111111111";
  const secret = Buffer.from(
    `DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_NAME=product_scout\nDB_USER=${user}\nDB_PASSWORD=${"x".repeat(64)}\n`,
  );
  const reference = Buffer.from(
    JSON.stringify({
      protocol: "scoutops-dba-reference-v1",
      project_root: root,
      database: "product_scout",
      account: user + "@127.0.0.1",
      credential_path: root + "/config/scoutops-dba-" + user + ".env",
      credential_sha256: hash(secret),
      server_uuid: uuid,
      port: 3306,
      state: "locked_usage_only",
      global_super: false,
      global_process: false,
      schema_trigger: false,
      requires_new_migration_window_confirmation: true,
    }),
  );
  const approval = {
    protocol: "task-dba-rebase-approval-v1",
    action: "task_compatibility_dba_rebase",
    production_root: root,
    build_sha: "a".repeat(40),
    core_approval_sha256: "b".repeat(64),
    identity_reference_sha256: hash(reference),
    dba_account: user + "@127.0.0.1",
    server_uuid: uuid,
    window_start: new Date(Date.now() - 60000).toISOString(),
    window_end: new Date(Date.now() + 60000).toISOString(),
  };
  const state = { opens: 0, closes: 0, reads: 0, sql: [], grants: true };
  change(approval, state);
  const raw = Buffer.from(JSON.stringify(approval));
  const binding = {
    buildSha: "a".repeat(40),
    coreApprovalSha256: "b".repeat(64),
    dbaApprovalSha256: hash(raw),
  };
  const policy = {
    async readApproval() {
      state.reads++;
      return state.revoke && state.opens ? Buffer.from("{}") : raw;
    },
    async readProtected(path) {
      return path.endsWith(".env") ? secret : reference;
    },
    async connect(options) {
      state.opens++;
      assert.equal(options.user, user);
      assert.equal(options.multipleStatements, false);
      if (state.loginError) throw Error("private-driver-secret");
      return {
        async query(sql) {
          state.sql.push(sql);
          assert.match(sql, /^(SELECT|SHOW) /);
          if (sql === "SHOW GRANTS FOR CURRENT_USER")
            return [
              [
                {
                  grant: state.grants
                    ? "GRANT SUPER,PROCESS,TRIGGER ON *.* TO fixture"
                    : "GRANT USAGE ON *.* TO fixture",
                },
              ],
            ];
          return [
            [
              {
                db: "product_scout",
                version: "5.7.44",
                account: user + "@127.0.0.1",
                cid: 11,
                server_uuid: uuid,
                log_bin: 1,
                binlog_format: "ROW",
                trust_creators: state.trust ? 1 : 0,
                session_log_bin: 1,
                autocommit: 1,
                fk_checks: 1,
              },
            ],
          ];
        },
        async end() {
          state.closes++;
          if (state.closeError) throw Error("private-close-secret");
        },
      };
    },
  };
  return { state, binding, run: () => verifyTaskDbaCapability(binding, policy) };
}
if (process.argv.includes("--observe-preflight")) {
  const good = fixture();
  const result = await good.run();
  const denied = fixture((a, s) => {
    s.grants = false;
  });
  await assert.rejects(denied.run());
  console.log(
    JSON.stringify({
      scope: "local_modeled_dba_preupload_gate",
      status: result.status,
      usage_only_rejected: true,
      connections_closed: good.state.closes + denied.state.closes,
      mutating_sql: 0,
    }),
  );
  process.exit(0);
}
test("read-only identity gate closes verified connection before returning", async () => {
  const f = fixture();
  const result = await f.run();
  assert.equal(result.status, "dba_capability_verified");
  assert.equal(result.connection_closed, true);
  assert.equal(f.state.opens, 1);
  assert.equal(f.state.closes, 1);
});
for (const [name, change, opens, closes] of [
  [
    "root identity",
    (a) => {
      a.dba_account = "root@localhost";
    },
    0,
    0,
  ],
  [
    "other project",
    (a) => {
      a.production_root = "/other/project";
    },
    0,
    0,
  ],
  [
    "wrong core approval",
    (a) => {
      a.core_approval_sha256 = "0".repeat(64);
    },
    0,
    0,
  ],
  [
    "expired window",
    (a) => {
      a.window_end = new Date(Date.now() - 10000).toISOString();
    },
    0,
    0,
  ],
  [
    "USAGE only",
    (a, s) => {
      s.grants = false;
    },
    1,
    1,
  ],
  [
    "shared trust changed",
    (a, s) => {
      s.trust = true;
    },
    1,
    1,
  ],
  [
    "locked login",
    (a, s) => {
      s.loginError = true;
    },
    1,
    0,
  ],
  [
    "approval revocation",
    (a, s) => {
      s.revoke = true;
    },
    1,
    1,
  ],
  [
    "close acknowledgment lost",
    (a, s) => {
      s.closeError = true;
    },
    1,
    1,
  ],
])
  test("preupload gate refuses " + name + " without retry or secret output", async () => {
    const f = fixture(change);
    await assert.rejects(f.run(), { message: "task_cleanup_dba_capability_unverified" });
    assert.equal(f.state.opens, opens);
    assert.equal(f.state.closes, closes);
  });
