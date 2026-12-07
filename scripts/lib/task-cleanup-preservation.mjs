import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { resolve, dirname, isAbsolute } from "node:path";
import { taskExecutionTables, retainedTaskLinks } from "./collection-task-provenance-plan.mjs";
import {
  checkEvidenceFile,
  checkNativeAccountEvidenceFile,
} from "../verify-account-evidence-files.mjs";
import { browserEvidenceFileSchemaPrecondition } from "./browser-evidence-preservation.mjs";
import { sourcingContextColumns } from "./sourcing-task-context-plan.mjs";

const protocol = "task-cleanup-preservation-v1";
const compatibilityProtocol = "task-compatibility-preservation-v1";
export const taskCompatibilityAddedColumns = Object.freeze(
  Object.fromEntries(
    [...new Set(retainedTaskLinks.map((x) => x[0]))].map((table) => [
      table,
      Object.freeze([
        ...retainedTaskLinks.filter((x) => x[0] === table).map((x) => "historical_" + x[1]),
        ...(table === "collection_task_evidence_links"
          ? ["historical_subquery_target_json", "historical_subquery_ordinal"]
          : []),
        ...(table === "sourcing_searches" ? Object.keys(sourcingContextColumns) : []),
      ]),
    ]),
  ),
);
const identifier = /^[a-z][a-z0-9_]*$/;
const sha = /^[a-f0-9]{64}$/;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const quote = (name) => {
  if (!identifier.test(name)) throw Error("cleanup_preservation_identifier_invalid");
  return "`" + name + "`";
};
const required = [
  ...new Set([
    ...taskExecutionTables,
    ...retainedTaskLinks.map((x) => x[0]),
    "file_assets",
    "account_owned_records",
    "account_ownership_cutover",
  ]),
];
const json = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v));

async function captureFiles(db, root) {
  const [[shape]] = await db.query(browserEvidenceFileSchemaPrecondition.sql);
  if (Number(shape?.mismatches) !== 0)
    throw Error("cleanup_preservation_native_file_schema_invalid");
  const digest = createHash("sha256");
  let last = "",
    rows = 0,
    deletedMissing = 0;
  for (;;) {
    const [page] = await db.query(
      `SELECT f.id,f.account_id,f.relative_path,f.content_sha256,f.size_bytes,f.status,
      JSON_UNQUOTE(JSON_EXTRACT(f.historical_context,'$.organization_id')) organization_id,
      JSON_UNQUOTE(JSON_EXTRACT(f.historical_context,'$.workspace_id')) workspace_id,
      fo.account_id expected_account,fo.reason,cut.primary_account_id
      FROM file_assets f LEFT JOIN account_owned_records fo ON fo.source_table='file_assets' AND fo.source_id=f.id
      LEFT JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25
      WHERE f.category='evidence' AND f.id>? ORDER BY f.id LIMIT 250`,
      [last],
    );
    if (!page.length) break;
    for (const row of page) {
      if (
        typeof row.id !== "string" ||
        row.id <= last ||
        !row.expected_account ||
        row.account_id !== row.expected_account ||
        !row.primary_account_id ||
        !(
          row.reason === "exclusive_owner" ||
          (["shared", "unassigned"].includes(row.reason) &&
            row.expected_account === row.primary_account_id)
        )
      )
        throw Error("cleanup_preservation_file_owner_or_cursor_invalid");
      const result = row.relative_path?.startsWith("accounts/")
        ? await checkNativeAccountEvidenceFile(root, row, row.expected_account)
        : await checkEvidenceFile(root, row);
      // Logical deletion before this operation is not recovery. An introduced
      // disappearance still changes the observed-state digest and fails comparison.
      const deletedMissingFile = result === "missing" && row.status === "deleted";
      if (result !== "verified" && !deletedMissingFile)
        throw Error("cleanup_preservation_file_" + result);
      digest.update(
        json([
          row.id,
          row.expected_account,
          row.relative_path,
          row.content_sha256,
          String(row.size_bytes),
          row.status,
          result,
        ]) + "\n",
      );
      rows++;
      if (deletedMissingFile) deletedMissing++;
      last = row.id;
    }
  }
  return {
    rows,
    sha256: digest.digest("hex"),
    verified: rows - deletedMissing,
    preexisting_deleted_missing: deletedMissing,
  };
}

/** Dedicated idle connection only. Caller supplies the independently enforced
 * whole-project writer fence; this library is not an executor or authorization.
 * Capture AFTER compatibility backfill, BEFORE purge, then again AFTER purge.
 * Only metadata/row hashes leave MySQL; no payloads, row IDs or file paths in result.
 */
export async function captureTaskCleanupPreservation(db, options) {
  return capturePreservation(db, options, null);
}

export async function captureTaskCompatibilityPreservation(db, options = {}) {
  if (!["before", "after"].includes(options.stage))
    throw Error("compatibility_preservation_stage_required");
  return capturePreservation(db, options, options.stage);
}

// Read-only reconstruction of ORIGINAL retained fields after an acknowledged purge.
// Historical link bytes stand in for deliberately detached active FKs; execution
// tables are still captured as actually empty, never fabricated or restored.
export async function capturePurgedTaskOriginalPreservation(db, options = {}) {
  return capturePreservation(db, options, "after_purge");
}

export function comparePurgedTaskOriginalPreservation(before, after) {
  if (before?.compatibility_phase !== "before" || after?.compatibility_phase !== "after_purge")
    throw Error("cleanup_purged_original_phase_invalid");
  // Reuse strict complete-snapshot shape validation, without claiming that removed
  // execution rows survived. Self-validation does not compare historical rows.
  compareTaskCompatibilityPreservation(before, { ...before, compatibility_phase: "after" });
  compareTaskCompatibilityPreservation(
    { ...after, compatibility_phase: "before" },
    { ...after, compatibility_phase: "after" },
  );
  if (
    taskExecutionTables.some(
      (table) => after.execution_rows[table] !== 0 || after.tables[table].rows !== 0,
    )
  )
    throw Error("cleanup_purged_original_execution_rows_remain");
  const retained = (snapshot) => ({
    identity_sha256: snapshot.identity_sha256,
    all_tables: snapshot.all_tables,
    tables: Object.fromEntries(
      Object.entries(snapshot.tables).filter(([name]) => !taskExecutionTables.includes(name)),
    ),
    files: snapshot.files,
  });
  if (json(retained(before)) !== json(retained(after)))
    throw Error("cleanup_purged_original_mismatch");
  return {
    status: "matched",
    scope: "original_retained_fields_reconstructed_from_historical_links",
    execution_tables_empty: taskExecutionTables.length,
    tables: Object.keys(retained(after).tables).length,
    verified_files: after.files.verified,
    can_purge: false,
  };
}

// The only adopted prefix supported by the separately approved rebase engine.
// No caller-provided column allowlist; the normal before/after paths stay strict.
export async function captureTaskRebasePreservation(db, options = {}) {
  return capturePreservation(db, options, "rebase_before");
}

/** Caller is the stopped-writer coordinator, not an HTTP route. No DDL is
 * allowed in mutate: MySQL DDL auto-commits and cannot satisfy this boundary. */
export async function withTaskCleanupPreservationTransaction(db, options, mutate) {
  if (typeof options?.assertFence !== "function" || typeof mutate !== "function")
    throw Error("cleanup_preservation_transaction_contract_required");
  await options.assertFence(db);
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
  let committing = false;
  try {
    const before = await capturePreservation(db, options, null, true);
    const mutation = await mutate(before);
    const after = await capturePreservation(db, options, null, true);
    const verification = verifyTaskCleanupResult(before, after);
    await options.assertFence(db);
    committing = true;
    await db.commit();
    return { before, after, verification, mutation };
  } catch (cause) {
    // A lost COMMIT acknowledgement can mean the DELETE already committed.
    // Never label that as a successful rollback or automatically retry it.
    if (committing) throw new Error("cleanup_commit_outcome_unknown_do_not_retry", { cause });
    try {
      await db.rollback();
    } catch (rollbackCause) {
      throw new AggregateError(
        [cause, rollbackCause],
        "cleanup_rollback_outcome_unknown_keep_writers_stopped",
      );
    }
    throw cause;
  }
}

async function capturePreservation(
  db,
  { evidenceRoot, assertFence } = {},
  compatibilityStage,
  ownedTransaction = false,
) {
  if (
    typeof assertFence !== "function" ||
    typeof evidenceRoot !== "string" ||
    !isAbsolute(evidenceRoot)
  )
    throw Error("cleanup_preservation_fence_and_root_required");
  const root = resolve(evidenceRoot);
  if (
    (await realpath(root)) !== root ||
    dirname(root) === root ||
    root.startsWith("\\\\") ||
    !(await stat(root)).isDirectory()
  )
    throw Error("cleanup_preservation_root_invalid");
  await assertFence(db);
  const [[identity]] = await db.query(`SELECT DATABASE() AS \`db\`,VERSION() AS \`version\`,
    @@session.time_zone AS \`time_zone\`,@@session.character_set_connection AS \`charset\`,
    @@session.collation_connection AS \`collation\`,@@session.sql_mode AS \`sql_mode\``);
  if (identity?.db !== "product_scout" || !/^5\.7\./.test(identity.version ?? ""))
    throw Error("cleanup_preservation_database_invalid");
  if (!ownedTransaction) {
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  }
  let snapshot;
  try {
    const [names] = await db.query(
      "SELECT TABLE_NAME table_name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME",
    );
    const all = names.map((x) => x.table_name).sort();
    if (
      new Set(all).size !== all.length ||
      all.some((x) => typeof x !== "string" || !identifier.test(x)) ||
      required.some((x) => !all.includes(x))
    )
      throw Error("cleanup_preservation_table_set_invalid");
    const execution_rows = {};
    for (const table of taskExecutionTables) {
      const [[row]] = await db.query("SELECT COUNT(*) row_count FROM " + quote(table));
      const count = Number(row?.row_count);
      if (!Number.isSafeInteger(count) || count < 0)
        throw Error("cleanup_preservation_execution_count_invalid");
      execution_rows[table] = count;
    }
    const tables = {};
    for (const table of all.filter((x) => compatibilityStage || !taskExecutionTables.includes(x))) {
      const [installed] = await db.query("SHOW FULL COLUMNS FROM " + quote(table));
      const added = taskCompatibilityAddedColumns[table] ?? [];
      if (
        compatibilityStage &&
        added.some(
          (name) =>
            installed.some((c) => c.Field === name) !==
            (["after", "after_purge"].includes(compatibilityStage) ||
              (compatibilityStage === "rebase_before" &&
                table === "automatic_source_schedules" &&
                name === "historical_last_task_id")),
        )
      )
        throw Error("compatibility_preservation_column_stage_invalid:" + table);
      const links = retainedTaskLinks.filter((x) => x[0] === table);
      if (
        ["after", "after_purge"].includes(compatibilityStage) &&
        links.some(([, name]) => installed.find((c) => c.Field === name)?.Null !== "YES")
      )
        throw Error("compatibility_preservation_nullable_shape_invalid:" + table);
      const metadata = compatibilityStage
        ? installed
            .filter((c) => !added.includes(c.Field))
            .map((c) =>
              links.some((x) => x[1] === c.Field) ? { ...c, Null: "APPROVED_DETACHABLE" } : c,
            )
        : installed;
      const fields = metadata.map((x) => x.Field);
      if (
        !fields.length ||
        new Set(fields).size !== fields.length ||
        fields.some((x) => typeof x !== "string" || !identifier.test(x))
      )
        throw Error("cleanup_preservation_columns_invalid:" + table);
      const [indexes] = await db.query(
        "SHOW INDEX FROM " + quote(table) + " WHERE Key_name='PRIMARY'",
      );
      const pk = [...indexes].sort((a, b) => a.Seq_in_index - b.Seq_in_index);
      if (
        !pk.length ||
        pk.some(
          (x, i) =>
            Number(x.Seq_in_index) !== i + 1 ||
            Number(x.Non_unique) !== 0 ||
            x.Sub_part != null ||
            !fields.includes(x.Column_name),
        ) ||
        new Set(pk.map((x) => x.Column_name)).size !== pk.length
      )
        throw Error("cleanup_preservation_primary_key_invalid:" + table);
      const historyLinks =
        compatibilityStage === "before"
          ? []
          : compatibilityStage === "rebase_before"
            ? links.filter(
                ([t, field]) => t === "automatic_source_schedules" && field === "last_task_id",
              )
            : links;
      for (const [, field] of historyLinks) {
        const historical = "historical_" + field;
        if (
          !installed.some((c) => c.Field === field) ||
          !installed.some((c) => c.Field === historical)
        )
          throw Error("cleanup_preservation_backfill_required:" + table);
        const [[row]] = await db.query(
          compatibilityStage === "after_purge"
            ? `SELECT COUNT(*) mismatches FROM ${quote(table)} WHERE ${quote(field)} IS NOT NULL`
            : compatibilityStage === "rebase_before"
              ? `SELECT COUNT(*) mismatches FROM ${quote(table)} WHERE NOT (CAST(${quote(field)} AS BINARY) <=> CAST(${quote(historical)} AS BINARY))`
              : `SELECT COUNT(*) mismatches FROM ${quote(table)} WHERE NOT (${compatibilityStage ? quote(field) : `COALESCE(${quote(field)},${quote(historical)})`} <=> ${quote(historical)})`,
        );
        if (Number(row?.mismatches) !== 0)
          throw Error("cleanup_preservation_history_conflict:" + table);
      }
      const expressions = fields
        .slice()
        .sort()
        .map((field) => {
          const value =
            (!compatibilityStage || compatibilityStage === "after_purge") &&
            links.some((x) => x[1] === field)
              ? `COALESCE(t.${quote(field)},t.${quote("historical_" + field)})`
              : `t.${quote(field)}`;
          return `HEX(CAST(${value} AS BINARY))`;
        });
      const digest = createHash("sha256");
      let cursor = null,
        previous = null,
        rows = 0;
      for (;;) {
        const params = [];
        const where = cursor
          ? " WHERE " +
            pk
              .map(
                (x, i) =>
                  "(" +
                  pk
                    .slice(0, i)
                    .map((p, j) => {
                      params.push(cursor[j]);
                      return "t." + quote(p.Column_name) + " <=> ?";
                    })
                    .concat((params.push(cursor[i]), "t." + quote(x.Column_name) + " > ?"))
                    .join(" AND ") +
                  ")",
              )
              .join(" OR ")
          : "";
        const [page] = await db.query(
          `SELECT ${pk.map((x, i) => "t." + quote(x.Column_name) + " __preservation_key_" + i).join(",")},SHA2(JSON_ARRAY(${expressions.join(",")}),256) digest FROM ${quote(table)} t${where} ORDER BY ${pk.map((x) => "t." + quote(x.Column_name)).join(",")} LIMIT 250`,
          params,
        );
        if (!page.length) break;
        for (const row of page) {
          const keys = pk.map((_, i) => row["__preservation_key_" + i]);
          const token = json(keys);
          if (
            !sha.test(row.digest ?? "") ||
            keys.some((x) => x == null || (typeof x === "number" && !Number.isSafeInteger(x))) ||
            token === previous
          )
            throw Error("cleanup_preservation_row_or_cursor_invalid:" + table);
          digest.update(row.digest);
          rows++;
          cursor = keys;
          previous = token;
        }
      }
      tables[table] = {
        rows,
        sha256: digest.digest("hex"),
        schema_sha256: hash(json(metadata)),
        primary_key: pk.map((x) => x.Column_name),
      };
    }
    const files = await captureFiles(db, root);
    snapshot = {
      protocol: compatibilityStage ? compatibilityProtocol : protocol,
      identity_sha256: hash(json(identity)),
      all_tables: all,
      tables,
      files,
      execution_rows,
      ...(compatibilityStage
        ? {
            compatibility_phase:
              compatibilityStage === "rebase_before" ? "before" : compatibilityStage,
          }
        : {}),
    };
  } finally {
    if (!ownedTransaction) await db.rollback();
  }
  // The fence must read the actual advisory lock/coordinator state, never a
  // cached business-table row from this repeatable-read snapshot.
  await assertFence(db);
  return snapshot;
}

export function compareTaskCleanupPreservation(before, after) {
  return comparePreservation(before, after, false);
}

export function compareTaskCompatibilityPreservation(before, after) {
  if (before?.compatibility_phase !== "before" || after?.compatibility_phase !== "after")
    throw Error("compatibility_preservation_phase_invalid");
  return comparePreservation(before, after, true);
}

function comparePreservation(before, after, compatibility) {
  const valid = (s) =>
    s?.protocol === (compatibility ? compatibilityProtocol : protocol) &&
    sha.test(s.identity_sha256 ?? "") &&
    Array.isArray(s.all_tables) &&
    new Set(s.all_tables).size === s.all_tables.length &&
    s.all_tables.every((x) => typeof x === "string" && identifier.test(x)) &&
    required.every((x) => s.all_tables.includes(x)) &&
    json(Object.keys(s.tables ?? {}).sort()) ===
      json(s.all_tables.filter((x) => compatibility || !taskExecutionTables.includes(x)).sort()) &&
    Object.values(s.tables).every(
      (t) =>
        t &&
        Number.isSafeInteger(t.rows) &&
        t.rows >= 0 &&
        sha.test(t.sha256 ?? "") &&
        sha.test(t.schema_sha256 ?? "") &&
        Array.isArray(t.primary_key) &&
        t.primary_key.length > 0 &&
        t.primary_key.every((x) => typeof x === "string" && identifier.test(x)),
    ) &&
    Number.isSafeInteger(s.files?.rows) &&
    s.files.rows >= 0 &&
    sha.test(s.files.sha256 ?? "") &&
    Number.isSafeInteger(s.files.verified) &&
    Number.isSafeInteger(s.files.preexisting_deleted_missing) &&
    s.files.verified >= 0 &&
    s.files.preexisting_deleted_missing >= 0 &&
    s.files.verified + s.files.preexisting_deleted_missing === s.files.rows &&
    json(Object.keys(s.execution_rows ?? {}).sort()) === json([...taskExecutionTables].sort()) &&
    Object.values(s.execution_rows).every((n) => Number.isSafeInteger(n) && n >= 0);
  if (!valid(before) || !valid(after)) throw Error("cleanup_preservation_snapshot_invalid");
  const retained = (s) =>
    Object.fromEntries(
      Object.entries(s).filter(([key]) =>
        compatibility ? key !== "compatibility_phase" : key !== "execution_rows",
      ),
    );
  if (json(retained(before)) !== json(retained(after)))
    throw Error("cleanup_preservation_mismatch");
  return {
    status: "matched",
    tables: Object.keys(after.tables).length,
    files: after.files.rows,
    verified_files: after.files.verified,
    preexisting_deleted_missing: after.files.preexisting_deleted_missing,
  };
}

export function verifyTaskCleanupResult(before, after) {
  const preservation = compareTaskCleanupPreservation(before, after);
  if (taskExecutionTables.some((table) => after.execution_rows[table] !== 0))
    throw Error("cleanup_execution_rows_remain");
  return {
    ...preservation,
    execution_tables_empty: taskExecutionTables.length,
  };
}
