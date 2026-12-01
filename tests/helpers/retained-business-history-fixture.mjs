import { evidenceQueryFixture, ids, id } from "./evidence-lineage-query-fixture.mjs";
export function retainedBusinessFixture() {
  const f = evidenceQueryFixture(),
    db = f.sql,
    journey = id(20),
    op = id(21),
    decision = id(22),
    job = id(23),
    sample = id(24),
    operation = id(25),
    now = "2026-11-30T12:00:00.000Z";
  db.exec(`ALTER TABLE collection_tasks ADD COLUMN status TEXT;UPDATE collection_tasks SET status='succeeded';
  ALTER TABLE providers ADD COLUMN code TEXT;ALTER TABLE providers ADD COLUMN parser_version TEXT;
  UPDATE providers SET code='google_news_search',parser_version='fixture-parser-v1';
  CREATE TABLE opportunities(id TEXT PRIMARY KEY,account_id TEXT);
  CREATE TABLE selection_journeys(id TEXT PRIMARY KEY,input_kind TEXT,input_value TEXT,provider_code TEXT,task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,historical_task_id TEXT,state TEXT,created_by TEXT,created_at TEXT,decided_at TEXT,request_id TEXT,trace_id TEXT,opportunity_id TEXT);
  CREATE TABLE selection_journey_decisions(id TEXT PRIMARY KEY,journey_id TEXT,action TEXT,reason TEXT,actor_id TEXT,created_at TEXT,selected_raw_evidence_id TEXT);
  CREATE TABLE browser_collection_jobs(id TEXT PRIMARY KEY,provider_id TEXT,collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE,collection_subquery_id TEXT,crawler_run_id TEXT,status TEXT,result_json TEXT,created_at TEXT);
  CREATE TABLE crawler_browser_runs(id TEXT PRIMARY KEY,item_count INTEGER);
  CREATE TABLE browser_evidence_artifacts(id TEXT PRIMARY KEY,browser_job_id TEXT,collection_task_id TEXT,collection_subquery_id TEXT,provider_id TEXT,status TEXT,captured_at TEXT,kind TEXT,parser_version TEXT);
  CREATE TABLE provider_parser_samples(id TEXT PRIMARY KEY,provider_id TEXT,browser_job_id TEXT REFERENCES browser_collection_jobs(id) ON DELETE SET NULL,historical_browser_job_id TEXT,name TEXT,baseline_parser_version TEXT,last_replay_status TEXT,last_replay_at TEXT,review_status TEXT,reviewed_by TEXT,review_reason TEXT,reviewed_at TEXT,review_version INTEGER,created_by TEXT,created_at TEXT,updated_at TEXT,status TEXT,snapshots_json TEXT,baseline_output_json TEXT);
  CREATE TABLE provider_parser_sample_operations(id TEXT PRIMARY KEY,actor_id TEXT,route TEXT,idempotency_key TEXT,sample_id TEXT,replay_run_id TEXT,created_at TEXT);
  CREATE TABLE platform_audit_events(id TEXT PRIMARY KEY,historical_context TEXT,actor_id TEXT,action TEXT,resource_type TEXT,resource_id TEXT,outcome TEXT,request_id TEXT,trace_id TEXT,metadata TEXT,occurred_at TEXT,schema_version INTEGER);`);
  f.insert("opportunities", { id: op, account_id: ids.account });
  f.insert("selection_journeys", {
    id: journey,
    input_kind: "keyword",
    input_value: "owned fixture input",
    provider_code: "google_news_search",
    task_id: ids.task,
    historical_task_id: ids.task,
    state: "decided",
    created_by: ids.account,
    created_at: now,
    decided_at: now,
    request_id: "owned-request",
    trace_id: "owned-trace",
    opportunity_id: op,
  });
  f.insert("selection_journey_decisions", {
    id: decision,
    journey_id: journey,
    action: "adopt",
    reason: "owned fixture decision",
    actor_id: ids.account,
    created_at: now,
    selected_raw_evidence_id: ids.evidence,
  });
  for (const [table, key] of [
    ["opportunities", op],
    ["selection_journeys", journey],
    ["selection_journey_decisions", decision],
  ])
    f.insert("account_owned_records", {
      source_table: table,
      source_id: key,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
  f.insert("browser_collection_jobs", {
    id: job,
    provider_id: ids.provider,
    collection_task_id: ids.task,
    collection_subquery_id: ids.subquery,
    crawler_run_id: id(26),
    status: "succeeded",
    result_json: JSON.stringify({ snapshots: { fixture: true } }),
    created_at: now,
  });
  f.insert("provider_parser_samples", {
    id: sample,
    provider_id: ids.provider,
    browser_job_id: job,
    historical_browser_job_id: job,
    name: "owned sample",
    baseline_parser_version: "fixture-parser-v1",
    last_replay_status: "passed",
    last_replay_at: now,
    review_status: "pending",
    reviewed_by: null,
    review_reason: null,
    reviewed_at: null,
    review_version: 1,
    created_by: ids.account,
    created_at: now,
    status: "active",
    snapshots_json: JSON.stringify({ owned: "fixture, not production" }),
    baseline_output_json: JSON.stringify({ items: [{ title: "owned fixture title" }] }),
  });
  f.insert("provider_parser_sample_operations", {
    id: operation,
    actor_id: ids.account,
    route: "POST:/fixture/sample",
    idempotency_key: "owned-fixture-key",
    sample_id: sample,
    replay_run_id: null,
  });
  const original = f.db.query.bind(f.db),
    calls = [];
  f.db.query = async (sql, args = []) => {
    calls.push({ sql, args });
    if (sql.startsWith("SHOW COLUMNS FROM platform_audit_events"))
      return [[{ Field: "historical_context" }]];
    if (sql.startsWith("INSERT INTO platform_audit_events") && sql.includes("organization_id"))
      throw Object.assign(Error("native fixture has no retired columns"), {
        code: "ER_BAD_FIELD_ERROR",
        sqlMessage: "Unknown column 'organization_id' in 'field list'",
      });
    if (sql.includes("FROM information_schema.COLUMNS")) {
      if (sql.includes("COLUMN_TYPE"))
        return [
          [
            {
              TABLE_NAME: "selection_journeys",
              COLUMN_NAME: "historical_task_id",
              COLUMN_TYPE: "char(36)",
              IS_NULLABLE: "YES",
              CHARACTER_SET_NAME: "ascii",
            },
            {
              TABLE_NAME: "provider_parser_samples",
              COLUMN_NAME: "historical_browser_job_id",
              COLUMN_TYPE: "char(36)",
              IS_NULLABLE: "YES",
              CHARACTER_SET_NAME: "ascii",
            },
          ],
        ];
      return [
        [
          ...["collection_tasks", "opportunities", "raw_evidence"].map((table_name) => ({
            table_name,
            column_name: "account_id",
          })),
        ],
      ];
    }
    return original(sql, args);
  };
  f.db.getConnection = async () => ({
    query: f.db.query,
    beginTransaction: async () => db.exec("BEGIN"),
    commit: async () => db.exec("COMMIT"),
    rollback: async () => db.exec("ROLLBACK"),
    release() {},
  });
  return { ...f, journey, op, decision, job, sample, calls };
}
