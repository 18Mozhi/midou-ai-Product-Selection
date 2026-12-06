import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { buildTaskProvenancePlan } from "./collection-task-provenance-plan.mjs";
import { assertAccountProductionFence } from "./account-production-fence.mjs";
import { assertTaskCleanupStoppedProcessBoundary } from "../serve-task-cleanup-node-only.mjs";

const hash = (v) =>
  createHash("sha256")
    .update(typeof v === "string" ? v : JSON.stringify(v))
    .digest("hex");
const fail = (v, code) => {
  if (v) throw Error("task_dba_" + code);
};
const normalize = (v) => String(v).trim().replace(/;$/, "").replace(/\s+/g, " ");
const LOCK = "scoutops:account-retirement:production";
const identitySql =
  "SELECT DATABASE() db,VERSION() version,CURRENT_USER() account,CONNECTION_ID() cid,@@server_uuid server_uuid,@@global.log_bin log_bin,@@global.binlog_format binlog_format,@@global.log_bin_trust_function_creators trust_creators,@@session.sql_log_bin session_log_bin,@@session.autocommit autocommit,@@session.foreign_key_checks fk_checks,@@session.sql_mode sql_mode,@@session.character_set_connection charset,@@session.collation_connection collation";

function privileges(rows) {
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
  const [[identity]] = await db.query(identitySql);
  const [grants] = await db.query("SHOW GRANTS FOR CURRENT_USER");
  const caps = privileges(grants);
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

// Captured programmatic capability, not a production CLI or permission supplied by an operation.
export function createSequentialTaskDbaTriggerCoordinator(policy, options) {
  const required = [
    "authorizeStep",
    "connectDba",
    "assertBusinessStopped",
    "observeDbaStopped",
    "readPriorJournals",
  ];
  fail(
    !policy || required.some((k) => typeof policy[k] !== "function"),
    "independent_policy_required",
  );
  const call = Object.fromEntries(required.map((k) => [k, policy[k].bind(policy)]));
  const cfg = structuredClone(options);
  fail(
    !Number.isSafeInteger(cfg?.boundary?.coordinatorPid) ||
      cfg.boundary.coordinatorPid <= 0 ||
      cfg.boundary.coordinatorPid !== process.ppid,
    "coordinator_parent_required",
  );
  fail(
    !cfg ||
      !/^[a-f0-9]{40}$/.test(cfg.buildSha ?? "") ||
      !/^[a-f0-9]{64}$/.test(cfg.identityReferenceSha256 ?? "") ||
      !/^[a-f0-9-]{36}$/.test(cfg.serverUuid ?? "") ||
      !/^product_scout@[a-zA-Z0-9_.:%-]+$/.test(cfg.businessAccount ?? ""),
    "binding_required",
  );
  fail(
    !/^[a-zA-Z0-9_-]+@[a-zA-Z0-9_.:%-]+$/.test(cfg.dbaAccount ?? "") ||
      /^(root|product_scout)@/i.test(cfg.dbaAccount),
    "non_root_project_identity_required",
  );
  fail(
    !Array.isArray(cfg.priorJournals) ||
      cfg.priorJournals.length !== 2 ||
      cfg.priorJournals.some(
        (p, i) =>
          !isAbsolute(p.path ?? "") ||
          !/^[a-f0-9]{64}$/.test(p.sha256 ?? "") ||
          p.uncertainIndex !== [2, 5][i],
      ) ||
      cfg.priorJournals[0].path === cfg.priorJournals[1].path,
    "both_prior_unknown_journals_required",
  );
  const plan = buildTaskProvenancePlan(cfg.pristineSchema);
  fail(
    plan.schema_sha256 !== cfg.schemaSha256 || hash(plan.forward_statements) !== cfg.forwardSha256,
    "plan_changed",
  );
  const steps = plan.forward_statements
    .map((sql, index) => ({ sql, index }))
    .filter((s) => /^CREATE TRIGGER /.test(s.sql));
  fail(steps.length !== 26, "trigger_set_changed");
  const journal = policy.journal;
  fail(
    typeof journal?.read !== "function" ||
      typeof journal?.append !== "function" ||
      !isAbsolute(journal.path ?? ""),
    "separate_journal_required",
  );
  const read = journal.read.bind(journal),
    append = journal.append.bind(journal),
    path = journal.path;
  const rows = [];
  let position = 0,
    boundDb = null,
    businessCid = null,
    coreBindingSha = null,
    poisoned = false,
    completed = false,
    busy = false;
  const audit = async (value) => {
    fail(JSON.stringify(await read()) !== JSON.stringify(rows), "audit_changed");
    const record = {
      sequence: rows.length,
      previous_sha256: rows.length ? hash(rows.at(-1)) : "0".repeat(64),
      ...value,
    };
    await append(record);
    rows.push(record);
    fail(JSON.stringify(await read()) !== JSON.stringify(rows), "audit_readback_failed");
  };
  const business = async (db) => {
    await call.assertBusinessStopped(db);
    await assertAccountProductionFence(db, "task_dba_outside_phase_fence_lost");
    const [[i]] = await db.query(identitySql);
    fail(
      i.account !== cfg.businessAccount ||
        i.db !== "product_scout" ||
        !/^5\.7\./.test(i.version ?? "") ||
        i.server_uuid !== cfg.serverUuid ||
        Number(i.log_bin) !== 1 ||
        i.binlog_format !== "ROW" ||
        Number(i.trust_creators) !== 0 ||
        Number(i.session_log_bin) !== 1 ||
        Number(i.autocommit) !== 1 ||
        Number(i.fk_checks) !== 1 ||
        !Number.isSafeInteger(Number(i.cid)) ||
        Number(i.cid) <= 0,
      "business_identity_or_settings_changed",
    );
    const [grants] = await db.query("SHOW GRANTS FOR CURRENT_USER");
    fail(privileges(grants).super, "business_super_forbidden");
    fail(businessCid !== null && businessCid !== Number(i.cid), "business_connection_id_changed");
    businessCid = Number(i.cid);
    return { ...i, cid: Number(i.cid) };
  };
  const dualFence = async (admin, original, context) => {
    const identity = await inspectTaskDbaIdentity(admin, {
      expectedAccount: cfg.dbaAccount,
      expectedServerUuid: cfg.serverUuid,
    });
    fail(
      identity.cid === original.cid ||
        identity.sql_mode !== original.sql_mode ||
        identity.charset !== original.charset ||
        identity.collation !== original.collation,
      "session_context_changed",
    );
    const [[lock]] = await admin.query("SELECT IS_USED_LOCK(?) owner", [LOCK]);
    fail(Number(lock.owner) !== original.cid, "business_lock_lost");
    const [sessions] = await admin.query(
      "SELECT ID id,USER user,DB db FROM information_schema.PROCESSLIST WHERE DB=DATABASE() OR ID IN (?,?) ORDER BY ID",
      [original.cid, identity.cid],
    );
    fail(
      sessions.length !== 2 ||
        sessions.some(
          (s) =>
            s.db !== "product_scout" ||
            ![original.cid, identity.cid].includes(Number(s.id)) ||
            s.user !==
              (Number(s.id) === original.cid ? cfg.businessAccount : cfg.dbaAccount).split("@")[0],
        ) ||
        new Set(sessions.map((s) => Number(s.id))).size !== 2,
      "extra_or_unattributed_session",
    );
    const observation = await call.observeDbaStopped(admin, {
      expectedDbaAccount: cfg.dbaAccount,
      coordinatorPid: cfg.boundary.coordinatorPid,
    });
    assertTaskCleanupStoppedProcessBoundary(observation, cfg.boundary);
    fail(
      JSON.stringify(Object.keys(observation.db_connections ?? {}).sort()) !==
        JSON.stringify(["node", "worker", "python", "unattributed"].sort()) ||
        observation.db_connections.node !== 0 ||
        observation.db_connections.worker !== 0 ||
        observation.db_connections.python !== 0 ||
        observation.db_connections.unattributed !== 1,
      "dual_phase_process_connections_changed",
    );
    await authorize(context);
    return identity;
  };
  const checkPrior = async () => {
    const originals = await call.readPriorJournals();
    fail(!Array.isArray(originals) || originals.length !== 2, "prior_unknown_journal_changed");
    for (let i = 0; i < 2; i++) {
      const raw = originals[i];
      fail(
        !(raw instanceof Uint8Array) ||
          raw.byteLength > 16 * 1024 * 1024 ||
          createHash("sha256").update(raw).digest("hex") !== cfg.priorJournals[i].sha256,
        "prior_unknown_journal_changed",
      );
      const records = Buffer.from(raw)
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const tail = records.at(-1);
      fail(
        i === 0
          ? tail?.kind !== "started" || tail.index !== 2
          : tail?.kind !== "interrupted" || tail.uncertain_step !== 5 || tail.completed_steps !== 0,
        "prior_unknown_not_adoptable",
      );
    }
  };
  const authorize = async (context) => {
    await checkPrior();
    const answer = await call.authorizeStep(context);
    fail(
      answer?.status !== "dba_trigger_step_authorized" ||
        answer.step_binding_sha256 !== hash(context),
      "independent_approval_required",
    );
  };
  return Object.freeze({
    // Full dual-identity read-only gate before any business schema mutation.
    async verifyInitialBoundary(db, context) {
      fail(
        poisoned || completed || busy || position !== 0 || rows.length !== 0,
        "initial_boundary_no_retry",
      );
      fail(
        context?.index !== steps[0].index || context?.action !== "task_dba_trigger_step",
        "initial_boundary_scope_changed",
      );
      busy = true;
      let admin = null;
      try {
        await authorize(context);
        const original = await business(db);
        await audit({ phase: "preflight_started", step: context });
        admin = await call.connectDba();
        fail(
          !admin || admin === db || typeof admin.end !== "function",
          "separate_dba_connection_required",
        );
        await dualFence(admin, original, context);
        const closing = admin;
        admin = null; // Lost close acknowledgment is not an invitation to retry.
        await closing.end();
        await business(db);
        await authorize(context);
        await audit({ phase: "preflight_verified", execution: "not_attempted" });
      } catch (cause) {
        poisoned = true;
        try {
          await audit({ phase: "preflight_interrupted", execution: "not_attempted" });
        } catch {
          /* Preserve the original failure and existing audit. */
        }
        throw new Error("task_dba_initial_boundary_failed_no_mutation", { cause });
      } finally {
        if (admin !== null && admin !== db) {
          try {
            await admin.end();
          } catch {
            poisoned = true;
          }
        }
        busy = false;
      }
    },
    async execute(db, { index, sql, binding } = {}) {
      fail(poisoned || completed || busy, "no_retry_or_parallel_execution");
      busy = true;
      let admin = null,
        attempted = false;
      try {
        fail(boundDb !== null && db !== boundDb, "business_connection_changed");
        boundDb = db;
        const step = steps[position];
        fail(
          !step ||
            index !== step.index ||
            sql !== step.sql ||
            binding?.build_sha !== cfg.buildSha ||
            binding?.schema_sha256 !== cfg.schemaSha256 ||
            binding?.replacement_forward_sha256 !== cfg.forwardSha256 ||
            binding?.action !== "task_compatibility_rebase" ||
            binding?.new_journal_path === path,
          "step_or_scope_changed",
        );
        fail(coreBindingSha !== null && hash(binding) !== coreBindingSha, "core_binding_changed");
        coreBindingSha = hash(binding);
        const match =
          /^CREATE TRIGGER `([a-z0-9_]+)` (BEFORE) (INSERT|UPDATE) ON `([a-z0-9_]+)` FOR EACH ROW ([\s\S]+)$/.exec(
            sql,
          );
        fail(!match, "compiler_trigger_required");
        const definer = cfg.businessAccount
          .split("@")
          .map((s) => "'" + s + "'")
          .join("@");
        const dbaSql = sql.replace(/^CREATE TRIGGER /, "CREATE DEFINER=" + definer + " TRIGGER ");
        const context = Object.freeze({
          action: "task_dba_trigger_step",
          build_sha: cfg.buildSha,
          schema_sha256: cfg.schemaSha256,
          forward_sha256: cfg.forwardSha256,
          core_binding_sha256: hash(binding),
          identity_reference_sha256: cfg.identityReferenceSha256,
          prior_journals_sha256: hash(cfg.priorJournals),
          boundary_sha256: hash(cfg.boundary),
          dba_account: cfg.dbaAccount,
          business_account: cfg.businessAccount,
          server_uuid: cfg.serverUuid,
          index,
          sql_sha256: hash(sql),
          dba_sql_sha256: hash(dbaSql),
          audit_path: path,
        });
        await authorize(context);
        const original = await business(db);
        const [existing] = await db.query(
          "SELECT TRIGGER_NAME name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=?",
          [match[1]],
        );
        fail(existing.length !== 0, "existing_trigger_refuse_replay");
        const fields = [
          ...new Set([...match[5].matchAll(/NEW\.`(historical_[a-z0-9_]+)`/g)].map((x) => x[1])),
        ].sort();
        const [columns] = await db.query(
          "SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
          [match[4]],
        );
        fail(
          !fields.length || fields.some((f) => !columns.some((c) => c.name === f)),
          "required_history_columns_missing",
        );
        await audit({ phase: "intent", step: context });
        admin = await call.connectDba();
        fail(
          !admin ||
            admin === db ||
            typeof admin.query !== "function" ||
            typeof admin.end !== "function",
          "separate_dba_connection_required",
        );
        const before = await dualFence(admin, original, context);
        await audit({
          phase: "started",
          index,
          business_connection_id: original.cid,
          dba_connection_id: before.cid,
        });
        attempted = true;
        await admin.query(dbaSql); // Exactly once, no retry/fallback, no SET/GRANT/business DML.
        await dualFence(admin, original, context);
        await admin.end();
        admin = null;
        await business(db);
        const [actual] = await db.query(
          "SELECT TRIGGER_NAME name,DEFINER definer,ACTION_TIMING timing,EVENT_MANIPULATION event,EVENT_OBJECT_TABLE table_name,ACTION_STATEMENT statement FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME=?",
          [match[1]],
        );
        fail(
          actual.length !== 1 ||
            actual[0].name !== match[1] ||
            actual[0].definer !== cfg.businessAccount ||
            actual[0].timing !== match[2] ||
            actual[0].event !== match[3] ||
            actual[0].table_name !== match[4] ||
            normalize(actual[0].statement) !== normalize(match[5]),
          "trigger_readback_changed",
        );
        await authorize(context);
        await audit({ phase: "verified", index, trigger: match[1], dba_sql_sha256: hash(dbaSql) });
        position++;
      } catch (cause) {
        poisoned = true;
        try {
          await audit({
            phase: "interrupted",
            index,
            execution: attempted ? "unknown" : "not_attempted",
            verified_triggers: position,
          });
        } catch {
          /* retain original cause */
        }
        throw new Error("task_dba_stopped_no_automatic_replay", { cause });
      } finally {
        if (admin !== null && admin !== db) {
          try {
            await admin.end();
          } catch {
            poisoned = true;
          }
        }
        busy = false;
      }
    },
    async assertComplete(db, binding) {
      fail(
        poisoned ||
          completed ||
          busy ||
          db !== boundDb ||
          position !== 26 ||
          binding.build_sha !== cfg.buildSha,
        "all_triggers_not_verified",
      );
      busy = true;
      try {
        await checkPrior();
        await business(db);
        await audit({ phase: "all_triggers_verified", verified_triggers: position });
        completed = true;
        return { status: "all_dba_triggers_verified", verified_triggers: position };
      } catch (cause) {
        poisoned = true;
        throw new Error("task_dba_completion_unverified_no_retry", { cause });
      } finally {
        busy = false;
      }
    },
  });
}
