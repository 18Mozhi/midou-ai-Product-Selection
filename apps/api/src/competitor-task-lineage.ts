import { historicalEvidenceTaskJoins } from "./evidence-task-lineage.js";

type Column = {
  TABLE_NAME: string;
  COLUMN_NAME: string;
  COLUMN_TYPE?: string;
  IS_NULLABLE?: string;
};
export function competitorQueryHistoryReady(rows: Column[]) {
  const contract = [
    ["raw_evidence", "historical_collection_task_id", "char(36)"],
    ["raw_evidence", "historical_collection_subquery_id", "char(36)"],
    ["collection_task_evidence_links", "historical_collection_task_id", "char(36)"],
    ["collection_task_evidence_links", "historical_collection_subquery_id", "char(36)"],
    ["collection_task_evidence_links", "historical_subquery_target_json", "json"],
    ["collection_task_evidence_links", "historical_subquery_ordinal", "smallint(5) unsigned"],
  ];
  const present = rows.filter((r) =>
    contract.some(([table, column]) => r.TABLE_NAME === table && r.COLUMN_NAME === column),
  );
  if (!present.length) return false;
  if (
    present.length !== contract.length ||
    contract.some(([table, column, type]) => {
      const found = present.filter((r) => r.TABLE_NAME === table && r.COLUMN_NAME === column);
      const row = found[0];
      return found.length !== 1 || !row || row.COLUMN_TYPE !== type || row.IS_NULLABLE !== "YES";
    })
  )
    throw Error("competitor_query_history_schema_incomplete");
  return true;
}
const own = (table: string, id: string) => `EXISTS (SELECT 1 FROM account_owned_records hist_owner
  WHERE hist_owner.source_table='${table}' AND hist_owner.source_id=${id} AND hist_owner.account_id=e.account_id
  AND (hist_owner.reason='exclusive_owner' OR (hist_owner.reason IN ('shared','unassigned') AND e.account_id=cut.primary_account_id)))`;
export const historicalCompetitorOrigin = (record: "n_signal" | "n_detail") =>
  `EXISTS (SELECT 1 FROM raw_evidence e ${historicalEvidenceTaskJoins}
    WHERE e.id=${record}.raw_evidence_id AND e.provider_id=${record}.provider_id
    AND e.account_id=co.account_id AND ${record}.account_id=e.account_id
    AND ${record}.history_chain=e.history_chain)`;

/** Per-link query context, NOT the raw capture's query: deduplicated evidence may serve another task. */
export const historicalCompetitorDetail = `EXISTS (SELECT 1 FROM raw_evidence e
  ${historicalEvidenceTaskJoins}
  JOIN normalized_records n_detail ON n_detail.id=CONVERT(RIGHT(s.source_ref_id,36) USING ascii)
    AND n_detail.raw_evidence_id=e.id AND n_detail.provider_id=e.provider_id AND n_detail.account_id=e.account_id
    AND n_detail.history_chain=e.history_chain AND n_detail.status IN ('active','superseded')
  JOIN collection_task_evidence_links l_detail ON l_detail.raw_evidence_id=e.id
    AND l_detail.normalized_record_id=n_detail.id AND l_detail.provider_id=e.provider_id
  LEFT JOIN collection_tasks linked_task ON linked_task.id=l_detail.historical_collection_task_id
  LEFT JOIN collection_subqueries linked_query ON linked_query.id=l_detail.historical_collection_subquery_id
  JOIN competitors c_detail ON c_detail.id=CONVERT(JSON_UNQUOTE(JSON_EXTRACT(l_detail.historical_subquery_target_json,'$.competitor_id')) USING ascii)
    AND c_detail.account_id=e.account_id
  WHERE e.id=s.evidence_id AND e.account_id=co.account_id AND LEFT(s.source_ref_id,11)='collection:'
    AND l_detail.historical_collection_task_id=CONVERT(SUBSTRING(s.source_ref_id,12,36) USING ascii)
    AND l_detail.historical_collection_subquery_id IS NOT NULL AND l_detail.historical_subquery_ordinal IS NOT NULL
    AND (l_detail.collection_task_id IS NULL OR l_detail.collection_task_id=l_detail.historical_collection_task_id)
    AND (l_detail.collection_subquery_id IS NULL OR l_detail.collection_subquery_id=l_detail.historical_collection_subquery_id)
    AND ((linked_task.id IS NOT NULL AND linked_task.account_id=e.account_id) OR (linked_task.id IS NULL AND l_detail.collection_task_id IS NULL))
    AND ((linked_query.id IS NOT NULL AND linked_query.task_id=l_detail.historical_collection_task_id
      AND linked_query.provider_id=e.provider_id AND linked_query.ordinal=l_detail.historical_subquery_ordinal
      AND CAST(linked_query.target_json AS BINARY)=CAST(l_detail.historical_subquery_target_json AS BINARY))
      OR (linked_query.id IS NULL AND l_detail.collection_subquery_id IS NULL))
    AND ${own("normalized_records", "n_detail.id")}
    AND ${own("collection_task_evidence_links", "l_detail.id")}
    AND ${own("collection_tasks", "l_detail.historical_collection_task_id")}
    AND ${own("collection_subqueries", "l_detail.historical_collection_subquery_id")}
    AND c_detail.id=s.competitor_id
    AND BINARY JSON_UNQUOTE(JSON_EXTRACT(l_detail.historical_subquery_target_json,'$.competitor_id'))=BINARY s.competitor_id
    AND BINARY UPPER(JSON_UNQUOTE(JSON_EXTRACT(n_detail.payload_json,'$.asin')))=BINARY UPPER(c_detail.external_id)
    AND JSON_UNQUOTE(JSON_EXTRACT(l_detail.historical_subquery_target_json,'$.projection_type'))='competitor_snapshot'
    AND JSON_UNQUOTE(JSON_EXTRACT(l_detail.historical_subquery_target_json,'$.page_url')) REGEXP '^https://www[.]amazon[.]com/([^?#]*/)?(dp|gp/product)/[A-Za-z0-9]{10}([/?#]|$)')`;
