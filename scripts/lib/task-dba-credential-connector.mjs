import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { inspectTaskDbaIdentity } from "./task-dba-identity.mjs";

const ROOT = "/www/wwwroot/ai选品";
const CONFIG = ROOT + "/config";
const REFERENCE = CONFIG + "/scoutops-dba-reference.json";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const fail = (v) => {
  if (v) throw Error("task_dba_credential_binding_invalid");
};

// Linux-only protected read. Never follows links or returns file contents in errors.
export async function readProtectedTaskDbaFile(file) {
  fail(
    file !== REFERENCE &&
      !/^scoutops-dba-scoutops_dba_\d{8}_[a-f0-9]{8}\.env$/.test(file.slice(CONFIG.length + 1)),
  );
  fail(!file.startsWith(CONFIG + "/"));
  return readPrivate(file);
}

export async function readProtectedTaskDbaApproval(buildSha) {
  fail(!/^[a-f0-9]{40}$/.test(buildSha ?? ""));
  return readPrivate(`${CONFIG}/task-rebase-${buildSha}-dba-approval.json`);
}

async function readPrivate(file) {
  fail(process.platform !== "linux" || process.getuid() !== 0);
  for (const p of ["/www", "/www/wwwroot", ROOT, CONFIG]) {
    const st = await fs.lstat(p);
    fail(!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) !== 0);
    fail((await fs.realpath(p)) !== p);
  }
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await h.stat();
    fail(
      !before.isFile() ||
        before.uid !== 0 ||
        (before.mode & 0o777) !== 0o600 ||
        before.nlink !== 1 ||
        before.size > 16384,
    );
    const bytes = await h.readFile();
    const after = await h.stat();
    const name = await fs.lstat(file);
    fail(
      before.dev !== name.dev ||
        before.ino !== name.ino ||
        name.isSymbolicLink() ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs ||
        bytes.length !== before.size,
    );
    return bytes;
  } finally {
    await h.close();
  }
}

// Programmatic policy only: no CLI, environment switch, grant, unlock or retry.
// readProtected/connect/authorize are captured independent capabilities, not operation JSON.
export function createTaskDbaCredentialConnector(policy, binding) {
  fail(!policy || ["authorize", "connect"].some((k) => typeof policy[k] !== "function"));
  const authorize = policy.authorize.bind(policy);
  const connect = policy.connect.bind(policy);
  const read = policy.readProtected ? policy.readProtected.bind(policy) : readProtectedTaskDbaFile;
  const cfg = structuredClone(binding);
  fail(
    !/^[a-f0-9]{64}$/.test(cfg?.referenceSha256 ?? "") ||
      !/^scoutops_dba_\d{8}_[a-f0-9]{8}@127\.0\.0\.1$/.test(cfg?.account ?? "") ||
      !/^[a-f0-9-]{36}$/.test(cfg?.serverUuid ?? ""),
  );
  let busy = false;
  return async function connectDba() {
    fail(busy);
    busy = true;
    let db;
    try {
      await authorize();
      const bytes = await read(REFERENCE);
      fail(sha(bytes) !== cfg.referenceSha256);
      const ref = JSON.parse(bytes.toString("utf8"));
      const user = cfg.account.split("@")[0];
      fail(
        ref.protocol !== "scoutops-dba-reference-v1" ||
          ref.project_root !== ROOT ||
          ref.database !== "product_scout" ||
          ref.account !== cfg.account ||
          ref.server_uuid !== cfg.serverUuid ||
          ref.port !== 3306 ||
          ref.state !== "locked_usage_only" ||
          ref.global_super !== false ||
          ref.global_process !== false ||
          ref.schema_trigger !== false ||
          ref.requires_new_migration_window_confirmation !== true ||
          ref.credential_path !== `${CONFIG}/scoutops-dba-${user}.env` ||
          !/^[a-f0-9]{64}$/.test(ref.credential_sha256 ?? ""),
      );
      const secret = await read(ref.credential_path);
      fail(sha(secret) !== ref.credential_sha256);
      const entries = secret
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => {
          const at = line.indexOf("=");
          fail(at < 1 || line.includes("\r") || line.includes("\0"));
          return [line.slice(0, at), line.slice(at + 1)];
        });
      fail(entries.length !== 5 || new Set(entries.map(([k]) => k)).size !== 5);
      const env = Object.fromEntries(entries);
      fail(
        env.DB_HOST !== "127.0.0.1" ||
          env.DB_PORT !== "3306" ||
          env.DB_NAME !== "product_scout" ||
          env.DB_USER !== user ||
          !/^[A-Za-z0-9_-]{64}$/.test(env.DB_PASSWORD ?? ""),
      );
      await authorize();
      fail(sha(await read(REFERENCE)) !== cfg.referenceSha256);
      db = await connect({
        host: env.DB_HOST,
        port: 3306,
        database: env.DB_NAME,
        user: env.DB_USER,
        password: env.DB_PASSWORD,
        multipleStatements: false,
      });
      await inspectTaskDbaIdentity(db, {
        expectedAccount: cfg.account,
        expectedServerUuid: cfg.serverUuid,
      });
      await authorize();
      fail(sha(await read(REFERENCE)) !== cfg.referenceSha256);
      return db;
    } catch {
      if (db) {
        try {
          await db.end();
        } catch {
          throw Error("task_dba_credential_connection_close_unconfirmed");
        }
      }
      // Driver errors can include SQL, passwords, grant hashes or server details.
      throw Error("task_dba_credential_connection_unverified");
    } finally {
      busy = false;
    }
  };
}
