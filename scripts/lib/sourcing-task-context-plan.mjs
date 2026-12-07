// Offline SQL generation only; no connection, credentials, execution or task archive.
export const sourcingContextColumns = Object.freeze({
  historical_task_request_id: "VARCHAR(128) CHARACTER SET ascii NULL",
  historical_task_trace_id: "VARCHAR(128) CHARACTER SET ascii NULL",
  historical_image_subquery_id: "CHAR(36) CHARACTER SET ascii NULL",
  historical_image_provider_id: "CHAR(36) CHARACTER SET ascii NULL",
  historical_image_target_json: "JSON NULL",
  historical_image_ordinal: "SMALLINT UNSIGNED NULL",
});
const imageFields = {
  historical_image_subquery_id: "id",
  historical_image_provider_id: "provider_id",
  historical_image_target_json: "target_json",
  historical_image_ordinal: "ordinal",
};
const task = (alias, field) =>
  `(SELECT st.${field} FROM collection_tasks st WHERE st.id=${alias}.collection_task_id)`;
const image = (alias, field) => `(SELECT sq.${field} FROM collection_subqueries sq
  JOIN providers sp ON sp.id=sq.provider_id AND sp.code='1688_search'
  WHERE sq.task_id=${alias}.collection_task_id AND JSON_UNQUOTE(JSON_EXTRACT(sq.target_json,'$.image_url')) LIKE 'https://%'
    AND EXISTS (SELECT 1 FROM account_owned_records sq_owner WHERE sq_owner.source_table='collection_subqueries'
      AND sq_owner.source_id=sq.id AND sq_owner.account_id=${task(alias, "account_id")})
  ORDER BY sq.ordinal LIMIT 1)`;
const values = (alias) => ({
  historical_task_request_id: task(alias, "request_id"),
  historical_task_trace_id: task(alias, "trace_id"),
  ...Object.fromEntries(
    Object.entries(imageFields).map(([name, field]) => [name, image(alias, field)]),
  ),
});
export function sourcingContextPlan(schema) {
  for (const name of ["request_id", "trace_id"]) {
    const found = schema.columns.filter(
      (c) => c.table_name === "collection_tasks" && c.column_name === name,
    );
    if (
      found.length !== 1 ||
      found[0].column_type !== "varchar(128)" ||
      found[0].is_nullable !== "NO" ||
      !["ascii_general_ci", "ascii_bin"].includes(found[0].collation_name)
    )
      throw Error("task_lineage_sourcing_audit_source_shape_drift");
  }
  if (
    schema.columns.some(
      (c) => c.table_name === "sourcing_searches" && c.column_name in sourcingContextColumns,
    )
  )
    throw Error("task_lineage_sourcing_context_already_prepared_or_partial");
  const comparison = Object.entries(values("s"))
    .map(([name, value]) => `NOT (CAST(s.${name} AS BINARY) <=> CAST(${value} AS BINARY))`)
    .join(" OR ");
  return {
    add: Object.entries(sourcingContextColumns).map(([name, type]) => `ADD COLUMN ${name} ${type}`),
    backfill: `UPDATE sourcing_searches s SET ${Object.entries(values("s"))
      .map(([name, value]) => `s.${name}=${value}`)
      .join(", ")};`,
    assertion: `SELECT COUNT(*) mismatches FROM sourcing_searches s WHERE s.collection_task_id IS NULL OR ${comparison};`,
    ownershipAssertion: `SELECT COUNT(*) mismatches FROM sourcing_searches s WHERE NOT EXISTS (
      SELECT 1 FROM sourcing_searches proof_s
           JOIN collection_tasks st ON st.id=proof_s.collection_task_id
      JOIN account_ownership_cutover scut ON scut.slot='current' AND scut.contract_version=25
      JOIN account_owned_records search_owner ON search_owner.source_table='sourcing_searches' AND search_owner.source_id=proof_s.id AND search_owner.account_id=st.account_id
      JOIN account_owned_records task_owner ON task_owner.source_table='collection_tasks' AND task_owner.source_id=st.id AND task_owner.account_id=st.account_id
      WHERE proof_s.id=s.id AND st.id=proof_s.collection_task_id AND proof_s.historical_collection_task_id=st.id
        AND (search_owner.reason='exclusive_owner' OR (search_owner.reason IN ('shared','unassigned') AND st.account_id=scut.primary_account_id))
        AND (task_owner.reason='exclusive_owner' OR (task_owner.reason IN ('shared','unassigned') AND st.account_id=scut.primary_account_id)));`,
    snapshot(event) {
      const assignments = Object.entries(values("NEW"))
        .map(([name, value]) => `SET NEW.${name}=${value};`)
        .join("\n");
      const preserve = Object.keys(sourcingContextColumns)
        .map((name) => `SET NEW.${name}=OLD.${name};`)
        .join("\n");
      return event === "INSERT"
        ? assignments
        : `IF NEW.collection_task_id IS NOT NULL THEN ${assignments} ELSE ${preserve} END IF;`;
    },
    drop: Object.keys(sourcingContextColumns).map((name) => `DROP COLUMN ${name}`),
  };
}
export const taskHistoryIndexes = Object.freeze([
  {
    table: "collection_task_evidence_links",
    name: "idx_collection_evidence_historical_query",
    columns: ["historical_collection_subquery_id", "provider_id"],
  },
  {
    table: "collection_task_evidence_links",
    name: "idx_collection_evidence_historical_task",
    columns: ["historical_collection_task_id", "raw_evidence_id"],
  },
  {
    table: "sourcing_searches",
    name: "idx_sourcing_historical_task",
    columns: ["historical_collection_task_id"],
  },
]);
