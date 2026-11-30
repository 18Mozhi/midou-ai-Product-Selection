import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
export const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
export const ids = {
  account: id(1),
  other: id(2),
  evidence: id(3),
  task: id(4),
  subquery: id(5),
  provider: id(6),
  asset: id(7),
  normalized: id(8),
  field: id(9),
};
export const content = Buffer.from("owned evidence fixture, not production");
export const digest = createHash("sha256").update(content).digest("hex");
export const relativePath = `accounts/${ids.account}/evidence/${ids.asset}/content.bin`;
/** In-memory predicate fixture, not MySQL integration or a production database copy. */
export function evidenceQueryFixture({ history = true } = {}) {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE collection_tasks(id TEXT PRIMARY KEY,account_id TEXT);
    CREATE TABLE collection_subqueries(id TEXT PRIMARY KEY,task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE,provider_id TEXT);
    CREATE TABLE raw_evidence(id TEXT PRIMARY KEY,account_id TEXT,collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,
      collection_subquery_id TEXT REFERENCES collection_subqueries(id) ON DELETE SET NULL,historical_collection_task_id TEXT,historical_collection_subquery_id TEXT,
      provider_id TEXT,history_chain BLOB,file_asset_id TEXT,source_url TEXT,canonical_url TEXT,content_sha256 TEXT,content_type TEXT,size_bytes INTEGER,
      captured_at TEXT,parser_version TEXT,adapter_version TEXT,retention_until TEXT,status TEXT,request_id TEXT,trace_id TEXT);
    CREATE TABLE account_ownership_cutover(slot TEXT PRIMARY KEY,contract_version INTEGER,primary_account_id TEXT,source_run_id TEXT);
    CREATE TABLE account_owned_records(source_table TEXT,source_id TEXT,account_id TEXT,reason TEXT,PRIMARY KEY(source_table,source_id));
    CREATE TABLE account_retirement_records(run_id TEXT,source_table TEXT,source_id TEXT,legacy_org_id TEXT,legacy_workspace_id TEXT);
    CREATE TABLE providers(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE file_assets(id TEXT PRIMARY KEY,account_id TEXT,category TEXT,status TEXT,size_bytes INTEGER,content_sha256 TEXT,relative_path TEXT);
    CREATE TABLE normalized_records(id TEXT PRIMARY KEY,account_id TEXT,raw_evidence_id TEXT,provider_id TEXT,history_chain BLOB,record_key TEXT,schema_version TEXT,
      record_version INTEGER,supersedes_record_id TEXT,correction_reason TEXT,status TEXT,request_id TEXT,trace_id TEXT,created_at TEXT);
    CREATE TABLE field_provenance(id TEXT PRIMARY KEY,raw_evidence_id TEXT,normalized_record_id TEXT,field_path TEXT,source_path TEXT,transform_version TEXT,source_value_sha256 TEXT,created_at TEXT);
    CREATE TABLE evidence_data_operations(id TEXT PRIMARY KEY,actor_id TEXT,route TEXT,idempotency_key TEXT,resource_id TEXT,result_json TEXT,created_at TEXT);
    CREATE TABLE evidence_data_events(id TEXT PRIMARY KEY,event_type TEXT,resource_type TEXT,resource_id TEXT,actor_type TEXT,actor_id TEXT,request_id TEXT,trace_id TEXT,payload_json TEXT,occurred_at TEXT);`);
  const insert = (table, row) =>
    sql
      .prepare(
        `INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row)
          .map(() => "?")
          .join(",")})`,
      )
      .run(...Object.values(row));
  const now = "2026-11-30T12:00:00.000Z",
    chain = Buffer.alloc(32, 1);
  insert("collection_tasks", { id: ids.task, account_id: ids.account });
  insert("collection_subqueries", {
    id: ids.subquery,
    task_id: ids.task,
    provider_id: ids.provider,
  });
  insert("account_ownership_cutover", {
    slot: "current",
    contract_version: 25,
    primary_account_id: ids.account,
    source_run_id: "cutover",
  });
  insert("account_retirement_records", {
    run_id: "cutover",
    source_table: "collection_tasks",
    source_id: ids.task,
    legacy_org_id: id(10),
    legacy_workspace_id: id(11),
  });
  insert("providers", { id: ids.provider, name: "owned fixture provider" });
  insert("file_assets", {
    id: ids.asset,
    account_id: ids.account,
    category: "evidence",
    status: "active",
    size_bytes: content.length,
    content_sha256: digest,
    relative_path: relativePath,
  });
  insert("raw_evidence", {
    id: ids.evidence,
    account_id: ids.account,
    collection_task_id: ids.task,
    collection_subquery_id: ids.subquery,
    historical_collection_task_id: ids.task,
    historical_collection_subquery_id: ids.subquery,
    provider_id: ids.provider,
    history_chain: chain,
    file_asset_id: ids.asset,
    source_url: "https://example.invalid/owned",
    canonical_url: "https://example.invalid/owned",
    content_sha256: digest,
    content_type: "text/plain",
    size_bytes: content.length,
    captured_at: now,
    parser_version: "fixture1",
    adapter_version: "fixture1",
    retention_until: "2030-01-01T00:00:00.000Z",
    status: "active",
    request_id: "r",
    trace_id: "t",
  });
  insert("normalized_records", {
    id: ids.normalized,
    account_id: ids.account,
    raw_evidence_id: ids.evidence,
    provider_id: ids.provider,
    history_chain: chain,
    record_key: "same-product",
    schema_version: "1",
    record_version: 1,
    supersedes_record_id: null,
    correction_reason: null,
    status: "active",
    request_id: "r",
    trace_id: "t",
    created_at: now,
  });
  insert("field_provenance", {
    id: ids.field,
    raw_evidence_id: ids.evidence,
    normalized_record_id: ids.normalized,
    field_path: "title",
    source_path: "owned.title",
    transform_version: "1",
    source_value_sha256: digest,
    created_at: now,
  });
  for (const [table, key] of [
    ["raw_evidence", "evidence"],
    ["collection_tasks", "task"],
    ["collection_subqueries", "subquery"],
    ["file_assets", "asset"],
    ["normalized_records", "normalized"],
    ["field_provenance", "field"],
  ])
    insert("account_owned_records", {
      source_table: table,
      source_id: ids[key],
      account_id: ids.account,
      reason: "exclusive_owner",
    });
  const calls = [];
  let fields = history
    ? [
        { Field: "historical_collection_task_id", Type: "char(36)", Null: "YES" },
        { Field: "historical_collection_subquery_id", Type: "char(36)", Null: "YES" },
      ]
    : [];
  const db = {
    beginTransaction: async () => sql.exec("BEGIN"),
    commit: async () => sql.exec("COMMIT"),
    rollback: async () => sql.exec("ROLLBACK"),
    release() {},
    async query(statement, args = []) {
      calls.push({ sql: statement, args });
      if (statement.startsWith("SHOW COLUMNS FROM collection_tasks"))
        return [[{ Field: "account_id" }]];
      if (statement.startsWith("SHOW COLUMNS FROM raw_evidence")) return [fields];
      if (statement.startsWith("SHOW COLUMNS FROM file_assets"))
        return [[{ Field: "account_id" }, { Field: "historical_context" }]];
      if (statement.startsWith("SHOW COLUMNS FROM data_quality_issues"))
        return [
          statement.includes("assigned_account_id")
            ? [{ Field: "assigned_account_id" }, { Field: "historical_assignee_membership_id" }]
            : [{ Field: "historical_context" }],
        ];
      if (statement.startsWith("SHOW COLUMNS FROM reconciliation_runs"))
        return [[{ Field: "historical_context" }]];
      if (statement.startsWith("SHOW COLUMNS FROM evidence_data_events")) return [[]];
      // These empty domains are not the subject of this evidence lineage fixture.
      if (statement.includes("FROM data_quality_issues i"))
        return [
          statement.includes("COUNT(*)") ? [{ total: 0, open_count: 0, critical_count: 0 }] : [],
        ];
      if (statement.includes("FROM reconciliation_runs r")) return [[]];
      // Only dialect adaptation: SQLite has no row locks and spells binary collation differently.
      const query = statement
        .replace(/\s+FOR UPDATE\s*$/i, "")
        .replace(/\bBINARY\s+(f\.relative_path|\?)/g, "$1 COLLATE BINARY");
      const prepared = sql.prepare(query),
        values = args.map((v) => (v instanceof Date ? v.toISOString() : v));
      return /^\s*SELECT/i.test(query) ? [prepared.all(...values)] : [prepared.run(...values)];
    },
    getConnection: async () => db,
  };
  return {
    sql,
    db,
    calls,
    insert,
    setHistoryFields: (v) => (fields = v),
    removeTasks: () => sql.prepare("DELETE FROM collection_tasks WHERE id=?").run(ids.task),
    close: () => sql.close(),
  };
}
