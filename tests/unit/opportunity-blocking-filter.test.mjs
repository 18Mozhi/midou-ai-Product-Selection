import assert from "node:assert/strict";
import test from "node:test";

import { MySqlOpportunityRepository } from "../../apps/api/dist/mysql-opportunity-repository.js";

const scope = {
  organizationId: "00000000-0000-4000-8000-000000000421",
  workspaceId: "00000000-0000-4000-8000-000000000422",
  actorId: "00000000-0000-4000-8000-000000000423",
  page: 1,
  pageSize: 20,
  scope: "all",
};

// This fixture is the original workspace schema; model introspection explicitly.
function legacyScopeColumns(sql) {
  if (sql.startsWith("SHOW COLUMNS FROM notifications "))
    return [
      ["organization_id", "workspace_id", "source_event_id", "recipient_id"].map((Field) => ({
        Field,
      })),
      [],
    ];
  if (/^SHOW COLUMNS FROM (opportunities|normalized_records) /.test(sql))
    return [["organization_id", "workspace_id"].map((Field) => ({ Field })), []];
  return null;
}

const row = {
  id: "00000000-0000-4000-8000-000000000424",
  name: "证据待补机会",
  image_url: null,
  market: "US",
  category: "beauty",
  source_type: "manual",
  source_ref_id: null,
  owner_id: null,
  lifecycle_status: "candidate",
  lifecycle_entered_at: "2026-08-19T20:00:00.000Z",
  lifecycle_dwell_seconds: 14400,
  recommendation_status: "insufficient_data",
  overall_score: null,
  trend_score: null,
  competition_score: null,
  profit_status: "insufficient_data",
  risk_level: "unknown",
  confidence_status: "insufficient_data",
  confidence_score: null,
  evidence_count: 0,
  source_count: 0,
  competitor_count: 0,
  supplier_candidate_count: 0,
  coverage_status: "insufficient",
  decision_status: "pending",
  version: 1,
  updated_at: "2026-08-20T00:00:00.000Z",
};

for (const status of [
  "queued",
  "leased",
  "retry_scheduled",
  "waiting_profit",
  "failed_terminal",
  "succeeded",
]) {
  test(`evidence blocker reflects automatic evaluation ${status} without a human task`, async () => {
    const statements = [];
    const repository = new MySqlOpportunityRepository({
      query: async (sql) => {
        const schema = legacyScopeColumns(sql);
        if (schema) return schema;
        statements.push(sql);
        if (sql.includes("FROM opportunities o")) return [[row], []];
        if (sql.includes("FROM automatic_selection_evaluations"))
          return [[{ status, result_json: "{}" }], []];
        return [[], []];
      },
    });
    const detail = await repository.get({ ...scope, opportunityId: row.id });
    const active = ["queued", "leased", "retry_scheduled", "waiting_profit"].includes(status);
    assert.equal(detail.adoption_blockers[0].status, active ? "in_progress" : "blocked");
    assert.equal(detail.adoption_blockers[0].task_id, null);
    assert.equal(detail.adoption_blockers[0].progress_percent, null);
    assert.equal(
      detail.adoption_blockers[0].next_action,
      active
        ? "已进入自动分析队列，可稍后刷新查看证据状态。"
        : "证据尚未齐备；请检查采集来源和自动分析状态。",
    );
    assert.ok(statements.every((sql) => /^(SELECT|SHOW COLUMNS FROM notifications )/.test(sql)));
  });
}

for (const [errorCode, guidance] of [
  ["amazon_product_evidence_missing", "等待 Amazon 商品页证据。"],
  ["amazon_competitor_snapshot_missing", "等待当前主品的 Amazon 详情快照。"],
])
  test(`evidence blocker explains the actual automatic failure ${errorCode}`, async () => {
    const repository = new MySqlOpportunityRepository({
      query: async (sql) => {
        const schema = legacyScopeColumns(sql);
        if (schema) return schema;
        if (sql.includes("FROM opportunities o")) return [[row], []];
        if (sql.includes("FROM automatic_selection_evaluations"))
          return [
            [
              {
                status: "retry_scheduled",
                last_error_code: errorCode,
                result_json: "{}",
              },
            ],
            [],
          ];
        return [[], []];
      },
    });
    const detail = await repository.get({ ...scope, opportunityId: row.id });
    assert.equal(detail.adoption_blockers[0].next_action, guidance);
    assert.equal(detail.adoption_blockers[0].status, "in_progress");
  });

test("completed historical work is not an active evidence job without pending analysis", async () => {
  const repository = new MySqlOpportunityRepository({
    query: async (sql) => {
      const schema = legacyScopeColumns(sql);
      if (schema) return schema;
      if (sql.includes("FROM opportunities o")) return [[row], []];
      if (sql.includes("FROM tasks WHERE"))
        return [
          [
            {
              id: "00000000-0000-4000-8000-000000000425",
              status: "completed",
              progress_percent: 100,
            },
          ],
          [],
        ];
      return [[], []];
    },
  });
  const detail = await repository.get({ ...scope, opportunityId: row.id });
  assert.equal(detail.adoption_blockers[0].status, "blocked");
  assert.equal(detail.adoption_blockers[0].task_id, "00000000-0000-4000-8000-000000000425");
  assert.equal(detail.adoption_blockers[0].progress_percent, 100);
  assert.equal(detail.redecision_ready, false);
});

test("existing evidence releases its blocker independently of the automatic queue state", async () => {
  const repository = new MySqlOpportunityRepository({
    query: async (sql) => {
      const schema = legacyScopeColumns(sql);
      if (schema) return schema;
      if (sql.includes("FROM opportunities o"))
        return [[{ ...row, evidence_count: 2, coverage_status: "partial" }], []];
      if (sql.includes("FROM automatic_selection_evaluations"))
        return [[{ status: "queued", result_json: "{}" }], []];
      return [[], []];
    },
  });
  const detail = await repository.get({ ...scope, opportunityId: row.id });
  assert.equal(detail.adoption_blockers[0].status, "cleared");
  assert.equal(detail.adoption_blockers[0].next_action, "证据覆盖阻断已解除。");
  assert.equal(detail.adoption_blockers[1].status, "in_progress");
});

test("opportunity blocker filters reuse the persisted adoption guard facts", async () => {
  const statements = [];
  const repository = new MySqlOpportunityRepository({
    query: async (sql, values) => {
      statements.push({ sql, values });
      return sql.startsWith("SELECT COUNT(*)") ? [[{ total: 1 }], []] : [[row], []];
    },
  });

  const result = await repository.list({ ...scope, blockingReason: "evidence_insufficient" });
  assert.deepEqual(result.items[0].blocking_reasons, [
    "evidence_insufficient",
    "recommendation_insufficient",
  ]);
  assert.equal(result.items[0].lifecycle_dwell_seconds, 14400);
  assert.match(statements[1].sql, /lifecycle_entered_at[\s\S]*lifecycle_dwell_seconds/);
  assert.ok(
    statements
      .slice(0, 2)
      .every(({ sql }) => sql.includes("(o.evidence_count=0 OR o.coverage_status='insufficient')")),
  );
  assert.equal(statements.length, 3);
  assert.deepEqual(statements[2].values, [scope.organizationId, scope.workspaceId, row.id]);
  assert.match(statements[2].sql, /ci\.opportunity_id IN \(\?\)/);

  statements.length = 0;
  await repository.list({ ...scope, blockingReason: "recommendation_insufficient" });
  assert.ok(
    statements
      .slice(0, 2)
      .every(
        ({ sql }) =>
          sql.includes("NOT (o.recommendation_status='recommend'") &&
          sql.includes("o.profit_status='calculated'") &&
          sql.includes("sc_gate.dimension_code='risk'"),
      ),
  );
  assert.equal(statements.length, 3);
  assert.deepEqual(statements[2].values, [scope.organizationId, scope.workspaceId, row.id]);
});

test("opportunity detail centralizes persisted blocker release progress", async () => {
  const repository = new MySqlOpportunityRepository({
    query: async (sql) => {
      const schema = legacyScopeColumns(sql);
      if (schema) return schema;
      if (sql.includes("FROM opportunities o")) return [[row], []];
      if (sql.includes("FROM tasks WHERE"))
        return [
          [
            {
              id: "00000000-0000-4000-8000-000000000425",
              status: "completed",
              progress_percent: 100,
            },
          ],
          [],
        ];
      if (sql.includes("FROM opportunity_score_jobs"))
        return [
          [
            {
              id: "00000000-0000-4000-8000-000000000426",
              status: "queued",
              trigger_task_id: "00000000-0000-4000-8000-000000000425",
            },
          ],
          [],
        ];
      return [[], []];
    },
  });
  const detail = await repository.get({
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    actorId: scope.actorId,
    opportunityId: row.id,
  });
  assert.equal(detail.adoption_blockers[0].status, "in_progress");
  assert.equal(detail.adoption_blockers[0].progress_percent, 100);
  assert.equal(detail.adoption_blockers[1].status, "in_progress");
  assert.equal(detail.adoption_blockers[1].score_job_status, "queued");
  assert.equal(detail.adoption_blockers[1].next_action, "评分任务处理中，完成后会提醒重新决策。");
  assert.equal(detail.redecision_ready, false);
});

test("opportunity detail requests primary evidence instead of old rule source thresholds", async () => {
  const ruleRow = {
    matched_rule_count: 2,
    enabled_rule_count: 2,
    minimum_source_count: 3,
  };
  const repository = new MySqlOpportunityRepository({
    query: async (sql) => {
      const schema = legacyScopeColumns(sql);
      if (schema) return schema;
      if (sql.includes("COUNT(DISTINCT m.monitoring_rule_id)")) return [[ruleRow], []];
      if (sql.includes("FROM opportunities o")) return [[{ ...row, source_count: 1 }], []];
      return [[], []];
    },
  });
  const detail = await repository.get({
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
    actorId: scope.actorId,
    opportunityId: row.id,
  });
  assert.equal(
    detail.adoption_blockers[1].next_action,
    "尚未取得可确认身份的 Amazon 主品证据，系统会继续采集；新闻或关键词本身不能代替商品。",
  );
});
