// Read-only candidate gates, not a migration runner, download endpoint or permission grant.
const retainedBrowserProof = `NOT EXISTS (
  SELECT 1 FROM account_owned_records ao
  JOIN account_ownership_cutover cut ON cut.slot='current' AND cut.contract_version=25
  ${[
    ["collection_tasks", "a.historical_collection_task_id", "to_"],
    ["collection_subqueries", "a.historical_collection_subquery_id", "qo"],
    ["file_assets", "a.file_asset_id", "fo"],
  ]
    .map(
      ([table, source, alias]) => `JOIN account_owned_records ${alias}
    ON ${alias}.source_table='${table}' AND ${alias}.source_id=${source}
    AND ${alias}.account_id=ao.account_id
    AND (${alias}.reason='exclusive_owner' OR
      (${alias}.reason IN ('shared','unassigned') AND ao.account_id=cut.primary_account_id))`,
    )
    .join("\n")}
  JOIN file_assets f ON f.id=a.file_asset_id AND f.account_id=ao.account_id
    AND f.category='evidence' AND f.size_bytes=a.size_bytes AND f.content_sha256=a.content_sha256
  LEFT JOIN collection_tasks t ON t.id=a.historical_collection_task_id
  LEFT JOIN collection_subqueries q ON q.id=a.historical_collection_subquery_id
  LEFT JOIN browser_collection_jobs j ON j.id=a.historical_browser_job_id
  WHERE ao.source_table='browser_evidence_artifacts' AND ao.source_id=a.id
    AND (ao.reason='exclusive_owner' OR
      (ao.reason IN ('shared','unassigned') AND ao.account_id=cut.primary_account_id))
    AND ((t.id IS NOT NULL AND t.account_id=ao.account_id)
      OR (t.id IS NULL AND a.collection_task_id IS NULL))
    AND ((q.id IS NOT NULL AND q.task_id=a.historical_collection_task_id AND q.provider_id=a.provider_id)
      OR (q.id IS NULL AND a.collection_subquery_id IS NULL))
    AND ((j.id IS NOT NULL AND j.collection_task_id=a.historical_collection_task_id
      AND j.collection_subquery_id=a.historical_collection_subquery_id AND j.provider_id=a.provider_id)
      OR (j.id IS NULL AND a.browser_job_id IS NULL))
)`;

const inconsistentHistory = `a.historical_collection_task_id IS NULL
  OR a.historical_collection_subquery_id IS NULL OR a.historical_browser_job_id IS NULL
  OR (a.collection_task_id IS NOT NULL AND NOT (a.collection_task_id <=> a.historical_collection_task_id))
  OR (a.collection_subquery_id IS NOT NULL AND NOT (a.collection_subquery_id <=> a.historical_collection_subquery_id))
  OR (a.browser_job_id IS NOT NULL AND NOT (a.browser_job_id <=> a.historical_browser_job_id))`;

export const browserEvidencePrePurgeAssertion = `SELECT COUNT(*) mismatches FROM browser_evidence_artifacts a
WHERE a.collection_task_id IS NULL OR a.collection_subquery_id IS NULL OR a.browser_job_id IS NULL
  OR ${inconsistentHistory} OR ${retainedBrowserProof};`;

export const browserEvidenceRetainedAssertion = `SELECT COUNT(*) mismatches FROM browser_evidence_artifacts a
WHERE ${inconsistentHistory} OR ${retainedBrowserProof};`;

// Prior FK inventory did not include file_assets columns. Require an independent
// metadata read before either assertion; never silently assume native storage.
export const browserEvidenceFileSchemaPrecondition = Object.freeze({
  sql: `SELECT CASE WHEN EXISTS (
      SELECT 1 FROM information_schema.COLUMNS c WHERE c.TABLE_SCHEMA=DATABASE()
        AND c.TABLE_NAME='file_assets' AND c.COLUMN_NAME='account_id'
        AND c.COLUMN_TYPE='char(36)' AND c.IS_NULLABLE='NO'
        AND c.COLLATION_NAME IN ('ascii_general_ci','ascii_bin'))
    AND EXISTS (SELECT 1 FROM information_schema.COLUMNS c WHERE c.TABLE_SCHEMA=DATABASE()
      AND c.TABLE_NAME='file_assets' AND c.COLUMN_NAME='historical_context' AND c.COLUMN_TYPE='json')
    AND NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS c WHERE c.TABLE_SCHEMA=DATABASE()
      AND c.TABLE_NAME='file_assets' AND c.COLUMN_NAME IN ('organization_id','workspace_id'))
    THEN 0 ELSE 1 END mismatches`,
  expected_count: 0,
  requires_table_present: "file_assets",
  on_mismatch:
    "refuse: native file_assets account schema must be independently confirmed",
});
