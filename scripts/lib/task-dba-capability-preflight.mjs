import { createHash } from "node:crypto";
import {
  createTaskDbaCredentialConnector,
  readProtectedTaskDbaApproval,
} from "./task-dba-credential-connector.mjs";

const ROOT = "/www/wwwroot/ai选品";
const hash = (b) => createHash("sha256").update(b).digest("hex");
const fail = (v) => {
  if (v) throw Error("task_cleanup_dba_capability_unverified");
};

// Before upload/pause/stop: explicit caller pins, read-only connection only.
// Full approval/ownership/stopped-writer checks remain mandatory in the staged session.
export async function verifyTaskDbaCapability(binding, policy = {}) {
  const cfg = structuredClone(binding);
  fail(
    [cfg?.buildSha].some((v) => !/^[a-f0-9]{40}$/.test(v ?? "")) ||
      [cfg?.coreApprovalSha256, cfg?.dbaApprovalSha256].some(
        (v) => !/^[a-f0-9]{64}$/.test(v ?? ""),
      ),
  );
  const read = policy.readApproval
    ? policy.readApproval.bind(policy)
    : readProtectedTaskDbaApproval;
  const authorize = async () => {
    const bytes = await read(cfg.buildSha);
    fail(hash(bytes) !== cfg.dbaApprovalSha256);
    const a = JSON.parse(bytes.toString("utf8"));
    const start = Date.parse(a.window_start),
      end = Date.parse(a.window_end);
    fail(
      a.protocol !== "task-dba-rebase-approval-v1" ||
        a.action !== "task_compatibility_dba_rebase" ||
        a.production_root !== ROOT ||
        a.build_sha !== cfg.buildSha ||
        a.core_approval_sha256 !== cfg.coreApprovalSha256 ||
        !/^[a-f0-9]{64}$/.test(a.identity_reference_sha256 ?? "") ||
        !/^scoutops_dba_\d{8}_[a-f0-9]{8}@127\.0\.0\.1$/.test(a.dba_account ?? "") ||
        !/^[a-f0-9-]{36}$/.test(a.server_uuid ?? "") ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start >= end ||
        Date.now() < start ||
        Date.now() > end ||
        !String(a.window_start).endsWith("Z") ||
        !String(a.window_end).endsWith("Z"),
    );
    return a;
  };
  let db;
  try {
    const a = await authorize();
    const connect = createTaskDbaCredentialConnector(
      {
        authorize,
        ...(policy.readProtected ? { readProtected: policy.readProtected.bind(policy) } : {}),
        async connect(options) {
          if (policy.connect) return policy.connect(options);
          const mysql = await import("mysql2/promise");
          return mysql.default.createConnection(options);
        },
      },
      {
        account: a.dba_account,
        serverUuid: a.server_uuid,
        referenceSha256: a.identity_reference_sha256,
      },
    );
    db = await connect();
    await authorize();
    const closing = db;
    db = null;
    await closing.end();
    return {
      status: "dba_capability_verified",
      account: a.dba_account,
      server_uuid: a.server_uuid,
      build_sha: cfg.buildSha,
      dba_approval_sha256: cfg.dbaApprovalSha256,
      log_bin: 1,
      trust_creators: 0,
      binlog_format: "ROW",
      privileges_verified: true,
      connection_closed: true,
    };
  } catch {
    if (db) {
      try {
        await db.end();
      } catch {
        /* No retry, grant, unlock or fallback. */
      }
    }
    throw Error("task_cleanup_dba_capability_unverified");
  }
}
