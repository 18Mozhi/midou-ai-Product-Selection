import type { Pool, RowDataPacket } from "mysql2/promise";

export async function readInstalledErpImportHistory(db: Pick<Pool, "query">) {
  const [rows] = await db.query<RowDataPacket[]>(
    "SHOW FULL COLUMNS FROM erp_product_import_operations WHERE Field IN ('task_id','historical_task_id')",
  );
  if (!rows.some((row) => row.Field === "historical_task_id")) return false;
  if (
    rows.length !== 2 ||
    ["task_id", "historical_task_id"].some(
      (field) =>
        rows.filter(
          (row) =>
            row.Field === field &&
            row.Type === "char(36)" &&
            row.Null === "YES" &&
            ["ascii_general_ci", "ascii_bin"].includes(row.Collation),
        ).length !== 1,
    )
  )
    throw Error("erp_import_history_schema_incomplete");
  return true;
}

export const accountErpImportReplaySql = (native: boolean, history = false) => {
  if (history) {
    if (!native) throw Error("erp_import_history_scope_invalid");
    return (
      "SELECT o.result_json,COALESCE(o.task_id,o.historical_task_id) task_id," +
      "(own.account_id IS NOT NULL AND o.historical_task_id IS NOT NULL " +
      "AND (o.task_id IS NULL OR o.task_id=o.historical_task_id) " +
      "AND ((t.id IS NOT NULL AND t.account_id=own.account_id) OR (t.id IS NULL AND o.task_id IS NULL))) AS owned " +
      "FROM erp_product_import_operations o " +
      "JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25 " +
      "LEFT JOIN account_owned_records own ON own.source_table='collection_tasks' AND own.source_id=o.historical_task_id " +
      "AND own.account_id=o.actor_id AND (own.reason='exclusive_owner' OR " +
      "(own.reason IN ('shared','unassigned') AND own.account_id=cut.primary_account_id)) " +
      "LEFT JOIN collection_tasks t ON t.id=COALESCE(o.task_id,o.historical_task_id) " +
      "WHERE o.actor_id=? AND o.idempotency_key=? LIMIT 1 LOCK IN SHARE MODE"
    );
  }
  return (
    "SELECT o.result_json,o.task_id,own.account_id IS NOT NULL AS owned " +
    "FROM erp_product_import_operations o JOIN collection_tasks t ON t.id=o.task_id " +
    "JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25 " +
    "LEFT JOIN account_owned_records own ON own.source_table='collection_tasks' AND own.source_id=t.id " +
    "AND own.account_id=o.actor_id AND (own.reason='exclusive_owner' OR " +
    "(own.reason IN ('shared','unassigned') AND own.account_id=cut.primary_account_id)) " +
    (native ? "AND t.account_id=own.account_id " : "") +
    "WHERE o.actor_id=? AND o.idempotency_key=? LIMIT 1 LOCK IN SHARE MODE"
  );
};
