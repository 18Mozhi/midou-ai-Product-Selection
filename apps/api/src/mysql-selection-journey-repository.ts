import { appendCollectionSubquery } from "@scoutops/database";
import { appendOpportunityEvent, appendProviderSourceReplayRun } from "@scoutops/database";
import { randomUUID } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import type {
  SelectionJourneyRepository,
  SelectionJourneyResult,
  SelectionJourneyState,
} from "./selection-journey-service.js";
import { SelectionJourneyError } from "./selection-journey-service.js";
import { requireAccountReadRehearsal } from "./account-read-rehearsal.js";
import { historicalRawReadProof } from "./historical-business-reads.js";
import {
  evaluateOpportunitySelection,
  opportunitySelectionProjectionSql,
} from "./opportunity-selection-policy.js";

const iso = (value: unknown) =>
  value == null ? null : new Date(value as string | Date).toISOString();
const json = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);
const terminal = new Set([
  "succeeded",
  "succeeded_empty",
  "completed_with_warnings",
  "failed_terminal",
  "dead_letter",
  "blocked_login",
  "blocked_captcha",
  "blocked_robots",
  "permission_denied",
]);
function state(
  row: { status: unknown; journey_state?: unknown },
  hasResult: boolean,
  hasDecision: boolean,
): SelectionJourneyState {
  if (hasDecision) return "decided";
  if (row.journey_state === "blocked") return "blocked";
  if (!terminal.has(String(row.status))) {
    if (["leased", "running", "retry_scheduled", "rate_limited"].includes(String(row.status)))
      return "running";
    return "accepted";
  }
  if (hasResult) return "result_ready";
  if (row.status === "succeeded_empty") return "succeeded_empty";
  if (String(row.status).startsWith("blocked_") || row.status === "permission_denied")
    return "blocked";
  if (["failed_terminal", "dead_letter"].includes(String(row.status))) return "failed";
  return "accepted";
}

export class MySqlSelectionJourneyRepository implements SelectionJourneyRepository {
  constructor(
    private readonly pool: Pool,
    private readonly taskHistory = false,
  ) {}
  async getAccountHistory({ journeyId, accountId }: { journeyId: string; accountId: string }) {
    await requireAccountReadRehearsal(this.pool);
    const owns = (source: string, id: string, account: string) =>
      `EXISTS (SELECT 1 FROM account_owned_records a JOIN account_ownership_cutover c ` +
      `ON c.slot='current' AND c.contract_version=25 WHERE a.source_table='${source}' AND a.source_id=${id} ` +
      `AND a.account_id=${account} AND (a.reason='exclusive_owner' OR ` +
      `(a.reason IN ('shared','unassigned') AND a.account_id=c.primary_account_id)))`;
    const [columns] = await this.pool.query<RowDataPacket[]>(
      "SELECT TABLE_NAME table_name,COLUMN_NAME column_name FROM information_schema.COLUMNS " +
        "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('collection_tasks','opportunities','raw_evidence') " +
        "AND COLUMN_NAME IN ('account_id','organization_id','workspace_id')",
    );
    const native = (table: "collection_tasks" | "opportunities" | "raw_evidence") => {
      const shape = columns
        .filter((row) => row.table_name === table)
        .map((row) => row.column_name)
        .sort()
        .join(",");
      if (shape === "account_id") return true;
      if (shape === "organization_id,workspace_id") return false;
      throw new SelectionJourneyError(
        "selection_journey_account_schema_invalid",
        503,
        "账号历史结构尚未就绪。",
      );
    };
    const taskScope = native("collection_tasks") ? " AND t.account_id=jo.account_id" : "";
    const opportunityScope = native("opportunities") ? " AND o.account_id=jo.account_id" : "";
    const evidenceScope = native("raw_evidence") ? " AND e.account_id=jo.account_id" : "";
    if (
      this.taskHistory &&
      (!native("collection_tasks") || !native("opportunities") || !native("raw_evidence"))
    )
      throw new SelectionJourneyError(
        "selection_journey_account_schema_invalid",
        503,
        "账号历史结构尚未就绪。",
      );
    const taskId = this.taskHistory ? "COALESCE(j.task_id,j.historical_task_id)" : "j.task_id";
    const taskJoin = this.taskHistory
      ? `LEFT JOIN collection_tasks t ON t.id=${taskId}`
      : `JOIN collection_tasks t ON t.id=j.task_id${taskScope} AND ${owns("collection_tasks", "t.id", "jo.account_id")}`;
    const taskProof = this.taskHistory
      ? `AND j.historical_task_id IS NOT NULL
      AND (j.task_id IS NULL OR j.task_id=j.historical_task_id)
      AND ${owns("collection_tasks", taskId, "jo.account_id")}
      AND ((t.id IS NOT NULL AND t.account_id=jo.account_id) OR (t.id IS NULL AND j.task_id IS NULL))`
      : "";
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT j.id,j.input_kind,j.input_value,j.provider_code,${this.taskHistory ? `${taskId} task_id` : "j.task_id"},t.status task_status,j.state,
         j.created_by,j.created_at,j.decided_at,j.request_id,j.trace_id,
         o.id opportunity_id,
         d.id decision_id,d.action,d.reason,d.actor_id,d.created_at decision_at,
         e.id selected_raw_evidence_id
       FROM selection_journeys j
       JOIN account_owned_records jo ON jo.source_table='selection_journeys' AND jo.source_id=j.id
       ${taskJoin}
       LEFT JOIN opportunities o ON o.id=j.opportunity_id${opportunityScope}
         AND ${owns("opportunities", "o.id", "jo.account_id")}
       LEFT JOIN selection_journey_decisions d ON d.journey_id=j.id
         AND ${owns("selection_journey_decisions", "d.id", "jo.account_id")}
       LEFT JOIN raw_evidence e ON e.id=d.selected_raw_evidence_id${evidenceScope}
         AND ${owns("raw_evidence", "e.id", "jo.account_id")}
         ${this.taskHistory ? `AND ${historicalRawReadProof("e")}` : ""}
       WHERE j.id=? AND jo.account_id=? AND ${owns("selection_journeys", "j.id", "jo.account_id")} ${taskProof} LIMIT 1`,
      [journeyId, accountId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      input_kind: r.input_kind,
      input_value: r.input_value,
      provider_code: r.provider_code,
      task_id: r.task_id,
      task_status: r.task_status,
      state: r.state,
      opportunity_id: r.opportunity_id,
      created_by: r.created_by,
      accepted_at: iso(r.created_at),
      decided_at: iso(r.decided_at),
      request_id: r.request_id,
      trace_id: r.trace_id,
      read_only: true,
      decision:
        r.decision_id == null
          ? null
          : {
              id: r.decision_id,
              action: r.action,
              reason: r.reason,
              actor_id: r.actor_id,
              created_at: iso(r.decision_at),
              selected_raw_evidence_id: r.selected_raw_evidence_id,
            },
    };
  }
  async create(i: Parameters<SelectionJourneyRepository["create"]>[0]) {
    const c = await this.pool.getConnection(),
      route = "POST:/api/v1/selection-journeys";
    try {
      await c.beginTransaction();
      const [operations] = await c.query<RowDataPacket[]>(
        "SELECT journey_id FROM selection_journey_operations WHERE actor_id=? AND route=? AND idempotency_key=? LIMIT 1",
        [i.actorId, route, i.idempotencyKey],
      );
      if (operations[0]) {
        await c.commit();
        return (await this.read(
          this.pool,
          String(operations[0].journey_id),
          i.organizationId,
          i.workspaceId,
          i.now,
        ))!;
      }
      const [scope] = await c.query<RowDataPacket[]>(
        "SELECT w.id FROM workspaces w JOIN organizations o ON o.id=w.organization_id WHERE w.id=? " +
          "AND w.organization_id=? AND w.status='active' AND o.status='active' FOR UPDATE",
        [i.workspaceId, i.organizationId],
      );
      if (!scope[0])
        throw new SelectionJourneyError(
          "selection_scope_inactive",
          409,
          "选择活动组织与工作区后重试。",
        );
      const [providers] = await c.query<RowDataPacket[]>(
          "SELECT id,code,access_mode,terms_review_status,terms_version," +
            "terms_expires_at,terms_permanent FROM providers WHERE code=? AND status='enabled' LIMIT 1 FOR UPDATE",
          [i.providerCode],
        ),
        provider = providers[0];
      if (!provider)
        throw new SelectionJourneyError(
          "selection_source_unavailable",
          409,
          "当前真实来源未启用；请联系平台运营人员复核来源状态，成员无需进入 Provider 配置。",
        );
      if (
        ["public_page", "public_rss"].includes(String(provider.access_mode)) &&
        (provider.terms_review_status !== "approved" ||
          !provider.terms_version ||
          (Number(provider.terms_permanent) !== 1 &&
            (!provider.terms_expires_at ||
              !(new Date(provider.terms_expires_at).getTime() > i.now.getTime()))))
      )
        throw new SelectionJourneyError(
          "selection_source_compliance_required",
          409,
          "请联系平台来源负责人完成条款复核后重试；普通成员无需进入 Provider 配置。",
        );
      const target = { query: i.inputValue, input_kind: i.inputKind };
      await c.query(
        "INSERT INTO collection_tasks (id,organization_id,workspace_id,status,coverage_status," +
          "priority,scheduled_at,available_at,leased_at,lease_owner,lease_token_hash," +
          "lease_expires_at,started_at,finished_at,attempt_count,successful_subquery_count," +
          "failed_subquery_count,blocked_subquery_count,available_result_count,missing_fields_json," +
          "last_error_code,rate_limit_reset_at,replay_of_task_id,replay_reason,request_id," +
          "trace_id,version,created_by,created_at,updated_at) VALUES (?,?,?,'scheduled'," +
          "NULL,'normal',?,?,NULL,NULL,NULL,NULL,NULL,NULL,0,0,0,0,0,'[]',NULL,NULL," +
          "NULL,NULL,?,?,1,?,?,?)",
        [
          i.taskId,
          i.organizationId,
          i.workspaceId,
          i.now,
          i.now,
          i.requestId,
          i.traceId,
          i.actorId,
          i.now,
          i.now,
        ],
      );
      await appendCollectionSubquery(c, {
        id: i.subqueryId,
        taskId: i.taskId,
        providerId: String(provider.id),
        ordinal: 1,
        targetJson: JSON.stringify(target),
        required: true,
        status: "pending",
        now: i.now,
      });
      await appendProviderSourceReplayRun(c, {
        ...i,
        runId: randomUUID(),
        providerId: String(provider.id),
        sourceCode: String(provider.code),
      });
      await c.query(
        "INSERT INTO collection_task_events (id,task_id," +
          "event_type,from_status,to_status,actor_type,actor_id,request_id,trace_id," +
          "metadata_json,occurred_at) VALUES (?,?,?,NULL,'scheduled','user',?,?," +
          "?,?,?)",
        [
          randomUUID(),
          i.taskId,
          "collection.task.scheduled",
          i.actorId,
          i.requestId,
          i.traceId,
          JSON.stringify({
            source_code: provider.code,
            selection_journey_id: i.journeyId,
            input_kind: i.inputKind,
          }),
          i.now,
        ],
      );
      await c.query(
        "INSERT INTO collection_task_outbox (id,task_id," +
          "event_type,payload_json,status,attempt_count,available_at,lease_owner,lease_expires_at," +
          "request_id,trace_id,created_at,updated_at) VALUES (?,?,?,?,'queued'," +
          "0,?,NULL,NULL,?,?,?,?)",
        [
          randomUUID(),
          i.taskId,
          "collection.task.scheduled",
          JSON.stringify({
            task_id: i.taskId,
            source_code: provider.code,
            selection_journey_id: i.journeyId,
          }),
          i.now,
          i.requestId,
          i.traceId,
          i.now,
          i.now,
        ],
      );
      await c.query(
        "INSERT INTO selection_journeys (id,organization_id,workspace_id,input_kind," +
          "input_value,input_sha256,provider_id,provider_code,task_id,state,opportunity_id," +
          "deadline_at,decided_at,request_id,trace_id,created_by,version,created_at," +
          "updated_at) VALUES (?,?,?,?,?,?,?,?,?,'accepted',NULL,?,NULL,?,?,?,1,?,?)",
        [
          i.journeyId,
          i.organizationId,
          i.workspaceId,
          i.inputKind,
          i.inputValue,
          i.inputSha256,
          provider.id,
          provider.code,
          i.taskId,
          i.deadlineAt,
          i.requestId,
          i.traceId,
          i.actorId,
          i.now,
          i.now,
        ],
      );
      await this.event(
        c,
        i,
        "selection.journey.accepted",
        { task_id: i.taskId, input_kind: i.inputKind, deadline_ms: 180000 },
        i.now,
      );
      await c.query(
        "INSERT INTO selection_journey_operations (id,actor_id,route,idempotency_key,journey_id,created_at) VALUES (?,?,?,?,?,?)",
        [randomUUID(), i.actorId, route, i.idempotencyKey, i.journeyId, i.now],
      );
      await c.commit();
    } catch (error) {
      await c.rollback();
      if (error instanceof SelectionJourneyError) throw error;
      if ((error as { code?: string }).code === "ER_DUP_ENTRY")
        throw new SelectionJourneyError(
          "selection_journey_conflict",
          409,
          "使用原 Idempotency-Key 重试或刷新页面。",
        );
      throw error;
    } finally {
      c.release();
    }
    return (await this.get(i))!;
  }
  async get(i: Parameters<SelectionJourneyRepository["get"]>[0]) {
    const c = await this.pool.getConnection();
    try {
      await c.beginTransaction();
      const [rows] = await c.query<RowDataPacket[]>(
        "SELECT j.*,t.status task_status,c.state circuit_state FROM selection_journeys j JOIN collection_tasks t ON " +
          "t.id=j.task_id AND t.organization_id=j.organization_id AND t.workspace_id=j.workspace_id " +
          "LEFT JOIN provider_runtime_circuits c ON c.provider_id=j.provider_id " +
          "WHERE j.id=? AND j.organization_id=? AND j.workspace_id=? LIMIT 1 FOR " +
          "UPDATE",
        [i.journeyId, i.organizationId, i.workspaceId],
      );
      const row = rows[0];
      if (
        row &&
        ["accepted", "running"].includes(String(row.state)) &&
        (row.circuit_state === "open" || new Date(row.deadline_at).getTime() <= i.now.getTime()) &&
        !terminal.has(String(row.task_status))
      ) {
        const eventId = randomUUID(),
          payload = JSON.stringify({
            reason:
              row.circuit_state === "open" ? "source_circuit_open" : "selection_deadline_exceeded",
            deadline_ms: 180000,
            blocked_at: i.now.toISOString(),
            task_status: row.task_status,
          });
        await c.query(
          "UPDATE selection_journeys SET state='blocked',version=version+1,updated_at=? WHERE id=?",
          [i.now, i.journeyId],
        );
        await c.query(
          "INSERT INTO selection_journey_events (id,journey_id," +
            "event_type,actor_type,actor_id,request_id,trace_id,payload_json,occurred_at) VALUES " +
            "(?,?,?,'system','selection-timeout-monitor',?,?,?,?)",
          [
            eventId,
            i.journeyId,
            "selection.journey.blocked",
            row.request_id,
            row.trace_id,
            payload,
            i.now,
          ],
        );
        await c.query(
          "INSERT INTO selection_journey_outbox (id,journey_id," +
            "event_type,payload_json,status,attempt_count,available_at,request_id,trace_id," +
            "created_at,updated_at) VALUES (?,?,?,?,'queued',0,?,?,?,?,?)",
          [
            eventId,
            i.journeyId,
            "selection.journey.blocked",
            payload,
            i.now,
            row.request_id,
            row.trace_id,
            i.now,
            i.now,
          ],
        );
      }
      await c.commit();
    } catch (error) {
      await c.rollback();
      throw error;
    } finally {
      c.release();
    }
    return this.read(this.pool, i.journeyId, i.organizationId, i.workspaceId, i.now);
  }
  async decide(i: Parameters<SelectionJourneyRepository["decide"]>[0]) {
    const c = await this.pool.getConnection(),
      route = `POST:/api/v1/selection-journeys/${i.journeyId}/decisions`;
    try {
      await c.beginTransaction();
      const [operations] = await c.query<RowDataPacket[]>(
        "SELECT journey_id FROM selection_journey_operations WHERE actor_id=? AND route=? AND idempotency_key=? LIMIT 1",
        [i.actorId, route, i.idempotencyKey],
      );
      if (operations[0]) {
        await c.commit();
        return (await this.read(this.pool, i.journeyId, i.organizationId, i.workspaceId, i.now))!;
      }
      const [rows] = await c.query<RowDataPacket[]>(
          "SELECT j.*,t.status task_status,t.available_result_count,t.last_error_code FROM selection_journeys " +
            "j JOIN collection_tasks t ON t.id=j.task_id AND t.organization_id=j.organization_id " +
            "AND t.workspace_id=j.workspace_id WHERE j.id=? AND j.organization_id=? AND j.workspace_id=? " +
            "LIMIT 1 FOR UPDATE",
          [i.journeyId, i.organizationId, i.workspaceId],
        ),
        journey = rows[0];
      if (!journey)
        throw new SelectionJourneyError(
          "selection_journey_not_found",
          404,
          "返回真实选品入口重新创建任务。",
        );
      if (journey.state === "decided")
        throw new SelectionJourneyError(
          "selection_decision_exists",
          409,
          "该真实选品旅程已经完成决策。",
        );
      if (journey.state !== "blocked" && !terminal.has(String(journey.task_status)))
        throw new SelectionJourneyError(
          "selection_result_pending",
          409,
          "真实任务仍在处理；保持页面打开并等待结果、空结果或明确受阻状态。",
        );
      const hasResult = Number(journey.available_result_count) > 0;
      if ((!hasResult || journey.state === "blocked") && i.action === "adopt")
        throw new SelectionJourneyError(
          "selection_adopt_without_evidence",
          409,
          "没有可验证结果时不能采纳；请选择继续观察或驳回。",
        );
      const [signals] = await c.query<RowDataPacket[]>(
          "SELECT s.id,s.topic_id,s.title,s.provider_id,s.raw_evidence_id,s.observed_at," +
            "t.market FROM collection_task_evidence_links l JOIN collection_tasks link_task ON link_task.id=l.collection_task_id " +
            "JOIN raw_evidence e ON e.id=l.raw_evidence_id " +
            "JOIN normalized_records n ON n.id=l.normalized_record_id LEFT JOIN trend_signals s ON " +
            "s.normalized_record_id=n.id LEFT JOIN trend_topics t ON t.id=s.topic_id WHERE l.collection_task_id=? " +
            "AND link_task.organization_id=? AND link_task.workspace_id=? AND l.raw_evidence_id=? ORDER BY l.created_at,e.captured_at," +
            "s.observed_at LIMIT 1",
          [journey.task_id, i.organizationId, i.workspaceId, i.selectedRawEvidenceId],
        ),
        signal = signals[0];
      if (i.action === "adopt" && !signal)
        throw new SelectionJourneyError(
          "selection_candidate_not_found",
          409,
          "所选候选不属于当前旅程，请刷新候选结果后重试。",
        );
      if (i.action === "adopt" && signal && !signal.topic_id)
        throw new SelectionJourneyError(
          "selection_candidate_topic_pending",
          409,
          "所选候选尚未形成可用主题，请选择其他候选或继续观察。",
        );
      let opportunityId: string | null = null;
      if (i.action === "adopt" && signal?.topic_id) {
        const [existing] = await c.query<RowDataPacket[]>(
          "SELECT o.id,o.decision_status,o.version,o.recommendation_status,o.overall_score," +
            "o.score_rule_version,o.coverage_status,o.trend_score,o.competition_score,o.profit_status," +
            opportunitySelectionProjectionSql +
            " FROM opportunities o WHERE o.organization_id=? AND o.workspace_id=? " +
            "AND o.source_type='trend_topic' AND o.source_ref_id=? LIMIT 1 FOR UPDATE",
          [i.organizationId, i.workspaceId, signal.topic_id],
        );
        const opportunity = existing[0];
        if (
          !opportunity ||
          evaluateOpportunitySelection(opportunity).selection_stage !== "recommended"
        )
          throw new SelectionJourneyError(
            "opportunity_adopt_evidence_insufficient",
            409,
            "采纳须与机会详情一致：待决策机会命中有效规则与来源门槛，且评分、市场、竞争、成本、风险五项质量门全部通过。请在机会列表补齐评估后刷新，或继续观察、驳回。",
          );
        opportunityId = String(opportunity.id);
        const decisionId = randomUUID(),
          status =
            i.action === "adopt" ? "adopted" : i.action === "observe" ? "observing" : "rejected",
          version = Number(opportunity.version) + 1;
        await c.query(
          "INSERT INTO opportunity_decisions (id,opportunity_id," +
            "action,reason,previous_status,resulting_status,opportunity_version,actor_id," +
            "request_id,trace_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [
            decisionId,
            opportunityId,
            i.action,
            i.reason,
            opportunity.decision_status,
            status,
            version,
            i.actorId,
            i.requestId,
            i.traceId,
            i.now,
          ],
        );
        await c.query(
          "UPDATE opportunities SET decision_status=?," +
            "lifecycle_entered_at=IF(lifecycle_status<>?,?,lifecycle_entered_at)," +
            "lifecycle_status=?,version=?,updated_at=? WHERE id=? AND organization_id=? AND workspace_id=?",
          [
            status,
            status,
            i.now,
            status,
            version,
            i.now,
            opportunityId,
            i.organizationId,
            i.workspaceId,
          ],
        );
        await appendOpportunityEvent(c, {
          id: randomUUID(),
          organizationId: i.organizationId,
          workspaceId: i.workspaceId,
          eventType: "opportunity.decision.changed",
          resourceType: "opportunity",
          resourceId: opportunityId,
          actorType: "user",
          actorId: i.actorId,
          requestId: i.requestId,
          traceId: i.traceId,
          payloadJson: JSON.stringify({
            action: i.action,
            selection_journey_id: i.journeyId,
            selected_raw_evidence_id: i.selectedRawEvidenceId,
          }),
          occurredAt: i.now,
        });
      }
      const decisionId = randomUUID();
      await c.query(
        "INSERT INTO selection_journey_decisions (id,journey_id," +
          "opportunity_id,selected_raw_evidence_id,action,reason,actor_id,request_id,trace_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        [
          decisionId,
          i.journeyId,
          opportunityId,
          i.selectedRawEvidenceId,
          i.action,
          i.reason,
          i.actorId,
          i.requestId,
          i.traceId,
          i.now,
        ],
      );
      const verificationTaskId = randomUUID(),
        verificationDueAt = new Date(i.now.getTime() + 48 * 60 * 60 * 1000);
      const [createdVerification] = await c.query<any>(
        "INSERT IGNORE INTO tasks (id,organization_id,workspace_id,title,description," +
          "status,priority,assignee_id,source_type,source_ref_id,collection_task_id," +
          "due_at,completed_at,created_by,version,created_at,updated_at) VALUES (?," +
          "?,?,?,?,'todo','high',?,'selection_verification',?,?,?,NULL,?,1,?,?)",
        [
          verificationTaskId,
          i.organizationId,
          i.workspaceId,
          `验证选品决策 · ${i.action}`,
          `复核选品旅程 ${i.journeyId} 的证据、利润与风险；原决策原因：${i.reason}`.slice(0, 5000),
          i.actorId,
          i.journeyId,
          journey.task_id,
          verificationDueAt,
          i.actorId,
          i.now,
          i.now,
        ],
      );
      if (createdVerification.affectedRows === 1)
        await c.query(
          "INSERT INTO task_events (id,task_id,event_type," +
            "actor_id,payload_json,request_id,trace_id,created_at) VALUES (?,?,?," +
            "?,?,?,?,?)",
          [
            randomUUID(),
            verificationTaskId,
            "task.created",
            i.actorId,
            JSON.stringify({
              source_type: "selection_verification",
              selection_journey_id: i.journeyId,
              opportunity_id: opportunityId,
              collection_task_id: journey.task_id,
            }),
            i.requestId,
            i.traceId,
            i.now,
          ],
        );
      await c.query(
        "UPDATE selection_journeys SET state='decided',opportunity_id=?,decided_at=?,version=version+1,updated_at=? WHERE id=?",
        [opportunityId, i.now, i.now, i.journeyId],
      );
      await this.event(
        c,
        { ...i, journeyId: i.journeyId },
        "selection.journey.decided",
        {
          action: i.action,
          opportunity_id: opportunityId,
          has_result: hasResult,
          selected_raw_evidence_id: i.selectedRawEvidenceId,
        },
        i.now,
      );
      await c.query(
        "INSERT INTO selection_journey_operations (id,actor_id,route,idempotency_key,journey_id,created_at) VALUES (?,?,?,?,?,?)",
        [randomUUID(), i.actorId, route, i.idempotencyKey, i.journeyId, i.now],
      );
      await c.commit();
      return (await this.read(this.pool, i.journeyId, i.organizationId, i.workspaceId, i.now))!;
    } catch (error) {
      await c.rollback();
      if (error instanceof SelectionJourneyError) throw error;
      if ((error as { code?: string }).code === "ER_DUP_ENTRY")
        throw new SelectionJourneyError("selection_decision_conflict", 409, "刷新旅程状态后重试。");
      throw error;
    } finally {
      c.release();
    }
  }
  private async read(
    db: Pool | PoolConnection,
    id: string,
    organizationId: string,
    workspaceId: string,
    now: Date,
  ): Promise<SelectionJourneyResult | null> {
    const [journeys, results, decisions, events, verificationTasks] = await Promise.all([
      db.query<RowDataPacket[]>(
        "SELECT j.*,p.owner_label,(SELECT e.payload_json FROM selection_journey_events e " +
          "WHERE e.journey_id=j.id " +
          "AND e.event_type='selection.journey.blocked' ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1) blocked_payload," +
          "t.status task_status,t.coverage_status,t.available_result_count," +
          "t.last_error_code,t.finished_at FROM selection_journeys j JOIN providers p ON p.id=j.provider_id " +
          "JOIN collection_tasks t ON t.id=j.task_id AND t.organization_id=j.organization_id AND " +
          "t.workspace_id=j.workspace_id WHERE j.id=? AND j.organization_id=? AND j.workspace_id=? " +
          "LIMIT 1",
        [id, organizationId, workspaceId],
      ),
      db.query<RowDataPacket[]>(
        "SELECT e.id raw_evidence_id,e.canonical_url,e.captured_at,n.payload_json," +
          "s.title,s.publisher,s.canonical_url signal_url,s.observed_at,s.topic_id," +
          "o.id opportunity_id,o.decision_status,o.recommendation_status,o.overall_score," +
          "o.score_rule_version,o.coverage_status,o.trend_score,o.competition_score,o.profit_status," +
          opportunitySelectionProjectionSql +
          " FROM selection_journeys " +
          "j JOIN collection_tasks link_task ON link_task.id=j.task_id AND link_task.organization_id=j.organization_id " +
          "AND link_task.workspace_id=j.workspace_id JOIN collection_task_evidence_links l ON l.collection_task_id=link_task.id " +
          "JOIN raw_evidence e ON e.id=l.raw_evidence_id JOIN " +
          "normalized_records n ON n.id=l.normalized_record_id LEFT JOIN trend_signals s ON s.normalized_record_id=n.id " +
          "LEFT JOIN opportunities o ON o.organization_id=j.organization_id AND o.workspace_id=j.workspace_id " +
          "AND o.source_type='trend_topic' AND o.source_ref_id=s.topic_id " +
          "WHERE j.id=? AND j.organization_id=? AND j.workspace_id=? ORDER BY l.created_at," +
          "e.captured_at,e.id LIMIT 20",
        [id, organizationId, workspaceId],
      ),
      db.query<RowDataPacket[]>(
        "SELECT d.action,d.reason,d.selected_raw_evidence_id,d.actor_id,d.created_at FROM selection_journey_decisions d " +
          "JOIN selection_journeys j ON j.id=d.journey_id WHERE d.journey_id=? " +
          "AND j.organization_id=? AND j.workspace_id=? LIMIT 1",
        [id, organizationId, workspaceId],
      ),
      db.query<RowDataPacket[]>(
        "SELECT event_type,to_status,occurred_at FROM selection_journeys j JOIN collection_task_events " +
          "e ON e.task_id=j.task_id WHERE j.id=? AND j.organization_id=? AND j.workspace_id=? ORDER " +
          "BY e.occurred_at,e.id",
        [id, organizationId, workspaceId],
      ),
      db.query<RowDataPacket[]>(
        "SELECT id FROM tasks WHERE organization_id=? AND workspace_id=? AND source_type='selection_verification' " +
          "AND source_ref_id=? AND deleted_at IS NULL LIMIT 1",
        [organizationId, workspaceId, id],
      ),
    ]);
    const row = journeys[0][0];
    if (!row) return null;
    const candidates = results[0].map((evidence) => {
        const payload = json(evidence.payload_json) ?? {};
        return {
          raw_evidence_id: String(evidence.raw_evidence_id),
          title: evidence.title ?? payload.title ?? null,
          publisher: evidence.publisher ?? payload.publisher ?? null,
          canonical_url: String(evidence.signal_url ?? evidence.canonical_url),
          observed_at: iso(evidence.observed_at ?? evidence.captured_at)!,
          topic_id: evidence.topic_id == null ? null : String(evidence.topic_id),
          opportunity_id: evidence.opportunity_id == null ? null : String(evidence.opportunity_id),
          ...evaluateOpportunitySelection(evidence),
        };
      }),
      decision = decisions[0][0],
      taskFailedOrBlocked =
        String(row.task_status).startsWith("blocked_") ||
        ["permission_denied", "failed_terminal", "dead_letter"].includes(String(row.task_status)),
      derived = state(
        { status: row.task_status, journey_state: row.state },
        candidates.length > 0,
        Boolean(decision),
      ),
      terminalAt =
        json(row.blocked_payload ?? null)?.blocked_at ??
        (row.state === "blocked"
          ? row.updated_at
          : (row.finished_at ?? results[0][0]?.captured_at ?? null)),
      end = decision?.created_at ?? terminalAt ?? now,
      elapsed = Math.max(0, new Date(end).getTime() - new Date(row.created_at).getTime());
    const taskEvents = events[0],
      first = (statuses: string[]) =>
        taskEvents.find((event) => statuses.includes(String(event.to_status)))?.occurred_at ?? null;
    const queuedAt = iso(row.created_at),
      collectingAt = iso(first(["leased", "running"])),
      parsingAt = iso(first(["parsing", "validating", "persisted"])),
      decisionAt = iso(decision?.created_at ?? terminalAt);
    const blockedReason =
      row.blocked_payload || taskFailedOrBlocked || derived === "blocked" || derived === "failed"
        ? (json(row.blocked_payload ?? null)?.reason ??
          row.last_error_code ??
          (row.state === "blocked" ? "selection_deadline_exceeded" : String(row.task_status)))
        : null;
    const nextStep =
      blockedReason === "blocked_login"
        ? "打开浏览器档案续期任务，续期成功后自动重放。"
        : blockedReason === "blocked_captcha"
          ? "由采集运营处理验证码并安全重放。"
          : blockedReason === "blocked_robots"
            ? "由合规负责人复核 robots 与平台条款，未获准前保持暂停。"
            : blockedReason === "selection_deadline_exceeded"
              ? "由采集负责人检查队列、租约和来源状态，再决定重放或取消。"
              : blockedReason
                ? "由来源负责人查看失败根因并选择安全重放。"
                : null;
    return {
      id: String(row.id),
      organization_id: String(row.organization_id),
      workspace_id: String(row.workspace_id),
      input_kind: row.input_kind,
      input_value: String(row.input_value),
      provider_code: String(row.provider_code),
      task_id: String(row.task_id),
      task_status: String(row.task_status),
      state: derived,
      coverage_status: row.coverage_status ?? null,
      available_result_count: Number(row.available_result_count),
      results: candidates,
      first_result: candidates[0] ?? null,
      blocked_reason: blockedReason,
      blocked_owner: blockedReason ? String(row.owner_label) : null,
      blocked_next_step: nextStep,
      timeline: [
        { stage: "queued", status: "completed", occurred_at: queuedAt },
        {
          stage: "collecting",
          status:
            (taskFailedOrBlocked || derived === "blocked") && !collectingAt
              ? "blocked"
              : collectingAt
                ? "completed"
                : derived === "accepted"
                  ? "waiting"
                  : "active",
          occurred_at: collectingAt,
        },
        {
          stage: "parsing",
          status:
            (taskFailedOrBlocked || derived === "blocked") && Boolean(collectingAt) && !parsingAt
              ? "blocked"
              : parsingAt
                ? "completed"
                : collectingAt
                  ? "active"
                  : "waiting",
          occurred_at: parsingAt,
        },
        {
          stage: "decision",
          status: decision
            ? "completed"
            : derived === "blocked" || derived === "failed"
              ? "blocked"
              : terminalAt
                ? "active"
                : "waiting",
          occurred_at: decisionAt,
        },
      ],
      decision: decision
        ? {
            action: decision.action,
            reason: String(decision.reason),
            selected_raw_evidence_id:
              decision.selected_raw_evidence_id == null
                ? null
                : String(decision.selected_raw_evidence_id),
            actor_id: String(decision.actor_id),
            created_at: iso(decision.created_at)!,
          }
        : null,
      opportunity_id: row.opportunity_id == null ? null : String(row.opportunity_id),
      verification_task_id: verificationTasks[0][0]?.id ? String(verificationTasks[0][0].id) : null,
      accepted_at: queuedAt!,
      terminal_at: iso(terminalAt),
      decided_at: iso(decision?.created_at ?? row.decided_at),
      elapsed_ms: elapsed,
      deadline_ms: 180000,
      within_deadline: new Date(end).getTime() <= new Date(row.deadline_at).getTime(),
      request_id: String(row.request_id),
      trace_id: String(row.trace_id),
    };
  }
  private async event(
    c: PoolConnection,
    i: {
      journeyId: string;
      organizationId: string;
      workspaceId: string;
      actorId: string;
      requestId: string;
      traceId: string;
    },
    eventType: string,
    payload: unknown,
    now: Date,
  ) {
    const id = randomUUID();
    await c.query(
      "INSERT INTO selection_journey_events (id,journey_id," +
        "event_type,actor_type,actor_id,request_id,trace_id,payload_json,occurred_at) VALUES " +
        "(?,?,?,'user',?,?,?,?,?)",
      [id, i.journeyId, eventType, i.actorId, i.requestId, i.traceId, JSON.stringify(payload), now],
    );
    await c.query(
      "INSERT INTO selection_journey_outbox (id,journey_id," +
        "event_type,payload_json,status,attempt_count,available_at,request_id,trace_id," +
        "created_at,updated_at) VALUES (?,?,?,?,'queued',0,?,?,?,?,?)",
      [id, i.journeyId, eventType, JSON.stringify(payload), now, i.requestId, i.traceId, now, now],
    );
  }
}
