import type { RowDataPacket } from "mysql2/promise";
import type { ParserSample, ParserSampleReplay } from "./provider-source-service.js";
import { iso } from "./mysql-provider-source-repository-shared.js";
import { parserSampleJobId } from "./retained-business-history.js";

export const parserSample = (row: RowDataPacket, actorId = ""): ParserSample => ({
  id: String(row.id),
  provider_id: String(row.provider_id),
  browser_job_id: parserSampleJobId(row),
  name: String(row.name),
  baseline_parser_version: String(row.baseline_parser_version),
  last_replay_status: row.last_replay_status,
  last_replay_at: row.last_replay_at == null ? null : iso(row.last_replay_at),
  review_status: row.review_status ?? "pending",
  reviewed_by: row.reviewed_by == null ? null : String(row.reviewed_by),
  review_reason: row.review_reason == null ? null : String(row.review_reason),
  reviewed_at: row.reviewed_at == null ? null : iso(row.reviewed_at),
  review_version: Number(row.review_version ?? 1),
  created_by: String(row.created_by ?? ""),
  can_review:
    (row.review_status ?? "pending") === "pending" && String(row.created_by ?? "") !== actorId,
  created_at: iso(row.created_at),
});
export const parserReplay = (row: RowDataPacket): ParserSampleReplay => ({
  id: String(row.id),
  sample_id: String(row.sample_id),
  provider_id: String(row.provider_id),
  parser_version: String(row.parser_version),
  status: row.status,
  diff: typeof row.diff_json === "string" ? JSON.parse(row.diff_json) : row.diff_json,
  error_code: row.error_code == null ? null : String(row.error_code),
  request_id: String(row.request_id),
  trace_id: String(row.trace_id),
  created_at: iso(row.created_at),
});
export const json = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);
