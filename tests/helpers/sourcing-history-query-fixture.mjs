import { competitorQueryFixture } from "./competitor-query-lineage-fixture.mjs";
import { ids, id } from "./evidence-lineage-query-fixture.mjs";
export function sourcingHistoryFixture({ legacy = false, image = true } = {}) {
  const f = competitorQueryFixture(),
    db = f.sql,
    search = id(40),
    op = id(41),
    opLink = id(42),
    imageProvider = id(30),
    imageQuery = id(31);
  const imageUrl = "https://cbu01.alicdn.com/img/owned-fixture.jpg",
    fallback = "https://m.media-amazon.com/images/I/owned-fixture.jpg",
    now = "2026-11-30T12:00:00.000Z";
  db.exec(`ALTER TABLE collection_tasks ADD COLUMN request_id TEXT;ALTER TABLE collection_tasks ADD COLUMN trace_id TEXT;
  ALTER TABLE collection_tasks ADD COLUMN status TEXT;ALTER TABLE collection_tasks ADD COLUMN available_at TEXT;
  ALTER TABLE collection_tasks ADD COLUMN successful_subquery_count INTEGER;ALTER TABLE collection_tasks ADD COLUMN failed_subquery_count INTEGER;ALTER TABLE collection_tasks ADD COLUMN blocked_subquery_count INTEGER;
  ALTER TABLE collection_subqueries ADD COLUMN status TEXT;
  UPDATE collection_tasks SET request_id='task-request',trace_id='task-trace',status='succeeded',available_at='${now}',successful_subquery_count=1,failed_subquery_count=0,blocked_subquery_count=0;
  UPDATE collection_subqueries SET status='succeeded';
  CREATE TABLE opportunities(id TEXT PRIMARY KEY,account_id TEXT,name TEXT,lifecycle_status TEXT);
  CREATE TABLE opportunity_evidence_links(id TEXT PRIMARY KEY,opportunity_id TEXT,raw_evidence_id TEXT,provider_id TEXT,created_at TEXT);
  CREATE TABLE sourcing_searches(id TEXT PRIMARY KEY,collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,
   historical_collection_task_id TEXT,historical_task_request_id TEXT,historical_task_trace_id TEXT,historical_image_subquery_id TEXT,historical_image_provider_id TEXT,historical_image_target_json TEXT,historical_image_ordinal INTEGER,
   input_type TEXT,input_ref TEXT,status TEXT,candidate_count INTEGER,missing_fields_json TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT,request_id TEXT,trace_id TEXT);
  CREATE TABLE sourcing_candidates(id TEXT PRIMARY KEY,search_id TEXT,raw_evidence_id TEXT,normalized_record_id TEXT,provider_id TEXT,created_at TEXT);
  CREATE TABLE supplier_quotes(id TEXT PRIMARY KEY,candidate_id TEXT,is_current INTEGER,quote_version INTEGER,specification TEXT,moq INTEGER,quoted_price REAL,currency TEXT,lead_time_days INTEGER,location TEXT,confidence_value REAL,observed_at TEXT,evidence_id TEXT,stability_status TEXT,risk_level TEXT);
  CREATE TABLE sourcing_comparisons(id TEXT PRIMARY KEY,name TEXT,quote_ids_json TEXT,conclusion TEXT,created_at TEXT);`);
  f.insert("providers", {
    id: imageProvider,
    name: "owned image provider",
    code: "1688_search",
    status: "enabled",
  });
  const target = JSON.stringify({
    image_url: imageUrl,
    projection_type: "sourcing_search",
    search_id: search,
  });
  if (image)
    f.insert("collection_subqueries", {
      id: imageQuery,
      task_id: ids.task,
      provider_id: imageProvider,
      target_json: target,
      ordinal: 1,
      status: "succeeded",
    });
  f.insert("opportunities", {
    id: op,
    account_id: ids.account,
    name: "owned opportunity",
    lifecycle_status: "active",
  });
  f.insert("opportunity_evidence_links", {
    id: opLink,
    opportunity_id: op,
    raw_evidence_id: ids.evidence,
    provider_id: ids.provider,
    created_at: now,
  });
  f.insert("sourcing_searches", {
    id: search,
    collection_task_id: ids.task,
    historical_collection_task_id: ids.task,
    historical_task_request_id: "task-request",
    historical_task_trace_id: "task-trace",
    historical_image_subquery_id: image ? imageQuery : null,
    historical_image_provider_id: image ? imageProvider : null,
    historical_image_target_json: image ? target : null,
    historical_image_ordinal: image ? 1 : null,
    input_type: "opportunity",
    input_ref: legacy ? "original imported request" : op,
    status: "succeeded",
    candidate_count: 0,
    missing_fields_json: "[]",
    created_at: now,
    updated_at: now,
    deleted_at: null,
    request_id: "task-request",
    trace_id: "task-trace",
  });
  const payload = JSON.stringify({
    asin: "B0FR7TKH1X",
    canonical_url: "https://www.amazon.com/dp/B0FR7TKH1X",
    image_url: fallback,
  });
  db.prepare("UPDATE normalized_records SET payload_json=?").run(payload);
  for (const [table, key] of [
    ["opportunities", op],
    ["opportunity_evidence_links", opLink],
    ["sourcing_searches", search],
    ...(image ? [["collection_subqueries", imageQuery]] : []),
  ])
    f.insert("account_owned_records", {
      source_table: table,
      source_id: key,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
  const original = f.db.query.bind(f.db),
    calls = [];
  f.db.query = (sql, args = []) => {
    calls.push({ sql, args });
    if (
      sql.includes("FROM information_schema.COLUMNS") &&
      sql.includes("TABLE_NAME IN ('raw_evidence','normalized_records')")
    )
      return Promise.resolve([
        [
          { table_name: "raw_evidence", column_name: "account_id" },
          { table_name: "normalized_records", column_name: "account_id" },
        ],
      ]);
    if (sql.includes("JOIN trend_signals")) return Promise.resolve([[]]); // ERP reference has no trend signal in this synthetic opportunity.
    if (args.some(Array.isArray)) {
      const expanded = [];
      let index = 0;
      sql = sql.replace(/\?/g, () => {
        const v = args[index++];
        expanded.push(...(Array.isArray(v) ? v : [v]));
        return Array.isArray(v) ? v.map(() => "?").join(",") : "?";
      });
      args = expanded;
    }
    const translated = sql
      .replace(/ USING utf8mb4/g, " USING ascii")
      .replace(/COLLATE utf8mb4_unicode_ci/g, "COLLATE NOCASE");
    return original(translated, args);
  };
  return { ...f, search, op, imageQuery, imageProvider, imageUrl, fallback, calls };
}
