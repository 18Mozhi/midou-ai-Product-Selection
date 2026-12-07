// Read-only MySQL57 identity attestation; no project runtime/service imports.
const fail = (v, code) => {
  if (v) throw Error("task_dba_" + code);
};
export const taskDbaIdentitySql =
  "SELECT DATABASE() db,VERSION() version,CURRENT_USER() account,CONNECTION_ID() cid,@@server_uuid server_uuid,@@global.log_bin log_bin,@@global.binlog_format binlog_format,@@global.log_bin_trust_function_creators trust_creators,@@session.sql_log_bin session_log_bin,@@session.autocommit autocommit,@@session.foreign_key_checks fk_checks,@@session.sql_mode sql_mode,@@session.character_set_connection charset,@@session.collation_connection collation";

export function taskDbaPrivileges(rows) {
  const global = new Set(),
    schema = new Set();
  for (const row of rows)
    for (const value of Object.values(row)) {
      const m = /^GRANT (.+?) ON (\*\.\*|`?product_scout`?\.\*) TO /i.exec(String(value));
      if (m)
        for (const name of m[1].split(","))
          (m[2] === "*.*" ? global : schema).add(name.trim().toUpperCase());
    }
  return {
    super: global.has("SUPER") || global.has("ALL PRIVILEGES"),
    process: global.has("PROCESS") || global.has("ALL PRIVILEGES"),
    trigger:
      global.has("TRIGGER") ||
      global.has("ALL PRIVILEGES") ||
      schema.has("TRIGGER") ||
      schema.has("ALL PRIVILEGES"),
  };
}

// Read-only attestation of an already provisioned identity. Never creates/grants an account.
export async function inspectTaskDbaIdentity(db, { expectedAccount, expectedServerUuid } = {}) {
  fail(
    !/^[a-zA-Z0-9_-]+@[a-zA-Z0-9_.:%-]+$/.test(expectedAccount ?? "") ||
      /^(root|product_scout)@/i.test(expectedAccount),
    "non_root_project_identity_required",
  );
  const [[identity]] = await db.query(taskDbaIdentitySql);
  const [grants] = await db.query("SHOW GRANTS FOR CURRENT_USER");
  const caps = taskDbaPrivileges(grants);
  fail(
    identity?.account !== expectedAccount ||
      identity?.db !== "product_scout" ||
      !/^5\.7\./.test(identity?.version ?? "") ||
      identity.server_uuid !== expectedServerUuid ||
      !Number.isSafeInteger(Number(identity.cid)) ||
      Number(identity.cid) <= 0,
    "identity_unverified",
  );
  fail(!caps.super || !caps.process || !caps.trigger, "existing_privileges_insufficient");
  fail(
    Number(identity.log_bin) !== 1 ||
      identity.binlog_format !== "ROW" ||
      Number(identity.trust_creators) !== 0 ||
      Number(identity.session_log_bin) !== 1 ||
      Number(identity.autocommit) !== 1 ||
      Number(identity.fk_checks) !== 1,
    "security_settings_changed",
  );
  return { ...identity, cid: Number(identity.cid), capabilities: caps };
}
