import { evidenceQueryFixture, ids, id } from "./evidence-lineage-query-fixture.mjs";
export const competitorId = id(20),
  snapshotId = id(21),
  linkId = id(22),
  asin = "B0FR7TKH1X";
const unconvert = (sql) => {
  for (let start; (start = sql.search(/\bCONVERT\(/i)) >= 0;) {
    const begin = sql.indexOf("(", start) + 1;
    let depth = 1,
      end = begin;
    for (; end < sql.length && depth; end++) {
      if (sql[end] === "(") depth++;
      else if (sql[end] === ")") depth--;
    }
    if (depth) throw Error("fixture_unbalanced_convert");
    const body = sql.slice(begin, end - 1).replace(/\s+USING\s+ascii$/i, "");
    sql = sql.slice(0, start) + body + sql.slice(end);
  }
  return sql;
};
export function competitorQueryFixture({ deduplicated = false, history = true } = {}) {
  const f = evidenceQueryFixture(),
    db = f.sql;
  db.function("JSON_UNQUOTE", (v) => v);
  db.function("mysql_left", (v, n) => (v == null ? null : String(v).slice(0, Number(n))));
  db.function("mysql_right", (v, n) => (v == null ? null : String(v).slice(-Number(n))));
  db.function("regexp", (pattern, value) =>
    value == null ? 0 : Number(new RegExp(pattern).test(String(value))),
  );
  db.exec(`ALTER TABLE providers ADD COLUMN code TEXT;ALTER TABLE providers ADD COLUMN status TEXT;
    ALTER TABLE normalized_records ADD COLUMN payload_json TEXT;
    ALTER TABLE collection_subqueries ADD COLUMN target_json TEXT;ALTER TABLE collection_subqueries ADD COLUMN ordinal INTEGER;
    CREATE TABLE competitors(id TEXT PRIMARY KEY,account_id TEXT,opportunity_id TEXT,provider_id TEXT,market TEXT,source_site TEXT,external_id TEXT,
      product_url TEXT,title TEXT,status TEXT,revision INTEGER,latest_snapshot_id TEXT,updated_at TEXT,deleted_at TEXT);
    CREATE TABLE competitor_snapshots(id TEXT PRIMARY KEY,competitor_id TEXT,current_price REAL,currency TEXT,rank_value INTEGER,
      review_count INTEGER,rating_value REAL,availability TEXT,captured_at TEXT,freshness TEXT,source_status TEXT,source_ref_id TEXT,evidence_id TEXT);
    CREATE TABLE collection_task_evidence_links(id TEXT PRIMARY KEY,collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,
      collection_subquery_id TEXT REFERENCES collection_subqueries(id) ON DELETE SET NULL,historical_collection_task_id TEXT,historical_collection_subquery_id TEXT,
      provider_id TEXT,raw_evidence_id TEXT,normalized_record_id TEXT,historical_subquery_target_json TEXT,historical_subquery_ordinal INTEGER);`);
  const task = deduplicated ? id(104) : ids.task,
    query = deduplicated ? id(105) : ids.subquery;
  const target = JSON.stringify({
    projection_type: "competitor_snapshot",
    competitor_id: competitorId,
    page_url: `https://www.amazon.com/dp/${asin}`,
  });
  if (deduplicated) {
    f.insert("collection_tasks", { id: task, account_id: ids.account });
    f.insert("collection_subqueries", { id: query, task_id: task, provider_id: ids.provider });
  }
  db.prepare("UPDATE collection_subqueries SET target_json=?,ordinal=0 WHERE id=?").run(
    target,
    query,
  );
  if (deduplicated)
    db.prepare("UPDATE collection_subqueries SET target_json=?,ordinal=9 WHERE id=?").run(
      JSON.stringify({ projection_type: "other-original-business-query" }),
      ids.subquery,
    );
  db.prepare("UPDATE providers SET code='amazon_product',status='enabled'").run();
  db.prepare("UPDATE normalized_records SET payload_json=?").run(
    JSON.stringify({
      asin,
      sales_badge_text: "100+ bought",
      sales_badge_quantity_lower_bound: 100,
      sales_badge_period: "past_month",
    }),
  );
  f.insert("competitors", {
    id: competitorId,
    account_id: ids.account,
    opportunity_id: null,
    provider_id: ids.provider,
    market: "US",
    source_site: "Amazon",
    external_id: asin,
    product_url: `https://www.amazon.com/dp/${asin}`,
    title: "owned product",
    status: "active",
    revision: 1,
    latest_snapshot_id: snapshotId,
    updated_at: "2026-11-30T12:00:00.000Z",
    deleted_at: null,
  });
  f.insert("competitor_snapshots", {
    id: snapshotId,
    competitor_id: competitorId,
    current_price: 12,
    currency: "USD",
    rank_value: 1,
    review_count: 2,
    rating_value: 4.5,
    availability: "in_stock",
    captured_at: "2026-11-30T12:00:00.000Z",
    freshness: "fresh",
    source_status: "healthy",
    source_ref_id: `collection:${task}:${ids.normalized}`,
    evidence_id: ids.evidence,
  });
  f.insert("collection_task_evidence_links", {
    id: linkId,
    collection_task_id: task,
    collection_subquery_id: query,
    historical_collection_task_id: task,
    historical_collection_subquery_id: query,
    provider_id: ids.provider,
    raw_evidence_id: ids.evidence,
    normalized_record_id: ids.normalized,
    historical_subquery_target_json: target,
    historical_subquery_ordinal: 0,
  });
  for (const [table, key] of [
    ["competitors", competitorId],
    ["competitor_snapshots", snapshotId],
    ["collection_task_evidence_links", linkId],
    ...(deduplicated
      ? [
          ["collection_tasks", task],
          ["collection_subqueries", query],
        ]
      : []),
  ])
    f.insert("account_owned_records", {
      source_table: table,
      source_id: key,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
  let metadata = [
    ...["raw_evidence", "normalized_records", "competitors", "collection_tasks"].map((table) => ({
      TABLE_NAME: table,
      COLUMN_NAME: "account_id",
      COLUMN_TYPE: "char(36)",
      IS_NULLABLE: "NO",
    })),
    ...["raw_evidence", "collection_task_evidence_links"].flatMap((table) =>
      ["historical_collection_task_id", "historical_collection_subquery_id"].map((column) => ({
        TABLE_NAME: table,
        COLUMN_NAME: column,
        COLUMN_TYPE: "char(36)",
        IS_NULLABLE: "YES",
      })),
    ),
    {
      TABLE_NAME: "collection_task_evidence_links",
      COLUMN_NAME: "historical_subquery_target_json",
      COLUMN_TYPE: "json",
      IS_NULLABLE: "YES",
    },
    {
      TABLE_NAME: "collection_task_evidence_links",
      COLUMN_NAME: "historical_subquery_ordinal",
      COLUMN_TYPE: "smallint(5) unsigned",
      IS_NULLABLE: "YES",
    },
  ];
  if (!history) metadata = metadata.filter((r) => !r.COLUMN_NAME.startsWith("historical_"));
  const originalQuery = f.db.query.bind(f.db),
    calls = [];
  f.db.query = async (statement, args = []) => {
    calls.push({ sql: statement, args });
    if (statement.includes("FROM information_schema.COLUMNS"))
      return [metadata.filter((r) => statement.includes("'" + r.COLUMN_NAME + "'"))];
    // Preserve every predicate. Only emulate MySQL's syntax/functions for this ASCII/JSON fixture.
    const translated = unconvert(statement)
      .replace(/\bSTRAIGHT_JOIN\b/g, "JOIN")
      .replace(/\bLEFT\(/g, "mysql_left(")
      .replace(/\bRIGHT\(/g, "mysql_right(")
      .replace(/CAST\(([^()]*) AS BINARY\)/g, "CAST($1 AS BLOB)")
      .replace(/\bBINARY\s+/g, "");
    return originalQuery(translated, args);
  };
  return {
    ...f,
    calls,
    task,
    query,
    setMetadata: (v) => (metadata = v),
    metadata,
    removeAllTasks: () => {
      f.removeTasks();
      if (deduplicated) db.prepare("DELETE FROM collection_tasks WHERE id=?").run(task);
    },
  };
}
