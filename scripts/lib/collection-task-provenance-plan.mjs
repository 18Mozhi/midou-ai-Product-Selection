import { createHash } from "node:crypto";
import {
  browserEvidencePrePurgeAssertion,
  browserEvidenceRetainedAssertion,
  browserEvidenceFileSchemaPrecondition,
} from "./browser-evidence-preservation.mjs";
import {
  sourcingContextColumns,
  sourcingContextPlan,
  taskHistoryIndexes,
} from "./sourcing-task-context-plan.mjs";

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
  const sourcingContext = sourcingContextPlan(schema);
  for (const [name, type] of [
    ["target_json", "json"],
    ["ordinal", "smallint(5) unsigned"],
  ]) {
    const c = schema.columns.filter(
      (c) => c.table_name === "collection_subqueries" && c.column_name === name,
    );
    reject(
      c.length !== 1 || c[0].column_type !== type || c[0].is_nullable !== "NO",
      "task_lineage_query_source_shape_drift",
    );
  }
  reject(
    schema.columns.some(
      (c) =>
        c.table_name === "collection_task_evidence_links" &&
        ["historical_subquery_target_json", "historical_subquery_ordinal"].includes(c.column_name),
    ),
    "task_lineage_query_snapshot_already_prepared_or_partial",
  );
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
    const querySnapshot = table === "collection_task_evidence_links";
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
        .concat(
          querySnapshot
            ? [
                "ADD COLUMN historical_subquery_target_json JSON NULL",
                "ADD COLUMN historical_subquery_ordinal SMALLINT UNSIGNED NULL",
              ]
            : [],
        )
        .concat(table === "sourcing_searches" ? sourcingContext.add : [])
        .join(", ")};`,
    );
    // Stopped writers are still required by the release coordinator. Triggers keep
    // future existing INSERT/UPDATE producers compatible without new payload fields.
    forward.push(
      `UPDATE ${quote(table)} SET ${columns
        .map(({ column }) => `${quote(history(column))}=${quote(column)}`)
        .join(", ")};`,
    );
    if (querySnapshot)
      forward.push(`UPDATE collection_task_evidence_links e JOIN collection_subqueries q
      ON q.id=e.collection_subquery_id AND q.task_id=e.collection_task_id AND q.provider_id=e.provider_id
      SET e.historical_subquery_target_json=q.target_json,e.historical_subquery_ordinal=q.ordinal;`);
    if (table === "sourcing_searches") {
      forward.push(sourcingContext.backfill);
      assertions.push(sourcingContext.assertion);
    }
    for (const { column } of columns)
      assertions.push(
        `SELECT COUNT(*) mismatches FROM ${quote(table)} WHERE NOT (${quote(column)} <=> ${quote(history(column))});`,
      );
    // With FK checks enabled MySQL5.7 adds constraints using COPY, which
    // cannot combine DROP/ADD FOREIGN KEY in one ALTER. Keep each transition
    // separately journaled and fenced; never disable integrity checks.
    forward.push(
      `ALTER TABLE ${quote(table)} ${columns.map(({ constraint }) => `DROP FOREIGN KEY ${quote(constraint)}`).join(", ")};`,
      `ALTER TABLE ${quote(table)} ${columns.map(({ column, type }) => `MODIFY COLUMN ${quote(column)} ${type} NULL`).join(", ")};`,
      `ALTER TABLE ${quote(table)} ${columns.map(({ column, parent, constraint }) => `ADD CONSTRAINT ${quote(constraint)} FOREIGN KEY (${quote(column)}) REFERENCES ${quote(parent)} (${quote("id")}) ON DELETE SET NULL`).join(", ")};`,
    );
    for (const event of ["INSERT", "UPDATE"]) {
      const name = "so_task_lineage_" + (event === "INSERT" ? "bi_" : "bu_") + table;
      const lookup = `SET NEW.historical_subquery_target_json=(SELECT q.target_json FROM collection_subqueries q WHERE q.id=NEW.collection_subquery_id AND q.task_id=NEW.collection_task_id AND q.provider_id=NEW.provider_id);
        SET NEW.historical_subquery_ordinal=(SELECT q.ordinal FROM collection_subqueries q WHERE q.id=NEW.collection_subquery_id AND q.task_id=NEW.collection_task_id AND q.provider_id=NEW.provider_id);
        IF NEW.historical_subquery_target_json IS NULL OR NEW.historical_subquery_ordinal IS NULL THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='evidence_query_lineage_parent_invalid'; END IF;`;
      const snapshot = !querySnapshot
        ? ""
        : event === "INSERT"
          ? lookup
          : `IF NEW.collection_task_id IS NOT NULL AND NEW.collection_subquery_id IS NOT NULL THEN ${lookup}
         ELSE SET NEW.historical_subquery_target_json=OLD.historical_subquery_target_json;
         SET NEW.historical_subquery_ordinal=OLD.historical_subquery_ordinal; END IF;`;
      forward.push(
        `CREATE TRIGGER ${quote(name)} BEFORE ${event} ON ${quote(table)} FOR EACH ROW BEGIN ${columns
          .map(({ column }) =>
            event === "INSERT"
              ? `SET NEW.${quote(history(column))}=NEW.${quote(column)};`
              : `SET NEW.${quote(history(column))}=IF(NEW.${quote(column)} IS NULL,OLD.${quote(history(column))},NEW.${quote(column)});`,
          )
          .join(
            " ",
          )} ${snapshot} ${table === "sourcing_searches" ? sourcingContext.snapshot(event) : ""} END;`,
      );
      reverse.push(`DROP TRIGGER ${quote(name)};`);
    }
    // A pre-purge inverse only; deleted execution rows are never manufactured.
    reverse.push(
      `ALTER TABLE ${quote(table)} ${columns.map(({ constraint }) => `DROP FOREIGN KEY ${quote(constraint)}`).join(", ")};`,
      `ALTER TABLE ${quote(table)} ${columns.map(({ column, type, c }) => `MODIFY COLUMN ${quote(column)} ${type} ${c.is_nullable === "YES" ? "NULL" : "NOT NULL"}`).join(", ")};`,
      `ALTER TABLE ${quote(table)} ${columns.map(({ column, parent, constraint, fk }) => `ADD CONSTRAINT ${quote(constraint)} FOREIGN KEY (${quote(column)}) REFERENCES ${quote(parent)} (${quote("id")}) ON DELETE ${fk.delete_rule}`).join(", ")};`,
      `ALTER TABLE ${quote(table)} ${columns
        .map(({ column }) => `DROP COLUMN ${quote(history(column))}`)
        .concat(
          querySnapshot
            ? [
                "DROP COLUMN historical_subquery_target_json",
                "DROP COLUMN historical_subquery_ordinal",
              ]
            : [],
        )
        .concat(table === "sourcing_searches" ? sourcingContext.drop : [])
        .join(", ")};`,
    );
  }
  const rollbackGuards = links.map(
    ({ table, column, historical_column }) =>
      `SELECT COUNT(*) detached FROM ${quote(table)} WHERE ${quote(column)} IS NULL AND ${quote(historical_column)} IS NOT NULL;`,
  );
  const querySnapshotGuard = `SELECT COUNT(*) mismatches FROM collection_task_evidence_links e LEFT JOIN collection_subqueries q
    ON q.id=e.collection_subquery_id AND q.task_id=e.collection_task_id AND q.provider_id=e.provider_id
    WHERE q.id IS NULL OR NOT (CAST(e.historical_subquery_target_json AS BINARY) <=> CAST(q.target_json AS BINARY))
      OR NOT (e.historical_subquery_ordinal <=> q.ordinal);`;
  assertions.push(querySnapshotGuard);
  rollbackGuards.push(querySnapshotGuard.replace("COUNT(*) mismatches", "COUNT(*) detached"));
  rollbackGuards.push(
    sourcingContext.assertion.replace("COUNT(*) mismatches", "COUNT(*) detached"),
  );
  for (const index of taskHistoryIndexes) {
    forward.push(
      `ALTER TABLE ${quote(index.table)} ADD INDEX ${quote(index.name)} (${index.columns.map(quote).join(",")});`,
    );
    // Drop indexes before any inverse tries to remove their columns.
    reverse.unshift(`ALTER TABLE ${quote(index.table)} DROP INDEX ${quote(index.name)};`);
  }
  return {
    kind: "scoutops_task_lineage_candidate_v1",
    production_executable: false,
    blocked_by: [
      "provenance-aware readers not yet installed and verified",
      "remaining shared completion gates, evidence dedupe/persistence and projection producer-consumer paths not yet verified",
      "separate production migration/purge authorization and stopped-writer coordinator gate",
      "live schema/trigger/ownership recheck and complete preservation fingerprints",
      "sourcing producer ordering: original subquery ownership must exist before context capture; all producers and subsequent target changes not yet verified",
      "required index-name absence, exact installed index readback and MySQL5.7 EXPLAIN/capacity evidence not yet verified",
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
    index_requirements: taskHistoryIndexes,
    index_preconditions: taskHistoryIndexes.map((index) => ({
      expected_count: 0,
      query: `SELECT COUNT(*) collisions FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='${index.table}' AND INDEX_NAME='${index.name}';`,
      on_mismatch: "refuse before DDL; never drop or replace an existing index",
    })),
    sourcing_query_context: {
      table: "sourcing_searches",
      fields: Object.keys(sourcingContextColumns),
      source:
        "original task request_id/trace_id and first owned 1688 image subquery by original ordinal; no execution status/body/queue copies",
      producer_gate:
        "capture only after original subquery ownership; future ownership/target ordering must be verified before publication",
    },
    backfill_assertions: assertions,
    post_backfill_lineage_assertions: [
      `SELECT COUNT(*) mismatches FROM raw_evidence e
       WHERE e.collection_task_id IS NULL OR e.collection_subquery_id IS NULL
         OR NOT (e.collection_task_id <=> e.historical_collection_task_id)
         OR NOT (e.collection_subquery_id <=> e.historical_collection_subquery_id)
         OR NOT EXISTS (
           SELECT 1 FROM raw_evidence proof_e
           JOIN collection_tasks et ON et.id=proof_e.collection_task_id
           JOIN collection_subqueries eq ON eq.task_id=et.id
             AND eq.id=proof_e.collection_subquery_id AND eq.provider_id=proof_e.provider_id
           JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25
           ${[
             ["raw_evidence", "proof_e.id", "eo"],
             ["collection_tasks", "et.id", "to_"],
             ["collection_subqueries", "eq.id", "qo"],
           ]
             .map(
               ([table, id, alias]) => `JOIN account_owned_records ${alias}
             ON ${alias}.source_table='${table}' AND ${alias}.source_id=${id}
             AND ${alias}.account_id=proof_e.account_id
             AND (${alias}.reason='exclusive_owner' OR
               (${alias}.reason IN ('shared','unassigned') AND proof_e.account_id=cut.primary_account_id))`,
             )
             .join("\n")}
           WHERE proof_e.id=e.id AND et.id=proof_e.collection_task_id AND et.account_id=proof_e.account_id);`,
      `SELECT COUNT(*) mismatches FROM collection_task_evidence_links l
       WHERE NOT EXISTS (SELECT 1 FROM collection_task_evidence_links proof_l
           JOIN collection_tasks lt ON lt.id=proof_l.collection_task_id
         JOIN collection_subqueries lq ON lq.id=proof_l.collection_subquery_id AND lq.task_id=lt.id AND lq.provider_id=proof_l.provider_id
         JOIN normalized_records n ON n.id=proof_l.normalized_record_id AND n.raw_evidence_id=proof_l.raw_evidence_id AND n.provider_id=proof_l.provider_id
         JOIN raw_evidence e ON e.id=n.raw_evidence_id AND e.provider_id=n.provider_id AND e.account_id=n.account_id AND e.history_chain=n.history_chain
         JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25
         ${[
           ["collection_task_evidence_links", "proof_l.id", "lo"],
           ["normalized_records", "n.id", "no_"],
           ["raw_evidence", "e.id", "eo"],
           ["collection_tasks", "lt.id", "to_"],
           ["collection_subqueries", "lq.id", "qo"],
         ]
           .map(
             ([
               table,
               id,
               alias,
             ]) => `JOIN account_owned_records ${alias} ON ${alias}.source_table='${table}' AND ${alias}.source_id=${id} AND ${alias}.account_id=e.account_id
             AND (${alias}.reason='exclusive_owner' OR (${alias}.reason IN ('shared','unassigned') AND e.account_id=cut.primary_account_id))`,
           )
           .join("\n")}
         WHERE proof_l.id=l.id AND lt.id=proof_l.collection_task_id AND lt.account_id=e.account_id);`,
      sourcingContext.ownershipAssertion,
      browserEvidencePrePurgeAssertion,
    ],
    browser_evidence_preservation: {
      required_readonly_preconditions: [browserEvidenceFileSchemaPrecondition],
      after_purge_assertion: browserEvidenceRetainedAssertion,
      expected_mismatches: 0,
      retained_owner_tables: [
        "browser_evidence_artifacts",
        "file_assets",
        "collection_tasks",
        "collection_subqueries",
      ],
      file_bytes_gate:
        "independently derive expected account from retained ledger; verify exact asset path, size and SHA with checkNativeAccountEvidenceFile; no metadata-only acceptance",
    },
    retained_ownership_indexes: ["raw_evidence", "collection_tasks", "collection_subqueries"],
    query_provenance_snapshot: {
      table: "collection_task_evidence_links",
      target_field: "historical_subquery_target_json",
      ordinal_field: "historical_subquery_ordinal",
      source:
        "exact original collection_subqueries.target_json and ordinal; no lease/status/attempt/queue/body duplication; internal provenance only",
    },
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
