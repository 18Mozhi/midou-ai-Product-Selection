import type { Pool, RowDataPacket } from "mysql2/promise";

/** Installed schema capability only. Never a browser or environment override. */
export async function readInstalledTaskReferenceHistory(
  db: Pick<Pool, "query">,
  queryHistory: boolean,
) {
  if (!queryHistory) return false;
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,CHARACTER_SET_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('selection_journeys','provider_parser_samples') AND COLUMN_NAME IN ('historical_task_id','historical_browser_job_id')",
  );
  for (const [table, column] of [
    ["selection_journeys", "historical_task_id"],
    ["provider_parser_samples", "historical_browser_job_id"],
  ]) {
    if (
      rows.filter(
        (r) =>
          r.TABLE_NAME === table &&
          r.COLUMN_NAME === column &&
          r.COLUMN_TYPE === "char(36)" &&
          r.IS_NULLABLE === "YES" &&
          r.CHARACTER_SET_NAME === "ascii",
      ).length !== 1
    )
      throw Error("task_reference_history_schema_incomplete");
  }
  return true;
}

/** Keep the original browser-job ID, not a stringified NULL or an invented execution. */
export function parserSampleJobId(row: Record<string, unknown>) {
  const live = row.browser_job_id,
    historical = row.historical_browser_job_id;
  if (live != null && historical != null && String(live) !== String(historical))
    throw Error("parser_sample_history_conflict");
  const value = live ?? historical;
  if (value == null) throw Error("parser_sample_history_missing");
  return String(value);
}
