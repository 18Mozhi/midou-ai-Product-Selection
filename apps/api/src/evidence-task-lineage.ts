import type { PoolConnection, RowDataPacket } from "mysql2/promise";

/** Detect the exact paired snapshot contract; never cache a pre-migration shape. */
export async function evidenceTaskHistoryReady(db: Pick<PoolConnection, "query">) {
  const [columns] = await db.query<RowDataPacket[]>(
    "SHOW COLUMNS FROM raw_evidence WHERE Field IN ('historical_collection_task_id','historical_collection_subquery_id')",
  );
  if (!columns.length) return false;
  if (
    columns.length !== 2 ||
    columns
      .map((c) => c.Field)
      .sort()
      .join(",") !== "historical_collection_subquery_id,historical_collection_task_id" ||
    columns.some((c) => c.Type !== "char(36)" || c.Null !== "YES")
  )
    throw new Error("evidence_task_history_schema_incomplete");
  return true;
}

export const evidenceHistoricalTaskId =
  "COALESCE(e.collection_task_id,e.historical_collection_task_id)";
const subqueryId = "COALESCE(e.collection_subquery_id,e.historical_collection_subquery_id)";

/** Exact evidence row, original IDs, sealed owners. No latest-record or cross-chain fallback. */
export const historicalEvidenceTaskJoins = `
LEFT JOIN collection_tasks et ON et.id=${evidenceHistoricalTaskId}
LEFT JOIN collection_subqueries eq ON eq.id=${subqueryId}
JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25
JOIN account_owned_records evidence_owner ON evidence_owner.source_table='raw_evidence'
  AND evidence_owner.source_id=e.id AND evidence_owner.account_id=e.account_id
  AND (evidence_owner.reason='exclusive_owner' OR
    (evidence_owner.reason IN ('shared','unassigned') AND e.account_id=cut.primary_account_id))
JOIN account_owned_records task_owner ON task_owner.source_table='collection_tasks'
  AND task_owner.source_id=${evidenceHistoricalTaskId} AND task_owner.account_id=e.account_id
  AND (task_owner.reason='exclusive_owner' OR
    (task_owner.reason IN ('shared','unassigned') AND e.account_id=cut.primary_account_id))
  AND e.historical_collection_task_id IS NOT NULL
  AND (e.collection_task_id IS NULL OR e.collection_task_id=e.historical_collection_task_id)
  AND ((et.id IS NOT NULL AND et.account_id=e.account_id) OR
    (et.id IS NULL AND e.collection_task_id IS NULL))
JOIN account_owned_records subquery_owner ON subquery_owner.source_table='collection_subqueries'
  AND subquery_owner.source_id=${subqueryId} AND subquery_owner.account_id=e.account_id
  AND (subquery_owner.reason='exclusive_owner' OR
    (subquery_owner.reason IN ('shared','unassigned') AND e.account_id=cut.primary_account_id))
  AND e.historical_collection_subquery_id IS NOT NULL
  AND (e.collection_subquery_id IS NULL OR e.collection_subquery_id=e.historical_collection_subquery_id)
  AND ((eq.id IS NOT NULL AND eq.task_id=${evidenceHistoricalTaskId} AND eq.provider_id=e.provider_id) OR
    (eq.id IS NULL AND e.collection_subquery_id IS NULL))
LEFT JOIN account_retirement_records sealed_task ON sealed_task.run_id=cut.source_run_id
  AND sealed_task.source_table='collection_tasks' AND sealed_task.source_id=${evidenceHistoricalTaskId}`;
