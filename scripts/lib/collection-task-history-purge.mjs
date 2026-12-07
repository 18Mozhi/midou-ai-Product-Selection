import {
  buildTaskProvenancePlan,
  taskExecutionTables,
  retainedTaskLinks,
} from "./collection-task-provenance-plan.mjs";
import {
  assertAccountProductionTarget,
  assertAccountProductionFence,
} from "./account-production-fence.mjs";
import {
  captureTaskCleanupPreservation,
  withTaskCleanupPreservationTransaction,
} from "./task-cleanup-preservation.mjs";
import { sourcingContextColumns } from "./sourcing-task-context-plan.mjs";

// An internal post-compatibility component, not a CLI or a production release grant.
// The existing BaoTa coordinator must separately stop ALL writers, pin the source
// and plan, record the approved audit intent, and keep them stopped on any error.
const execution = new Set(taskExecutionTables);
const order = Object.freeze([
  "collection_dead_letters",
  "browser_collection_jobs",
  "crawler_scheduler_leases",
  "collection_task_operations",
  "collection_task_outbox",
  "collection_task_events",
  "collection_task_attempts",
  "collection_subqueries",
  "collection_tasks",
]);
const internalEdges = [
  [
    "browser_collection_jobs",
    "collection_subquery_id",
    "collection_subqueries",
    "fk_browser_collection_subquery",
    "CASCADE",
  ],
  [
    "browser_collection_jobs",
    "collection_task_id",
    "collection_tasks",
    "fk_browser_collection_task",
    "CASCADE",
  ],
  [
    "collection_dead_letters",
    "attempt_id",
    "collection_task_attempts",
    "fk_collection_dead_attempt",
    "RESTRICT",
  ],
  ["collection_dead_letters", "task_id", "collection_tasks", "fk_collection_dead_task", "CASCADE"],
  [
    "collection_subqueries",
    "task_id",
    "collection_tasks",
    "fk_collection_subquery_task",
    "CASCADE",
  ],
  [
    "collection_tasks",
    "replay_of_task_id",
    "collection_tasks",
    "fk_collection_task_replay",
    "RESTRICT",
  ],
  [
    "collection_task_attempts",
    "task_id",
    "collection_tasks",
    "fk_collection_attempt_task",
    "CASCADE",
  ],
  ["collection_task_events", "task_id", "collection_tasks", "fk_collection_event_task", "CASCADE"],
  [
    "collection_task_operations",
    "result_task_id",
    "collection_tasks",
    "fk_collection_operation_result",
    "CASCADE",
  ],
  [
    "collection_task_operations",
    "task_id",
    "collection_tasks",
    "fk_collection_operation_task",
    "CASCADE",
  ],
  ["collection_task_outbox", "task_id", "collection_tasks", "fk_collection_outbox_task", "CASCADE"],
  [
    "crawler_scheduler_leases",
    "task_id",
    "collection_tasks",
    "fk_crawler_scheduler_task",
    "CASCADE",
  ],
];
const key = (row) =>
  [
    row.table_name,
    row.column_name,
    row.parent_table,
    row.constraint_name,
    row.delete_rule,
    row.parent_column,
  ].join(":");
const sorted = (xs) => JSON.stringify(xs.sort());
const norm = (sql) => sql.trim().replace(/;$/, "").replace(/\s+/g, " ");
const count = (value, code) => {
  const n = Number(value);
  if (value == null || !Number.isSafeInteger(n) || n < 0) throw Error(code);
  return n;
};

export async function assertTaskHistoryWritersDrained(db) {
  const [cutover] = await db.query(
    "SELECT primary_account_id FROM account_ownership_cutover WHERE slot='current' AND contract_version=25",
  );
  if (
    cutover.length !== 1 ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(cutover[0]?.primary_account_id ?? "")
  )
    throw Error("task_purge_native_account_mode_required");
  const [[drain]] = await db.query(`SELECT
    (SELECT COUNT(*) FROM automatic_source_schedules WHERE is_enabled=1) schedules,
    (SELECT COUNT(*) FROM trend_monitoring_rules WHERE status='enabled') rules,
    (SELECT COUNT(*) FROM collection_tasks WHERE status IN ('queued','scheduled','leased','running','parsing','validating','persisted') OR (lease_token_hash IS NOT NULL AND lease_expires_at>UTC_TIMESTAMP(3))) active_tasks,
    (SELECT COUNT(*) FROM browser_collection_jobs WHERE status='leased' OR (lease_token_hash IS NOT NULL AND lease_expires_at>UTC_TIMESTAMP(3))) active_browser,
    (SELECT COUNT(*) FROM crawler_scheduler_leases WHERE expires_at>UTC_TIMESTAMP(3)) active_leases`);
  for (const field of ["schedules", "rules", "active_tasks", "active_browser", "active_leases"])
    if (count(drain?.[field], "task_purge_drain_state_invalid") !== 0)
      throw Error("task_purge_writers_or_work_not_drained");
}

export async function assertTaskHistoryCompatibilityInstalled(
  db,
  plan,
  pristine,
  phase = "before_purge",
) {
  if (!["before_purge", "after_purge"].includes(phase))
    throw Error("task_purge_invalid_verification_phase");
  await assertTaskHistoryWritersDrained(db);
  const [[settings]] = await db.query("SELECT @@session.foreign_key_checks fk_checks");
  if (Number(settings?.fk_checks) !== 1) throw Error("task_purge_foreign_key_checks_required");
  const [engines] = await db.query(
    "SELECT TABLE_NAME table_name,ENGINE engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" +
      taskExecutionTables.map(() => "?").join(",") +
      ")",
    taskExecutionTables,
  );
  if (
    sorted(engines.map((x) => x.table_name)) !== sorted([...taskExecutionTables]) ||
    engines.some((x) => x.engine !== "InnoDB")
  )
    throw Error("task_purge_transactional_tables_required");
  const [fks] =
    await db.query(`SELECT k.TABLE_NAME table_name,k.COLUMN_NAME column_name,k.CONSTRAINT_NAME constraint_name,
    k.REFERENCED_TABLE_NAME parent_table,k.REFERENCED_COLUMN_NAME parent_column,r.DELETE_RULE delete_rule
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
    ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`);
  const expected = [...internalEdges, ...retainedTaskLinks.map((x) => [...x, "SET NULL"])].map(
    ([table_name, column_name, parent_table, constraint_name, delete_rule]) =>
      key({
        table_name,
        column_name,
        parent_table,
        constraint_name,
        delete_rule,
        parent_column: "id",
      }),
  );
  if (sorted(fks.filter((x) => execution.has(x.parent_table)).map(key)) !== sorted(expected))
    throw Error("task_purge_fk_graph_drift");
  const [columns] = await db.query(
    "SELECT TABLE_NAME table_name,COLUMN_NAME column_name,COLUMN_TYPE column_type,IS_NULLABLE is_nullable,COLLATION_NAME collation_name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()",
  );
  const column = (table, name, type, collation) => {
    const found = columns.filter((x) => x.table_name === table && x.column_name === name);
    if (
      found.length !== 1 ||
      found[0].column_type !== type ||
      found[0].is_nullable !== "YES" ||
      (collation !== undefined && found[0].collation_name !== collation)
    )
      throw Error("task_purge_compatibility_column_drift");
  };
  for (const [table, field] of retainedTaskLinks) {
    const original = pristine.columns.find(
      (x) => x.table_name === table && x.column_name === field,
    );
    column(table, field, "char(36)", original.collation_name);
    column(table, "historical_" + field, "char(36)", original.collation_name);
  }
  column(
    "collection_tasks",
    "replay_of_task_id",
    "char(36)",
    pristine.columns.find(
      (x) => x.table_name === "collection_tasks" && x.column_name === "replay_of_task_id",
    )?.collation_name,
  );
  column("collection_task_evidence_links", "historical_subquery_target_json", "json", null);
  column(
    "collection_task_evidence_links",
    "historical_subquery_ordinal",
    "smallint(5) unsigned",
    null,
  );
  for (const [name, type] of Object.entries(sourcingContextColumns)) {
    const expected = type.startsWith("VARCHAR")
      ? "varchar(128)"
      : type.startsWith("CHAR")
        ? "char(36)"
        : type.startsWith("JSON")
          ? "json"
          : "smallint(5) unsigned";
    column("sourcing_searches", name, expected);
    const c = columns.find((x) => x.table_name === "sourcing_searches" && x.column_name === name);
    if (/^(?:VAR)?CHAR/.test(type) && !["ascii_general_ci", "ascii_bin"].includes(c.collation_name))
      throw Error("task_purge_compatibility_column_drift");
  }
  const [triggers] = await db.query(
    "SELECT TRIGGER_NAME name,EVENT_OBJECT_TABLE table_name,ACTION_TIMING timing,EVENT_MANIPULATION event,ACTION_STATEMENT body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()",
  );
  if (triggers.some((x) => execution.has(x.table_name)))
    throw Error("task_purge_execution_trigger_requires_review");
  const expectedTriggers = plan.forward_statements
    .filter((x) => x.startsWith("CREATE TRIGGER "))
    .map((sql) => {
      const match =
        /^CREATE TRIGGER `([^`]+)` BEFORE (INSERT|UPDATE) ON `([^`]+)` FOR EACH ROW ([\s\S]+)$/.exec(
          sql,
        );
      if (!match) throw Error("task_purge_trigger_plan_invalid");
      return {
        name: match[1],
        table_name: match[3],
        timing: "BEFORE",
        event: match[2],
        body: norm(match[4]),
      };
    });
  const observed = triggers
    .filter((x) => plan.retained_tables.includes(x.table_name))
    .map((x) => ({ ...x, body: norm(x.body) }));
  if (
    sorted(
      observed.map((x) => JSON.stringify([x.name, x.table_name, x.timing, x.event, x.body])),
    ) !==
    sorted(
      expectedTriggers.map((x) =>
        JSON.stringify([x.name, x.table_name, x.timing, x.event, x.body]),
      ),
    )
  )
    throw Error("task_purge_compatibility_trigger_drift");
  for (const index of plan.index_requirements) {
    const [rows] = await db.query(
      "SELECT COLUMN_NAME column_name,SEQ_IN_INDEX ordinal,NON_UNIQUE non_unique,SUB_PART sub_part,INDEX_TYPE index_type FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? ORDER BY SEQ_IN_INDEX",
      [index.table, index.name],
    );
    if (
      JSON.stringify(rows.map((x) => x.column_name)) !== JSON.stringify(index.columns) ||
      rows.some(
        (x, i) =>
          Number(x.ordinal) !== i + 1 ||
          Number(x.non_unique) !== 1 ||
          x.sub_part != null ||
          x.index_type !== "BTREE",
      )
    )
      throw Error("task_purge_compatibility_index_drift");
  }
  const assertions =
    phase === "after_purge"
      ? taskHistoryAfterPurgeAssertions(plan, pristine)
      : [...plan.backfill_assertions, ...plan.post_backfill_lineage_assertions];
  for (const sql of assertions) {
    const [[row]] = await db.query(sql);
    if (count(row?.mismatches, "task_purge_lineage_result_invalid") !== 0)
      throw Error("task_purge_lineage_mismatch");
  }
}

// Post-delete checks never require deleted parent rows. Full before/after row,
// historical ID, ownership and file hashes remain mandatory in the transaction.
export function taskHistoryAfterPurgeAssertions(plan, pristine) {
  return [
    ...taskExecutionTables.map((table) => "SELECT COUNT(*) mismatches FROM `" + table + "`"),
    ...retainedTaskLinks.map(([table, field]) => {
      const original = pristine.columns.find(
        (x) => x.table_name === table && x.column_name === field,
      );
      if (!original) throw Error("task_purge_original_column_required");
      return (
        "SELECT COUNT(*) mismatches FROM `" +
        table +
        "` WHERE `" +
        field +
        "` IS NOT NULL" +
        (original.is_nullable === "NO" ? " OR `historical_" + field + "` IS NULL" : "")
      );
    }),
    plan.browser_evidence_preservation.after_purge_assertion,
  ];
}

export async function runCollectionTaskHistoryPurge(
  db,
  {
    mode = "verify",
    pristineSchema,
    expectedSchemaSha256,
    evidenceRoot,
    assertWritersStopped,
  } = {},
) {
  if (
    !["verify", "verify_after_purge", "purge"].includes(mode) ||
    typeof assertWritersStopped !== "function"
  )
    throw Error("task_purge_coordinator_contract_required");
  const plan = buildTaskProvenancePlan(pristineSchema);
  if (
    !/^[a-f0-9]{64}$/.test(expectedSchemaSha256 ?? "") ||
    plan.schema_sha256 !== expectedSchemaSha256
  )
    throw Error("task_purge_plan_digest_mismatch");
  await assertAccountProductionTarget(db);
  const assertFence = async () => {
    await assertWritersStopped();
    await assertAccountProductionFence(db, "task_purge_requires_stopped_writers");
  };
  await assertFence();
  await assertTaskHistoryCompatibilityInstalled(
    db,
    plan,
    pristineSchema,
    mode === "verify_after_purge" ? "after_purge" : "before_purge",
  );
  await assertFence();
  const options = { evidenceRoot, assertFence };
  if (mode === "verify" || mode === "verify_after_purge") {
    const snapshot = await captureTaskCleanupPreservation(db, options);
    return { status: "verified_only", schema_sha256: plan.schema_sha256, snapshot };
  }
  return withTaskCleanupPreservationTransaction(db, options, async (before) => {
    // The RESTRICT self-reference is execution history too; detach it only in
    // this same rollbackable transaction, without ever disabling FK checks.
    await assertFence();
    await db.query(
      "UPDATE collection_tasks SET replay_of_task_id=NULL WHERE replay_of_task_id IS NOT NULL",
    );
    const deleted = {};
    for (const table of order) {
      await assertFence();
      const [result] = await db.query("DELETE FROM `" + table + "`");
      deleted[table] = count(result?.affectedRows, "task_purge_delete_result_invalid");
      if (deleted[table] !== before.execution_rows[table])
        throw Error("task_purge_delete_count_mismatch");
    }
    await assertTaskHistoryCompatibilityInstalled(db, plan, pristineSchema, "after_purge");
    return { deleted };
  });
}
