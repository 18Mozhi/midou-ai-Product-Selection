import {
  accountScopeSources,
  accountScopeSourceNames,
  accountScopeInheritedSources,
  accountScopeOptionalInheritedSources,
  accountScopeDerivedCollectionEvidenceSources,
} from "../stage-account-scope-retirement.mjs";
import { verifyAccountProductionOwnership } from "../verify-account-retirement-ownership.mjs";
import {
  assertAccountProductionFence,
  assertAccountProductionTarget,
} from "./account-production-fence.mjs";

const count = (v) => {
  if ((typeof v === "number" && !Number.isSafeInteger(v)) || !/^\d+$/.test(String(v)))
    throw Error("runtime_ownership_invalid_count");
  return BigInt(v);
};
const ident = (v) => {
  if (!/^[a-z][a-z0-9_]*$/.test(v)) throw Error("runtime_ownership_invalid_identifier");
  return "`" + v + "`";
};
const zero = (v) => count(v) === 0n;

/** Interpret the ORIGINAL cutover audit, never suppress unexplained historical errors.
 * Every post-cutover row fails its old mandatory staging join. Hence invalid ==
 * source-minus-staged proves zero historical failures, NOT that new rows are valid.
 * New rows require the independent SQL/ledger/parent checks below.
 */
export function interpretRuntimeOwnershipHistory(old, groups) {
  const failures = [];
  const tables = {};
  for (const domain of Object.values(old.domains ?? {})) Object.assign(tables, domain);
  Object.assign(tables, old.supplemental_tables ?? {});
  tables.outbox_events = {
    staged_rows: old.selective_outbox?.staged_rows,
    missing_original: old.selective_outbox?.missing_original,
  };
  const allowed = new Set(accountScopeSourceNames);
  const ledger = new Map();
  for (const row of groups) {
    if (!allowed.has(row.source_table) || ledger.has(row.source_table))
      failures.push("unknown_or_duplicate_ledger_table");
    ledger.set(row.source_table, count(row.rows));
  }
  if (
    old.tenancy_schema?.status !== "retired" ||
    !zero(old.invalid_ledger_rows) ||
    !zero(old.wrong_primary_rows) ||
    count(old.sealed_count) !== count(old.receipt_count)
  )
    failures.push("historical_seal_or_owner_changed");
  if (!zero(old.selective_outbox?.missing_original)) failures.push("historical_outbox_missing");
  const additions = {};
  let staged = 0n,
    total = 0n;
  for (const table of accountScopeSourceNames) {
    const row = tables[table];
    if (!row) {
      failures.push("historical_manifest_incomplete");
      continue;
    }
    const sealed = count(row.staged_rows),
      owned = ledger.get(table) ?? 0n;
    staged += sealed;
    total += owned;
    if (!zero(row.missing_original) || owned < sealed)
      failures.push("historical_row_or_ledger_missing:" + table);
    const added = owned - sealed;
    if (table !== "outbox_events" && count(row.source_rows) !== owned)
      failures.push("unowned_or_stray_row:" + table);
    additions[table] = added.toString();
  }
  if (
    staged !== count(old.sealed_count) ||
    total !== count(old.ledger_count) ||
    total - staged !== count(old.unmatched_ledger_rows)
  )
    failures.push("ledger_accounting_mismatch");
  for (const [result, table] of [
    [old.evidence_ownership?.raw_evidence, "raw_evidence"],
    [old.evidence_ownership?.normalized_records, "normalized_records"],
    [old.collection_task_ownership, "collection_tasks"],
    [old.business_task_ownership, "tasks"],
    [old.competitor_ownership, "competitors"],
    [old.opportunity_ownership, "opportunities"],
    [old.trend_topic_ownership, "trend_topics"],
  ]) {
    if (
      !result ||
      count(result.checked) !== count(tables[table]?.source_rows) ||
      count(result.invalid) !== count(additions[table])
    )
      failures.push("unexplained_historical_failure:" + table);
  }
  const mustBeZero = (value, label) => {
    if (!zero(value)) failures.push(label);
  };
  mustBeZero(old.competitor_ownership?.invalid_references, "competitor_reference_changed");
  mustBeZero(old.opportunity_ownership?.invalid_references, "opportunity_reference_changed");
  for (const table of [
    "score_rules",
    "cost_rules",
    "trend_monitoring_rules",
    "competitor_monitor_rules",
    "automation_rules",
  ]) {
    const row = old.rule_ownership?.[table];
    if (
      !row ||
      row.layout === "legacy" ||
      count(row.checked) !== count(tables[table]?.source_rows) ||
      count(row.invalid) !== count(additions[table])
    )
      failures.push("unexplained_historical_rule_failure:" + table);
  }
  mustBeZero(old.cost_approval_ownership?.invalid, "approval_owner_changed");
  if (
    count(old.cost_approval_ownership?.checked) !== count(tables.cost_rule_approvals?.source_rows)
  )
    failures.push("approval_coverage_changed");
  for (const table of ["supplier_quotes", "sourcing_comparisons"]) {
    const row = old.quote_references?.[table];
    if (!row || count(row.checked) !== count(tables[table]?.staged_rows) || !zero(row.invalid))
      failures.push("quote_reference_changed");
  }
  if (count(old.fx_evidence?.checked) !== count(tables.exchange_rate_quotes?.staged_rows))
    failures.push("fx_coverage_changed");
  for (const key of ["missing_evidence", "provider_mismatch", "inaccessible_evidence"])
    mustBeZero(old.fx_evidence?.[key], "fx_evidence_changed");
  return {
    status: failures.length ? "blocked" : "historical_subset_verified",
    failures,
    additions,
    sealed_rows: staged.toString(),
    owned_rows: total.toString(),
  };
}

/** Frozen source manifest supplies references; actor/creator columns never choose owners. */
export function runtimeNativeOwnershipSql(table, columns) {
  if (!accountScopeSourceNames.includes(table)) throw Error("runtime_ownership_unknown_table");
  const fields = new Set(columns);
  if (!fields.has("id")) throw Error("runtime_ownership_missing_id");
  const refs = [...(accountScopeSources[table] ?? [])];
  // Literal parent dispatch from opportunity-event-scope.mjs and the existing
  // appendCompetitorOutbox producers; an actor or payload never supplies owner.
  if (table === "opportunity_events")
    refs.push(
      ["resource_id", "opportunities", "resource_type", "opportunity"],
      ["resource_id", "opportunities", "resource_type", "selection_pipeline"],
      ["resource_id", "cost_rules", "resource_type", "cost_rule"],
      ["resource_id", "score_rules", "resource_type", "score_rule"],
      ["resource_id", "exchange_rate_quotes", "resource_type", "exchange_rate"],
    );
  if (table === "competitor_outbox")
    refs.push(
      ["aggregate_id", "competitor_monitor_rules", "event_type", "competitor.rule.created"],
      ["aggregate_id", "competitors", "event_type", "competitor.rule.created", "not"],
    );
  if (table === "trend_outbox" || table === "opportunity_outbox") {
    // Native producers inherit from their exact event, not actor or payload.
    // The frozen staging manifest handles this relation separately as well.
    const parent = table === "trend_outbox" ? "trend_events" : "opportunity_events";
    const key = table === "trend_outbox" ? "id" : "event_id";
    const metadata = ["event_type", "resource_type", "resource_id", "request_id", "trace_id"];
    if (![key, ...metadata].every((field) => fields.has(field)))
      throw Error("runtime_ownership_missing_outbox_event_column");
    refs.push([key, parent]);
  }
  for (const mapping of [
    accountScopeInheritedSources,
    accountScopeOptionalInheritedSources,
    accountScopeDerivedCollectionEvidenceSources,
  ]) {
    const ref = mapping[table];
    if (ref && !refs.some((x) => x[0] === ref[0] && x[1] === ref[1])) refs.push(ref);
  }
  const joins = [],
    errors = [],
    authorities = [];
  if (table === "outbox_events") {
    // The generic delivery table is selectively owned. This exact native
    // competitor projection is emitted by business-task-projection-worker;
    // unknown owned delivery kinds must not acquire a primary-account fallback.
    joins.push(`LEFT JOIN competitor_outbox delivery ON delivery.id=t.id AND delivery.event_type=t.event_type
      LEFT JOIN competitors delivery_competitor ON delivery_competitor.id=delivery.aggregate_id
      LEFT JOIN account_owned_records delivery_owner ON delivery_owner.source_table='competitors'
        AND delivery_owner.source_id=delivery_competitor.id
      LEFT JOIN competitor_alerts delivery_alert ON delivery_alert.id=t.id
        AND delivery_alert.competitor_id=delivery_competitor.id
      LEFT JOIN tasks delivery_task ON BINARY delivery_task.id=BINARY JSON_UNQUOTE(JSON_EXTRACT(t.payload_json,'$.task_id'))`);
    errors.push(`t.event_type<>'competitor.threshold.triggered' OR t.schema_version<>1
      OR JSON_TYPE(JSON_EXTRACT(t.payload_json,'$.competitor_account_contract'))<>'INTEGER'
      OR NOT(JSON_EXTRACT(t.payload_json,'$.competitor_account_contract')<=>25)
      OR NOT(JSON_UNQUOTE(JSON_EXTRACT(t.payload_json,'$.resource_type'))<=>'competitor')
      OR delivery.id IS NULL OR delivery_competitor.id IS NULL OR delivery_owner.source_id IS NULL
      OR NOT(delivery_owner.account_id<=>o.account_id AND delivery_competitor.account_id<=>o.account_id)
      OR NOT(BINARY delivery_competitor.id<=>BINARY JSON_UNQUOTE(JSON_EXTRACT(t.payload_json,'$.resource_id')))
      OR delivery_alert.id IS NULL OR NOT(BINARY delivery_alert.change_id<=>BINARY JSON_UNQUOTE(JSON_EXTRACT(t.payload_json,'$.change_id')))
      OR delivery_task.id IS NULL OR NOT(delivery_task.account_id<=>o.account_id)
      OR delivery_task.source_type<>'selection_verification' OR NOT(delivery_task.source_ref_id<=>delivery_alert.change_id)`);
    authorities.push("delivery_owner.source_id IS NOT NULL");
  }
  for (const [index, [field, parents, discriminator, value, inverse]] of refs.entries()) {
    if (!fields.has(field)) throw Error("runtime_ownership_missing_reference_column");
    if (inverse !== undefined && inverse !== "not")
      throw Error("runtime_ownership_unknown_dispatch");
    const applies = discriminator
      ? `BINARY t.${ident(discriminator)}${inverse === "not" ? "<>" : "="}'${value}'`
      : "1=1";
    if (discriminator && (!fields.has(discriminator) || !/^[a-z0-9_.]+$/.test(value)))
      throw Error("runtime_ownership_invalid_discriminator");
    const found = [],
      invalid = [];
    for (const [alternative, parent] of (Array.isArray(parents) ? parents : [parents]).entries()) {
      const p = `p${index}_${alternative}`,
        po = `po${index}_${alternative}`;
      joins.push(`LEFT JOIN ${ident(parent)} ${p} ON ${p}.id=t.${ident(field)} AND (${applies})`);
      joins.push(
        `LEFT JOIN account_owned_records ${po} ON ${po}.source_table='${parent}' AND ${po}.source_id=${p}.id`,
      );
      found.push(`${p}.id IS NOT NULL`);
      invalid.push(
        `(${p}.id IS NOT NULL AND (${po}.source_id IS NULL OR ${po}.account_id<>o.account_id))`,
      );
      authorities.push(`${po}.source_id IS NOT NULL`);
    }
    errors.push(
      `((${applies}) AND t.${ident(field)} IS NOT NULL AND (NOT(${found.join(" OR ")}) OR ${invalid.join(" OR ")}))`,
    );
  }
  if (table === "trend_outbox" || table === "opportunity_outbox") {
    const parent = table === "trend_outbox" ? "trend_events" : "opportunity_events";
    const key = table === "trend_outbox" ? "id" : "event_id";
    joins.push(`LEFT JOIN ${ident(parent)} exact_event ON exact_event.id=t.${ident(key)}`);
    for (const field of ["event_type", "resource_type", "resource_id", "request_id", "trace_id"])
      errors.push(`NOT(BINARY exact_event.${ident(field)}<=>BINARY t.${ident(field)})`);
  }
  const authority = fields.has("account_id")
    ? "t.account_id IS NULL OR NOT(t.account_id<=>o.account_id)"
    : authorities.length
      ? "NOT(" + authorities.join(" OR ") + ")"
      : "1=1";
  errors.push(authority);
  if (["raw_evidence", "normalized_records"].includes(table)) {
    if (!fields.has("history_chain")) throw Error("runtime_ownership_missing_history_chain");
    errors.push("t.history_chain IS NULL OR t.history_chain<>UNHEX(REPEAT('0',64))");
  }
  if (table === "raw_evidence")
    errors.push(`NOT EXISTS(SELECT 1 FROM collection_subqueries q
    JOIN collection_tasks ct ON ct.id=q.task_id
    WHERE ct.account_id=t.account_id AND q.id=t.collection_subquery_id AND q.task_id=t.collection_task_id AND q.provider_id=t.provider_id)`);
  if (table === "normalized_records")
    errors.push(`NOT EXISTS(SELECT 1 FROM raw_evidence e
    WHERE e.id=t.raw_evidence_id AND e.account_id=t.account_id AND e.provider_id=t.provider_id AND e.history_chain=t.history_chain)`);
  if (table === "collection_task_evidence_links")
    errors.push(`NOT EXISTS(SELECT 1 FROM collection_subqueries q
    JOIN collection_tasks ct ON ct.id=q.task_id
    JOIN normalized_records n ON n.provider_id=q.provider_id
    JOIN raw_evidence e ON e.id=n.raw_evidence_id AND e.account_id=n.account_id
      AND e.provider_id=n.provider_id AND e.history_chain=n.history_chain
    WHERE ct.account_id=o.account_id AND n.id=t.normalized_record_id AND n.account_id=o.account_id
      AND e.id=t.raw_evidence_id AND q.id=t.collection_subquery_id AND q.task_id=t.collection_task_id AND q.provider_id=t.provider_id)`);
  if (table === "browser_evidence_artifacts")
    errors.push(`NOT EXISTS(SELECT 1 FROM browser_collection_jobs j
    JOIN collection_subqueries q ON q.id=j.collection_subquery_id AND q.task_id=j.collection_task_id AND q.provider_id=j.provider_id
    CROSS JOIN file_assets f
    WHERE f.id=t.file_asset_id AND f.account_id=o.account_id
      AND f.content_sha256=t.content_sha256 AND f.size_bytes=t.size_bytes
      AND j.id=t.browser_job_id AND j.collection_task_id=t.collection_task_id
      AND j.collection_subquery_id=t.collection_subquery_id AND j.provider_id=t.provider_id)`);
  // Only the native additions lack a row in the immutable retirement snapshot.
  return `SELECT COUNT(*) checked,COUNT(CASE WHEN o.source_id IS NULL OR cut.primary_account_id IS NULL
    OR NOT(o.reason='exclusive_owner' OR (o.reason IN ('shared','unassigned') AND o.account_id=cut.primary_account_id))
    OR ${errors.join(" OR ")} THEN 1 END) invalid
    FROM ${ident(table)} t LEFT JOIN account_owned_records o ON o.source_table='${table}' AND o.source_id=t.id
    LEFT JOIN account_retirement_records r ON r.run_id=? AND r.source_table='${table}' AND r.source_id=t.id
    LEFT JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25
    ${joins.join("\n")} WHERE r.source_id IS NULL${table === "outbox_events" ? " AND (o.source_id IS NOT NULL OR JSON_EXTRACT(t.payload_json,'$.competitor_account_contract')=25)" : ""}`;
}

export async function verifyAccountRuntimeOwnership(
  db,
  expectedRunId,
  { assertWritersStopped } = {},
) {
  if (typeof assertWritersStopped !== "function")
    throw Error("runtime_ownership_real_writer_fence_required");
  await assertAccountProductionTarget(db);
  const fence = async () => {
    await assertWritersStopped();
    await assertAccountProductionFence(db, "runtime_ownership_fence_lost");
  };
  await fence();
  const historical = await verifyAccountProductionOwnership(db, expectedRunId);
  // No replacement, append, adoption, seal update or waiver. The old auditor is unchanged.
  await fence();
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  let result;
  try {
    const [groups] = await db.query(
      "SELECT source_table,COUNT(*) row_count FROM account_owned_records GROUP BY source_table ORDER BY source_table",
    );
    const interpretation = interpretRuntimeOwnershipHistory(
      historical,
      groups.map((x) => ({ source_table: x.source_table, rows: x.row_count })),
    );
    const native = {};
    if (interpretation.status === "historical_subset_verified") {
      const [columns] = await db.query(
        "SELECT TABLE_NAME table_name,COLUMN_NAME column_name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()",
      );
      for (const [table, added] of Object.entries(interpretation.additions)) {
        if (zero(added)) continue;
        const sql = runtimeNativeOwnershipSql(
          table,
          columns.filter((c) => c.table_name === table).map((c) => c.column_name),
        );
        const [[row]] = await db.query(sql, [expectedRunId]);
        native[table] = {
          checked: count(row.checked).toString(),
          invalid: count(row.invalid).toString(),
        };
        if (count(row.checked) !== count(added) || !zero(row.invalid))
          interpretation.failures.push("native_owner_or_reference_invalid:" + table);
      }
    }
    result = {
      status: interpretation.failures.length ? "blocked" : "runtime_ownership_verified",
      interpretation,
      native,
      historical_audit: historical,
      production_mutations: false,
    };
  } finally {
    await db.rollback();
  }
  await fence();
  return result;
}
