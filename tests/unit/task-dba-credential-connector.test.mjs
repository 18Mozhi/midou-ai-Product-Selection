import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const entry = resolve("scripts/lib/task-dba-credential-connector.mjs");
let code;
try {
  code = await readFile(process.env.SCOUTOPS_DBA_CONNECTOR_TEST_SOURCE || entry, "utf8");
} catch (error) {
  if (error.code !== "ENOENT" || !process.argv.includes("--observe-credential")) throw error;
  console.log(
    JSON.stringify({ scope: "local_modeled_credential_connector", capability: "unavailable" }),
  );
  process.exit(0);
}
code = code.replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, name) => "from " + JSON.stringify(new URL(name, pathToFileURL(entry)).href),
);
const { createTaskDbaCredentialConnector, readProtectedTaskDbaFile } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);

const hash = (b) => createHash("sha256").update(b).digest("hex");
function fixture(change = () => {}) {
  const root = "/www/wwwroot/ai选品/config";
  const user = "scoutops_dba_20261206_01234567";
  const secret = Buffer.from(
    `DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_NAME=product_scout\nDB_USER=${user}\nDB_PASSWORD=${"x".repeat(64)}\n`,
  );
  const ref = {
    protocol: "scoutops-dba-reference-v1",
    project_root: "/www/wwwroot/ai选品",
    database: "product_scout",
    account: user + "@127.0.0.1",
    server_uuid: "11111111-1111-1111-1111-111111111111",
    port: 3306,
    state: "locked_usage_only",
    global_super: false,
    global_process: false,
    schema_trigger: false,
    requires_new_migration_window_confirmation: true,
    credential_path: `${root}/scoutops-dba-${user}.env`,
    credential_sha256: hash(secret),
  };
  const state = { opens: 0, closes: 0, reads: 0, grants: true, authorized: true };
  change(ref, state);
  const raw = Buffer.from(JSON.stringify(ref));
  const binding = {
    account: user + "@127.0.0.1",
    serverUuid: ref.server_uuid,
    referenceSha256: hash(raw),
  };
  const db = {
    async query(sql) {
      if (sql === "SHOW GRANTS FOR CURRENT_USER")
        return [
          [
            {
              grant: state.grants
                ? "GRANT SUPER, PROCESS, TRIGGER ON *.* TO fixture"
                : "GRANT USAGE ON *.* TO fixture",
            },
          ],
        ];
      assert.ok(sql.startsWith("SELECT DATABASE()"));
      return [
        [
          {
            db: "product_scout",
            version: "5.7.44",
            account: binding.account,
            cid: 44,
            server_uuid: binding.serverUuid,
            log_bin: 1,
            binlog_format: "ROW",
            trust_creators: 0,
            session_log_bin: 1,
            autocommit: 1,
            fk_checks: 1,
          },
        ],
      ];
    },
    async end() {
      state.closes++;
      if (state.closeError) throw Error("private-driver-secret");
    },
  };
  const policy = {
    async authorize() {
      if (!state.authorized) throw Error("private-approval");
    },
    async readProtected(path) {
      state.reads++;
      if (path.endsWith(".env")) return secret;
      if (state.drift && state.reads > 1) return Buffer.from("{}");
      return raw;
    },
    async connect(options) {
      state.opens++;
      assert.equal(options.multipleStatements, false);
      assert.equal(options.host, "127.0.0.1");
      if (state.loginError) throw Error("private-driver-secret");
      if (state.revokeAfterConnect) state.authorized = false;
      return db;
    },
  };
  return { run: createTaskDbaCredentialConnector(policy, binding), state, db };
}
if (process.argv.includes("--observe-credential")) {
  const allowed = fixture();
  assert.equal(await allowed.run(), allowed.db);
  await allowed.db.end();
  const denied = fixture((_, s) => {
    s.grants = false;
  });
  await assert.rejects(denied.run(), { message: "task_dba_credential_connection_unverified" });
  console.log(
    JSON.stringify({
      scope: "local_modeled_credential_connector",
      verified_connection: true,
      usage_only_rejected: true,
      connections_closed: allowed.state.closes + denied.state.closes,
      grant_or_unlock: false,
    }),
  );
  process.exit(0);
}
test("explicit independent authorization, verified identity and reference return connection", async () => {
  const f = fixture();
  assert.equal(await f.run(), f.db);
  assert.equal(f.state.opens, 1);
  await f.db.end();
  assert.equal(f.state.closes, 1);
});
for (const [name, change, opens, closes] of [
  [
    "no approval reads no credentials",
    (_, s) => {
      s.authorized = false;
    },
    0,
    0,
  ],
  [
    "cross-project secret path",
    (r) => {
      r.credential_path = "/other/project.env";
    },
    0,
    0,
  ],
  [
    "changed credential digest",
    (r) => {
      r.credential_sha256 = "0".repeat(64);
    },
    0,
    0,
  ],
  [
    "immutable reference drift",
    (_, s) => {
      s.drift = true;
    },
    0,
    0,
  ],
  [
    "locked login denied without retry",
    (_, s) => {
      s.loginError = true;
    },
    1,
    0,
  ],
  [
    "USAGE is not migration permission",
    (_, s) => {
      s.grants = false;
    },
    1,
    1,
  ],
  [
    "approval revoked after connect closes connection",
    (_, s) => {
      s.revokeAfterConnect = true;
    },
    1,
    1,
  ],
])
  test(name, async () => {
    const f = fixture(change);
    await assert.rejects(f.run(), { message: "task_dba_credential_connection_unverified" });
    assert.equal(f.state.opens, opens);
    assert.equal(f.state.closes, closes);
    if (name.startsWith("no approval")) assert.equal(f.state.reads, 0);
  });
test("uncertain close is distinct and never reveals driver error", async () => {
  const f = fixture((_, s) => {
    s.grants = false;
    s.closeError = true;
  });
  await assert.rejects(f.run(), { message: "task_dba_credential_connection_close_unconfirmed" });
  assert.equal(f.state.opens, 1);
  assert.equal(f.state.closes, 1);
});
test("native protected reader fails closed outside Linux root", async () => {
  if (process.platform !== "linux" || process.getuid() !== 0)
    await assert.rejects(readProtectedTaskDbaFile("/other/project.env"));
  else await assert.rejects(readProtectedTaskDbaFile("/other/project.env"));
});
