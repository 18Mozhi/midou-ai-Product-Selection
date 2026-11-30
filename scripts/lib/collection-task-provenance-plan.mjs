import { createHash } from "node:crypto";

// Confirmed production FK graph, not a pattern-based table deletion rule.
export const taskExecutionTables = Object.freeze([
  "collection_tasks",
  "collection_subqueries",
  "collection_task_attempts",
  "collection_dead_letters",
  "collection_task_events",
  "collection_task_outbox",
  "collection_task_operations",
  "crawler_scheduler_leases",
  "browser_collection_jobs",
]);
export const retainedTaskLinks = Object.freeze(
  [
    [
      "automatic_source_schedules",
      "last_task_id",
      "collection_tasks",
      "fk_automatic_source_schedule_task",
    ],
    [
      "browser_evidence_artifacts",
      "browser_job_id",
      "browser_collection_jobs",
      "fk_browser_evidence_job",
    ],
    [
      "browser_evidence_artifacts",
      "collection_subquery_id",
      "collection_subqueries",
      "fk_browser_evidence_subquery",
    ],
    [
      "browser_evidence_artifacts",
      "collection_task_id",
      "collection_tasks",
      "fk_browser_evidence_task",
    ],
    [
      "collection_task_evidence_links",
      "collection_subquery_id",
      "collection_subqueries",
      "fk_collection_task_evidence_subquery",
    ],
    [
      "collection_task_evidence_links",
      "collection_task_id",
      "collection_tasks",
      "fk_collection_task_evidence_task",
    ],
    [
      "core_collection_projection_runs",
      "collection_task_id",
      "collection_tasks",
      "fk_core_projection_task",
    ],
    ["erp_product_import_operations", "task_id", "collection_tasks", "fk_erp_product_import_task"],
    [
      "provider_parser_samples",
      "browser_job_id",
      "browser_collection_jobs",
      "fk_provider_parser_sample_job",
    ],
    ["provider_refresh_operations", "task_id", "collection_tasks", "fk_provider_refresh_task"],
    [
      "provider_source_replay_runs",
      "task_id",
      "collection_tasks",
      "fk_provider_source_replay_task",
    ],
    ["raw_evidence", "collection_subquery_id", "collection_subqueries", "fk_raw_evidence_subquery"],
    ["raw_evidence", "collection_task_id", "collection_tasks", "fk_raw_evidence_task"],
    ["selection_journeys", "task_id", "collection_tasks", "fk_selection_journey_task"],
    ["sourcing_searches", "collection_task_id", "collection_tasks", "fk_sourcing_search_task"],
    ["tasks", "collection_task_id", "collection_tasks", "fk_tasks_collection_task"],
    [
      "trend_monitoring_rules",
      "last_collection_task_id",
      "collection_tasks",
      "fk_trend_rule_last_collection_task",
    ],
  ].map((x) => Object.freeze(x)),
);
const quote = (s) => {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(s)) throw Error("task_lineage_identifier_invalid");
  return "`" + s + "`";
};
const history = (column) => "historical_" + column;
const reject = (condition, code) => {
  if (condition) throw Error(code);
};

/** Offline compiler only. No DB client, no execution or automatic migration registration. */
export function buildTaskProvenancePlan(schema) {
  reject(
    schema?.read_only !== true ||
      schema?.identity?.db !== "product_scout" ||
      !/^5\.7\./.test(schema?.identity?.version ?? ""),
    "task_lineage_schema_identity_invalid",
  );
  reject(
    !Array.isArray(schema.fks) ||
      !Array.isArray(schema.columns) ||
      !Array.isArray(schema.triggers) ||
      !Array.isArray(schema.column_effects) ||
      schema.trigger_metadata_visible !== true,
    "task_lineage_schema_metadata_incomplete",
  );
  const deleted = new Set(taskExecutionTables);
  const external = schema.fks.filter(
    (f) => deleted.has(f.parent_table) && !deleted.has(f.table_name),
  );
  const key = (f) => [f.table_name, f.column_name, f.parent_table, f.constraint_name].join(":");
  const expected = retainedTaskLinks.map((x) => x.join(":")).sort();
  reject(
    JSON.stringify(external.map(key).sort()) !== JSON.stringify(expected),
    "task_lineage_fk_graph_drift",
  );
  reject(
    schema.fks.some((f) => deleted.has(f.parent_table) && f.parent_column !== "id"),
    "task_lineage_parent_key_drift",
  );
  // New execution-to-execution edges also change purge ordering and must be reviewed.
  const internal = schema.fks.filter(
    (f) => deleted.has(f.parent_table) && deleted.has(f.table_name),
  );
  const internalKeys = [
    "browser_collection_jobs:collection_subquery_id:collection_subqueries",
    "browser_collection_jobs:collection_task_id:collection_tasks",
    "collection_dead_letters:attempt_id:collection_task_attempts",
    "collection_dead_letters:task_id:collection_tasks",
    "collection_subqueries:task_id:collection_tasks",
    "collection_tasks:replay_of_task_id:collection_tasks",
    "collection_task_attempts:task_id:collection_tasks",
    "collection_task_events:task_id:collection_tasks",
    "collection_task_operations:result_task_id:collection_tasks",
    "collection_task_operations:task_id:collection_tasks",
    "collection_task_outbox:task_id:collection_tasks",
    "crawler_scheduler_leases:task_id:collection_tasks",
  ].sort();
  reject(
    JSON.stringify(
      internal.map((f) => [f.table_name, f.column_name, f.parent_table].join(":")).sort(),
    ) !== JSON.stringify(internalKeys),
    "task_lineage_execution_graph_drift",
  );
  const tables = [...new Set(retainedTaskLinks.map(([table]) => table))];
  reject(
    schema.triggers.some((t) => tables.includes(t.table_name)),
    "task_lineage_existing_trigger_requires_review",
  );
  reject(
    schema.column_effects.some((c) => tables.includes(c.table_name)),
    "task_lineage_automatic_column_effect_requires_review",
  );
  const forward = [],
    reverse = [],
    assertions = [],
    links = [];
  for (const table of tables) {
    const fields = retainedTaskLinks.filter(([t]) => t === table);
    const columns = fields.map(([, column, parent, constraint]) => {
      const matches = schema.columns.filter(
        (c) => c.table_name === table && c.column_name === column,
      );
      const c = matches[0],
        fk = external.find((f) => f.constraint_name === constraint && f.table_name === table);
      reject(
        matches.length !== 1 ||
          c.column_type !== "char(36)" ||
          !["ascii_general_ci", "ascii_bin"].includes(c.collation_name) ||
          !["YES", "NO"].includes(c.is_nullable) ||
          !["CASCADE", "RESTRICT", "SET NULL", "NO ACTION"].includes(fk.delete_rule),
        "task_lineage_column_shape_drift",
      );
      reject(
        schema.columns.some((x) => x.table_name === table && x.column_name === history(column)),
        "task_lineage_already_prepared_or_partial",
      );
      const type = "CHAR(36) CHARACTER SET ascii COLLATE " + c.collation_name;
      links.push({
        table,
        column,
        historical_column: history(column),
        parent,
        constraint,
        original_nullable: c.is_nullable === "YES",
        original_delete_rule: fk.delete_rule,
      });
      return { column, parent, constraint, type, c, fk };
    });
    forward.push(
      `ALTER TABLE ${quote(table)} ${columns
        .map(({ column, type }) => `ADD COLUMN ${quote(history(column))} ${type} NULL`)
        .join(", ")};`,
    );
    // Stopped writers are still required by the release coordinator. Triggers keep
    // future existing INSERT/UPDATE producers compatible without new payload fields.
    forward.push(
      `UPDATE ${quote(table)} SET ${columns
        .map(({ column }) => `${quote(history(column))}=${quote(column)}`)
        .join(", ")};`,
    );
    for (const { column } of columns)
      assertions.push(
        `SELECT COUNT(*) mismatches FROM ${quote(table)} WHERE NOT (${quote(column)} <=> ${quote(history(column))});`,
      );
    forward.push(
      `ALTER TABLE ${quote(table)} ${columns
        .flatMap(({ column, parent, constraint, type }) => [
          `DROP FOREIGN KEY ${quote(constraint)}`,
          `MODIFY COLUMN ${quote(column)} ${type} NULL`,
          `ADD CONSTRAINT ${quote(constraint)} FOREIGN KEY (${quote(column)}) REFERENCES ${quote(parent)} (${quote("id")}) ON DELETE SET NULL`,
        ])
        .join(", ")};`,
    );
    for (const event of ["INSERT", "UPDATE"]) {
      const name = "so_task_lineage_" + (event === "INSERT" ? "bi_" : "bu_") + table;
      forward.push(
        `CREATE TRIGGER ${quote(name)} BEFORE ${event} ON ${quote(table)} FOR EACH ROW BEGIN ${columns
          .map(({ column }) =>
            event === "INSERT"
              ? `SET NEW.${quote(history(column))}=NEW.${quote(column)};`
              : `SET NEW.${quote(history(column))}=IF(NEW.${quote(column)} IS NULL,OLD.${quote(history(column))},NEW.${quote(column)});`,
          )
          .join(" ")} END;`,
      );
      reverse.push(`DROP TRIGGER ${quote(name)};`);
    }
    // A pre-purge inverse only; deleted execution rows are never manufactured.
    reverse.push(
      `ALTER TABLE ${quote(table)} ${columns
        .flatMap(({ column, parent, constraint, type, c, fk }) => [
          `DROP FOREIGN KEY ${quote(constraint)}`,
          `MODIFY COLUMN ${quote(column)} ${type} ${c.is_nullable === "YES" ? "NULL" : "NOT NULL"}`,
          `ADD CONSTRAINT ${quote(constraint)} FOREIGN KEY (${quote(column)}) REFERENCES ${quote(parent)} (${quote("id")}) ON DELETE ${fk.delete_rule}`,
          `DROP COLUMN ${quote(history(column))}`,
        ])
        .join(", ")};`,
    );
  }
  const rollbackGuards = links.map(
    ({ table, column, historical_column }) =>
      `SELECT COUNT(*) detached FROM ${quote(table)} WHERE ${quote(column)} IS NULL AND ${quote(historical_column)} IS NOT NULL;`,
  );
  return {
    kind: "scoutops_task_lineage_candidate_v1",
    production_executable: false,
    blocked_by: [
      "provenance-aware readers not yet installed and verified",
      "separate production migration/purge authorization and stopped-writer coordinator gate",
      "live schema/trigger/ownership recheck and complete preservation fingerprints",
    ],
    schema_sha256: createHash("sha256")
      .update(
        JSON.stringify({
          external,
          internal,
          columns: schema.columns,
          triggers: schema.triggers,
          column_effects: schema.column_effects,
        }),
      )
      .digest("hex"),
    retained_tables: tables,
    links,
    forward_statements: forward,
    backfill_assertions: assertions,
    post_backfill_lineage_assertions: [
      `SELECT COUNT(*) mismatches FROM raw_evidence e
       WHERE e.collection_task_id IS NULL OR e.collection_subquery_id IS NULL
         OR NOT (e.collection_task_id <=> e.historical_collection_task_id)
         OR NOT (e.collection_subquery_id <=> e.historical_collection_subquery_id)
         OR NOT EXISTS (
           SELECT 1 FROM collection_tasks et
           JOIN collection_subqueries eq ON eq.task_id=et.id
             AND eq.id=e.collection_subquery_id AND eq.provider_id=e.provider_id
           JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25
           ${[
             ["raw_evidence", "e.id", "eo"],
             ["collection_tasks", "et.id", "to_"],
             ["collection_subqueries", "eq.id", "qo"],
           ]
             .map(
               ([table, id, alias]) => `JOIN account_owned_records ${alias}
             ON ${alias}.source_table='${table}' AND ${alias}.source_id=${id}
             AND ${alias}.account_id=e.account_id
             AND (${alias}.reason='exclusive_owner' OR
               (${alias}.reason IN ('shared','unassigned') AND e.account_id=cut.primary_account_id))`,
             )
             .join("\n")}
           WHERE et.id=e.collection_task_id AND et.account_id=e.account_id);`,
    ],
    retained_ownership_indexes: ["raw_evidence", "collection_tasks", "collection_subqueries"],
    pre_purge_inverse: {
      requires_all_detached_counts_zero: rollbackGuards,
      statements: reverse,
      after_purge:
        "refuse: original execution rows were permanently deleted; no backup or fabricated rows",
    },
    deletion_statements: [],
    compatibility:
      "Historical fields capture the most recent non-null valid live link, survive SET NULL, and do not change account/history_chain/evidence/result/audit fields. Future pointer replacement follows the existing valid FK; prior business audits remain unchanged.",
  };
}
