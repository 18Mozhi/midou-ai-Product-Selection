import {
  competitorQueryFixture,
  competitorId,
  snapshotId,
  linkId,
  asin,
} from "./competitor-query-lineage-fixture.mjs";
import { ids, id } from "./evidence-lineage-query-fixture.mjs";
export function selectionHistoryFixture() {
  const f = competitorQueryFixture(),
    db = f.sql,
    op = id(500),
    relationQuery = id(501),
    event = id(502),
    main = "B012345678";
  const contains = (target, part) => {
    if (Array.isArray(target))
      return Array.isArray(part)
        ? part.every((p) => target.some((t) => contains(t, p)))
        : target.some((t) => contains(t, part));
    if (part && typeof part === "object")
      return (
        target &&
        typeof target === "object" &&
        Object.entries(part).every(([k, v]) => contains(target[k], v))
      );
    return target === part;
  };
  db.function("JSON_CONTAINS", (a, b) =>
    a == null || b == null ? null : Number(contains(JSON.parse(a), JSON.parse(b))),
  );
  db.function("JSON_CONTAINS_PATH", { varargs: true }, (json, mode, ...paths) => {
    const value = JSON.parse(json),
      found = paths.map(
        (p) =>
          p
            .slice(2)
            .split(".")
            .reduce((v, k) => v?.[k], value) !== undefined,
      );
    return Number(mode === "one" ? found.some(Boolean) : found.every(Boolean));
  });
  db.function("JSON_TYPE", (v) => {
    if (v == null) return null;
    try {
      const x = JSON.parse(v);
      return Array.isArray(x)
        ? "ARRAY"
        : typeof x === "object"
          ? "OBJECT"
          : typeof x === "string"
            ? "STRING"
            : "INTEGER";
    } catch {
      return "STRING";
    }
  });
  db.function("IF", (c, a, b) => (c ? a : b));
  db.function("CONCAT", { varargs: true }, (...v) =>
    v.some((x) => x == null) ? null : v.join(""),
  );
  db.exec(`ALTER TABLE account_ownership_cutover ADD COLUMN created_at TEXT;
  UPDATE account_ownership_cutover SET created_at='2026-01-01';
  CREATE TABLE opportunities(id TEXT PRIMARY KEY,primary_asin TEXT,created_at TEXT);
  CREATE TABLE opportunity_events(id TEXT PRIMARY KEY,resource_id TEXT,resource_type TEXT,event_type TEXT,payload_json TEXT,occurred_at TEXT);`);
  f.insert("opportunities", { id: op, primary_asin: main, created_at: "2026-11-30" });
  const owner = (table, key) =>
    f.insert("account_owned_records", {
      source_table: table,
      source_id: key,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
  const clone = (table, base, changes) =>
    f.insert(table, { ...db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(base), ...changes });
  const target = JSON.stringify({
    projection_type: "opportunity_competitors",
    opportunity_id: op,
    main_asin: main,
  });
  f.insert("collection_subqueries", {
    id: relationQuery,
    task_id: ids.task,
    provider_id: ids.provider,
    target_json: target,
    ordinal: 9,
  });
  owner("collection_subqueries", relationQuery);
  const candidates = [],
    classifications = [];
  for (let i = 0; i < 5; i++) {
    const c = i === 0 ? competitorId : id(600 + i),
      s = i === 0 ? snapshotId : id(610 + i),
      q = i === 0 ? ids.subquery : id(620 + i),
      l = i === 0 ? linkId : id(630 + i),
      n = i === 0 ? ids.normalized : id(640 + i);
    const external = i === 0 ? asin : "B00000000" + i,
      title = "owned candidate " + i;
    const detailTarget = JSON.stringify({
      projection_type: "competitor_snapshot",
      competitor_id: c,
      page_url: `https://www.amazon.com/dp/${external}`,
    });
    const payload = JSON.stringify({
      asin: external,
      title,
      canonical_url: `https://www.amazon.com/dp/${external}`,
    });
    if (i) {
      clone("normalized_records", ids.normalized, { id: n, payload_json: payload });
      owner("normalized_records", n);
      f.insert("collection_subqueries", {
        id: q,
        task_id: ids.task,
        provider_id: ids.provider,
        target_json: detailTarget,
        ordinal: i,
      });
      owner("collection_subqueries", q);
      clone("competitors", competitorId, { id: c, external_id: external, latest_snapshot_id: s });
      owner("competitors", c);
      clone("competitor_snapshots", snapshotId, {
        id: s,
        competitor_id: c,
        source_ref_id: `collection:${ids.task}:${n}`,
      });
      owner("competitor_snapshots", s);
      clone("collection_task_evidence_links", linkId, {
        id: l,
        collection_subquery_id: q,
        historical_collection_subquery_id: q,
        normalized_record_id: n,
        historical_subquery_target_json: detailTarget,
        historical_subquery_ordinal: i,
      });
      owner("collection_task_evidence_links", l);
    } else db.prepare("UPDATE normalized_records SET payload_json=? WHERE id=?").run(payload, n);
    db.prepare("UPDATE competitors SET opportunity_id=? WHERE id=?").run(op, c);
    // Separate discovery record and link: the detail and classification queries are not interchangeable.
    const rn = id(700 + i),
      rl = id(710 + i);
    clone("normalized_records", n, { id: rn });
    owner("normalized_records", rn);
    clone("collection_task_evidence_links", l, {
      id: rl,
      collection_subquery_id: relationQuery,
      historical_collection_subquery_id: relationQuery,
      normalized_record_id: rn,
      historical_subquery_target_json: target,
      historical_subquery_ordinal: 9,
    });
    owner("collection_task_evidence_links", rl);
    candidates.push({ source_ref: rn, asin: external, title });
    classifications.push({
      source_ref: rn,
      relation: "substitute",
      candidate_excerpt: title,
      primary_excerpt: "owned main product",
    });
  }
  const payload = {
    version: "competitor-title-v1",
    model_fingerprint: "a".repeat(64),
    input_fingerprint: "b".repeat(64),
    task_id: ids.task,
    subquery_id: relationQuery,
    scope: {
      accountId: ids.account,
      taskId: ids.task,
      subqueryId: relationQuery,
      opportunityId: op,
      mainAsin: main,
    },
    input: { primary: { asin: main, title: "owned main product" }, candidates },
    classifications,
  };
  f.insert("opportunity_events", {
    id: event,
    resource_id: op,
    resource_type: "opportunity",
    event_type: "opportunity.competitors_classified",
    payload_json: JSON.stringify(payload),
    occurred_at: "2026-11-30T12:00:00",
  });
  owner("opportunity_events", event);
  const original = f.db.query.bind(f.db);
  f.db.query = (sql, args) =>
    original(
      sql
        .replace(/ USING utf8mb4/g, " USING ascii")
        .replace(/COLLATE utf8mb4_general_ci/g, "COLLATE NOCASE"),
      args,
    );
  return { ...f, op, event, payload, relationQuery };
}
