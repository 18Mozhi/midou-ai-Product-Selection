import type { Pool, RowDataPacket } from "mysql2/promise";
import { competitorQueryHistoryReady } from "./competitor-task-lineage.js";
import { historicalEvidenceTaskJoins } from "./evidence-task-lineage.js";

/** Startup schema capability, not an environment/request switch. Restart follows the stopped-writer migration. */
export async function readInstalledQueryHistory(db: Pick<Pool, "query">) {
  const [rows] = await db.query<
    RowDataPacket[]
  >(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME IN ('raw_evidence','normalized_records','collection_tasks','collection_task_evidence_links')
      AND COLUMN_NAME IN ('account_id','historical_collection_task_id','historical_collection_subquery_id','historical_subquery_target_json','historical_subquery_ordinal')`);
  const ready = competitorQueryHistoryReady(
    rows as Array<{
      TABLE_NAME: string;
      COLUMN_NAME: string;
      COLUMN_TYPE?: string;
      IS_NULLABLE?: string;
    }>,
  );
  if (
    ready &&
    ["raw_evidence", "normalized_records", "collection_tasks"].some(
      (table) =>
        rows.filter((r) => r.TABLE_NAME === table && r.COLUMN_NAME === "account_id").length !== 1,
    )
  )
    throw Error("historical_business_reads_require_native_scope");
  return ready;
}
const taskAliases = new Set([
  "t_detail",
  "t_relation",
  "proof_t",
  "decision_origin",
  "seed_t",
  "active_t",
]);
const queryAliases = new Set(["q_detail", "q_relation"]);
const literal = /('(?:''|\\.|[^'])*'|"(?:""|\\.|[^"])*"|`[^`]*`)/g;
const codeOnly = (sql: string, change: (code: string) => string) =>
  sql
    .split(literal)
    .map((s, i) => (i % 2 ? s : change(s)))
    .join("");
const ownerValid = (alias: string) => `EXISTS (SELECT 1 FROM account_ownership_cutover retained_cut
  WHERE retained_cut.slot='current' AND retained_cut.contract_version=25
  AND (${alias}.reason='exclusive_owner' OR (${alias}.reason IN ('shared','unassigned') AND ${alias}.account_id=retained_cut.primary_account_id)))`;
export const historicalRawReadProof = (alias: string) => {
  if (
    !/^[a-z][a-z0-9_]*$/.test(alias) ||
    [
      "lineage_raw",
      "et",
      "eq",
      "cut",
      "evidence_owner",
      "task_owner",
      "subquery_owner",
      "sealed_task",
    ].includes(alias)
  )
    throw Error("historical_raw_alias_invalid");
  // The caller may itself use `e`; never shadow the correlated evidence alias.
  return `EXISTS (SELECT 1 FROM raw_evidence lineage_raw ${historicalEvidenceTaskJoins.replace(/\be\./g, "lineage_raw.")} WHERE lineage_raw.id=${alias}.id AND lineage_raw.account_id=${alias}.account_id)`;
};
const queryContext = (alias: string) => `${alias}.historical_collection_task_id IS NOT NULL
  AND ${alias}.historical_collection_subquery_id IS NOT NULL AND ${alias}.historical_subquery_target_json IS NOT NULL
  AND ${alias}.historical_subquery_ordinal IS NOT NULL
  AND (${alias}.collection_task_id IS NULL OR ${alias}.collection_task_id=${alias}.historical_collection_task_id)
  AND (${alias}.collection_subquery_id IS NULL OR ${alias}.collection_subquery_id=${alias}.historical_collection_subquery_id)
  AND EXISTS (SELECT 1 FROM account_owned_records retained_link
    JOIN account_owned_records retained_task ON retained_task.source_table='collection_tasks'
      AND retained_task.source_id=${alias}.historical_collection_task_id AND retained_task.account_id=retained_link.account_id
    JOIN account_owned_records retained_query ON retained_query.source_table='collection_subqueries'
      AND retained_query.source_id=${alias}.historical_collection_subquery_id AND retained_query.account_id=retained_link.account_id
    LEFT JOIN collection_tasks retained_live_task ON retained_live_task.id=${alias}.historical_collection_task_id
    LEFT JOIN collection_subqueries retained_live_query ON retained_live_query.id=${alias}.historical_collection_subquery_id
    WHERE retained_link.source_table='collection_task_evidence_links' AND retained_link.source_id=${alias}.id
      AND ${ownerValid("retained_link")} AND ${ownerValid("retained_task")} AND ${ownerValid("retained_query")}
      AND ((retained_live_task.id IS NOT NULL AND retained_live_task.account_id=retained_link.account_id)
        OR (retained_live_task.id IS NULL AND ${alias}.collection_task_id IS NULL))
      AND ((retained_live_query.id IS NOT NULL AND retained_live_query.task_id=${alias}.historical_collection_task_id
        AND retained_live_query.provider_id=${alias}.provider_id AND retained_live_query.ordinal=${alias}.historical_subquery_ordinal
        AND CAST(retained_live_query.target_json AS BINARY)=CAST(${alias}.historical_subquery_target_json AS BINARY))
        OR (retained_live_query.id IS NULL AND ${alias}.collection_subquery_id IS NULL)))`;

/** Lower only fixed business-proof aliases. Keep every original classification/quality predicate. */
export function lowerHistoricalBusinessRead(sql: string) {
  if (!/^\s*SELECT\b/i.test(sql)) return sql;
  const tasks = new Set<string>(),
    queries = new Set<string>(),
    raw = new Set<string>();
  codeOnly(sql, (code) => {
    for (const m of code.matchAll(/\b(?:FROM|JOIN|STRAIGHT_JOIN) collection_tasks ([a-z_]+)/g))
      if (taskAliases.has(m[1]!)) tasks.add(m[1]!);
    for (const m of code.matchAll(
      /\b(?:FROM|JOIN|STRAIGHT_JOIN) collection_subqueries (q_detail|q_relation)\b/g,
    ))
      queries.add(m[1]!);
    for (const m of code.matchAll(
      /\b(?:JOIN|STRAIGHT_JOIN) collection_tasks ([a-z_]+) ON \1\.id=([a-z_]+)\.collection_task_id/g,
    ))
      if (taskAliases.has(m[1]!)) raw.add(m[2]!);
    return code;
  });
  if (!tasks.size && !queries.size) return sql;
  // This adapter must not silently reinterpret an execution-state query as an audit read.
  codeOnly(sql, (code) => {
    for (const alias of tasks)
      for (const m of code.matchAll(new RegExp("\\b" + alias + "\\.([a-z_]+)", "g")))
        if (!["id", "account_id"].includes(m[1]!))
          throw Error(
            "historical_business_task_field_requires_explicit_mapping:" + alias + "." + m[1],
          );
    return code;
  });
  let result = codeOnly(sql, (code) => {
    // Native business proofs must retain the normalized version's independent chain.
    code = code.replace(
      /\b(decision_raw|proof_e)\.id=l_(detail|relation)\.raw_evidence_id/g,
      "$& AND $1.history_chain=n_$2.history_chain AND l_$2.provider_id=n_$2.provider_id",
    );
    code = code.replace(
      /\b(seed_e|active_e)\.id=(n_primary|n_primary_current|n_seed|n)\.raw_evidence_id/g,
      "$& AND $1.history_chain=$2.history_chain",
    );
    for (const alias of tasks)
      code = code.replace(new RegExp("\\b" + alias + "\\.id\\b", "g"), alias + ".source_id");
    for (const alias of queries) {
      for (const [field, snapshot] of [
        ["id", "historical_collection_subquery_id"],
        ["task_id", "historical_collection_task_id"],
        ["target_json", "historical_subquery_target_json"],
        ["ordinal", "historical_subquery_ordinal"],
      ])
        code = code.replace(
          new RegExp("\\b" + alias + "\\." + field + "\\b", "g"),
          alias + "." + snapshot,
        );
      const link = alias.replace(/^q_/, "l_");
      code = code
        .replace(
          new RegExp("\\b" + link + "\\.collection_task_id\\b", "g"),
          link + ".historical_collection_task_id",
        )
        .replace(
          new RegExp("\\b" + link + "\\.collection_subquery_id\\b", "g"),
          link + ".historical_collection_subquery_id",
        );
    }
    for (const alias of raw)
      code = code.replace(
        new RegExp("\\b" + alias + "\\.collection_task_id\\b", "g"),
        alias + ".historical_collection_task_id",
      );
    // Retained business searches keep their immutable task identifier; these are not task endpoints.
    for (const alias of ["ss", "ss0"])
      code = code.replace(
        new RegExp("\\b" + alias + "\\.collection_task_id\\b", "g"),
        alias + ".historical_collection_task_id",
      );
    return code;
  });
  // Insert guards after field lowering, so their *live* FK fields cannot be rewritten.
  result = codeOnly(result, (code) =>
    code.replace(
      /\b(JOIN|STRAIGHT_JOIN) collection_tasks ([a-z_]+) ON \2\.source_id=([a-z_]+)\.([a-z_]+)/g,
      (match, join: string, alias: string, parent: string, column: string) =>
        !tasks.has(alias)
          ? match
          : `${join} account_owned_records ${alias} ON ${alias}.source_table='collection_tasks' AND ${ownerValid(alias)}
       AND NOT EXISTS (SELECT 1 FROM collection_tasks retained_current_task WHERE retained_current_task.id=${alias}.source_id
         AND retained_current_task.account_id<>${alias}.account_id)
       AND ${alias}.source_id=${parent}.${column}${raw.has(parent) ? " AND " + historicalRawReadProof(parent) : ""}`,
    ),
  );
  for (const alias of queries) {
    const link = alias.replace(/^q_/, "l_");
    let paired = 0;
    result = codeOnly(result, (code) =>
      code
        .replace(
          new RegExp("\\b(FROM|JOIN|STRAIGHT_JOIN) collection_subqueries " + alias + "\\b", "g"),
          "$1 collection_task_evidence_links " + alias,
        )
        .replace(
          new RegExp(
            "\\b(JOIN|STRAIGHT_JOIN) collection_task_evidence_links " + link + " ON ",
            "g",
          ),
          (_match, join: string) => {
            paired++;
            return `${join} collection_task_evidence_links ${link} ON ${link}.id=${alias}.id AND ${queryContext(alias)} AND `;
          },
        ),
    );
    if (!paired) throw Error("historical_business_query_missing_evidence_link:" + alias);
  }
  codeOnly(result, (code) => {
    for (const alias of tasks)
      if (new RegExp("\\bcollection_tasks " + alias + "\\b").test(code))
        throw Error("historical_business_task_join_not_lowered:" + alias);
    return code;
  });
  return result;
}

/** A repository-local adapter; never replace the shared pool or rewrite producers/task APIs. */
export function historicalBusinessReadDb<T extends object>(db: T, enabled: boolean): T {
  if (!enabled) return db;
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "query" || key === "execute")
        return (...args: unknown[]) => {
          const first = args[0];
          if (typeof first === "string") args[0] = lowerHistoricalBusinessRead(first);
          else if (
            first &&
            typeof first === "object" &&
            "sql" in first &&
            typeof first.sql === "string"
          )
            args[0] = { ...first, sql: lowerHistoricalBusinessRead(first.sql) };
          return value.apply(target, args);
        };
      if (key === "getConnection")
        return async (...args: unknown[]) =>
          historicalBusinessReadDb(await value.apply(target, args), true);
      return value.bind(target);
    },
  });
}
