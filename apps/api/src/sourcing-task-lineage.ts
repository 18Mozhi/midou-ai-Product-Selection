import type { Pool, RowDataPacket } from "mysql2/promise";
import { rehearsalOwns } from "./account-read-rehearsal.js";

// These are copies of original task audit coordinates and the first original image query,
// not execution state or an alternate search request accepted from the browser.
export const sourcingHistoryColumns = {
  historical_collection_task_id: "char(36)",
  historical_task_request_id: "varchar(128)",
  historical_task_trace_id: "varchar(128)",
  historical_image_subquery_id: "char(36)",
  historical_image_provider_id: "char(36)",
  historical_image_target_json: "json",
  historical_image_ordinal: "smallint(5) unsigned",
} as const;
export const sourcingHistoryIndexes = [
  {
    table: "collection_task_evidence_links",
    name: "idx_collection_evidence_historical_query",
    columns: ["historical_collection_subquery_id", "provider_id"],
  },
  {
    table: "collection_task_evidence_links",
    name: "idx_collection_evidence_historical_task",
    columns: ["historical_collection_task_id", "raw_evidence_id"],
  },
  {
    table: "sourcing_searches",
    name: "idx_sourcing_historical_task",
    columns: ["historical_collection_task_id"],
  },
] as const;
export async function readInstalledSourcingHistory(db: Pick<Pool, "query">, queryHistory: boolean) {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,CHARACTER_SET_NAME FROM information_schema.COLUMNS " +
      "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sourcing_searches' AND COLUMN_NAME LIKE 'historical_%'",
  );
  const fields = Object.entries(sourcingHistoryColumns);
  const selected = rows.filter((r) => fields.some(([name]) => r.COLUMN_NAME === name));
  if (!selected.length) return false;
  if (
    !queryHistory ||
    fields.some(
      ([name, type]) =>
        selected.filter(
          (r) =>
            r.COLUMN_NAME === name &&
            r.COLUMN_TYPE === type &&
            r.IS_NULLABLE === "YES" &&
            (!/^(char|varchar)/.test(type) || r.CHARACTER_SET_NAME === "ascii"),
        ).length !== 1,
    )
  )
    throw Error("sourcing_history_schema_incomplete");
  const [indexes] = await db.query<RowDataPacket[]>(
    "SELECT TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX,COLUMN_NAME,SUB_PART,NON_UNIQUE,INDEX_TYPE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('sourcing_searches','collection_task_evidence_links')",
  );
  for (const expected of sourcingHistoryIndexes) {
    const actual = indexes
      .filter((r) => r.TABLE_NAME === expected.table && r.INDEX_NAME === expected.name)
      .sort((a, b) => Number(a.SEQ_IN_INDEX) - Number(b.SEQ_IN_INDEX));
    if (
      actual.length !== expected.columns.length ||
      actual.some(
        (r, i) =>
          Number(r.SEQ_IN_INDEX) !== i + 1 ||
          r.COLUMN_NAME !== expected.columns[i] ||
          r.SUB_PART != null ||
          Number(r.NON_UNIQUE) !== 1 ||
          r.INDEX_TYPE !== "BTREE",
      )
    )
      throw Error("sourcing_history_index_not_ready");
  }
  return true;
}
export const historicalSourcingTaskId = (search: string) =>
  `COALESCE(${search}.collection_task_id,${search}.historical_collection_task_id)`;
export const historicalSourcingTaskProof = (search: string, account: string) =>
  `${search}.historical_collection_task_id IS NOT NULL
   AND ${search}.historical_task_request_id IS NOT NULL AND ${search}.historical_task_trace_id IS NOT NULL
   AND (${search}.collection_task_id IS NULL OR ${search}.collection_task_id=${search}.historical_collection_task_id)
   AND ${rehearsalOwns("collection_tasks", historicalSourcingTaskId(search), account)}
   AND ((EXISTS (SELECT 1 FROM collection_tasks retained_search_task
     WHERE retained_search_task.id=${search}.historical_collection_task_id AND retained_search_task.account_id=${account}
       AND BINARY retained_search_task.request_id=BINARY ${search}.historical_task_request_id
       AND BINARY retained_search_task.trace_id=BINARY ${search}.historical_task_trace_id))
     OR (${search}.collection_task_id IS NULL AND NOT EXISTS (SELECT 1 FROM collection_tasks retained_search_task
       WHERE retained_search_task.id=${search}.historical_collection_task_id)))`;

export const historicalSourcingImageSql = (search: string, account: string) =>
  `(SELECT JSON_UNQUOTE(JSON_EXTRACT(${search}.historical_image_target_json,'$.image_url'))
   FROM providers retained_image_provider WHERE retained_image_provider.id=${search}.historical_image_provider_id
     AND retained_image_provider.code='1688_search'
     AND ${historicalSourcingTaskProof(search, account)}
     AND ${search}.historical_image_subquery_id IS NOT NULL AND ${search}.historical_image_ordinal IS NOT NULL
     AND ${rehearsalOwns("collection_subqueries", `${search}.historical_image_subquery_id`, account)}
     AND JSON_UNQUOTE(JSON_EXTRACT(${search}.historical_image_target_json,'$.image_url')) LIKE 'https://%'
     AND (EXISTS (SELECT 1 FROM collection_subqueries retained_image_query
       WHERE retained_image_query.id=${search}.historical_image_subquery_id
         AND retained_image_query.task_id=${search}.historical_collection_task_id
         AND retained_image_query.provider_id=${search}.historical_image_provider_id
         AND retained_image_query.ordinal=${search}.historical_image_ordinal
         AND CAST(retained_image_query.target_json AS BINARY)=CAST(${search}.historical_image_target_json AS BINARY))
       OR (${search}.collection_task_id IS NULL AND NOT EXISTS (SELECT 1 FROM collection_subqueries retained_image_query
         WHERE retained_image_query.id=${search}.historical_image_subquery_id))))`;
