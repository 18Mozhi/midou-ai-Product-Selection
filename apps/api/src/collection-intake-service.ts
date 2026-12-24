import { createHash } from "node:crypto";
import type { Pool, PoolConnection, RowDataPacket, ResultSetHeader } from "mysql2/promise";
import {
  appendPlatformAudit,
  collectionTaskScope,
  COLLECTION_CLAIM_PAUSE_FILE,
  withCollectionClaimFence,
} from "@scoutops/database";
import { disableCollectionIntake, type IntakeOperation } from "./collection-intake-control.js";
import { ApiError } from "./api-foundation.js";

type ResumeReceipt = {
  operation_id: string;
  previous_schedules: Array<{ id: string; account_id: string }>;
  previous_rules: Array<{ id: string; account_id: string; paused_version: number }>;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const conflict = (code: string, hint = "刷新自动采集状态后重新确认；不要重复提交。") =>
  new ApiError(409, code, "自动采集状态已变化，操作未执行。", hint);
const metadata = (v: unknown): Record<string, unknown> => {
  if (typeof v === "string") return JSON.parse(v);
  if (v && typeof v === "object") return v as Record<string, unknown>;
  throw conflict("collection_intake_receipt_invalid");
};
function resumeReceipt(v: unknown): ResumeReceipt {
  const r = metadata(v) as unknown as ResumeReceipt;
  if (
    !uuid.test(r.operation_id) ||
    !Array.isArray(r.previous_schedules) ||
    !Array.isArray(r.previous_rules) ||
    r.previous_schedules.length === 0 ||
    !r.previous_schedules.every((s) => uuid.test(s.id) && uuid.test(s.account_id)) ||
    !r.previous_rules.every(
      (s) =>
        uuid.test(s.id) &&
        uuid.test(s.account_id) &&
        Number.isSafeInteger(s.paused_version) &&
        s.paused_version > 0,
    ) ||
    new Set(r.previous_schedules.map((s) => s.id)).size !== r.previous_schedules.length ||
    new Set(r.previous_rules.map((s) => s.id)).size !== r.previous_rules.length
  )
    throw conflict("collection_intake_receipt_invalid");
  return r;
}
const latestResume = async (c: PoolConnection) => {
  // A second shutdown with no enabled schedules must not mask the first receipt.
  const [rows] = await c.query<RowDataPacket[]>(
    "SELECT id,metadata FROM platform_audit_events WHERE action='platform.collection.automatic_disabled' AND outcome='succeeded' " +
      "AND JSON_LENGTH(metadata,'$.previous_schedules')>0 ORDER BY occurred_at DESC,id DESC LIMIT 1",
  );
  if (!rows[0]) return null;
  const r = resumeReceipt(rows[0].metadata);
  if (r.operation_id !== rows[0].id) throw conflict("collection_intake_receipt_invalid");
  return r;
};

function primaryResume(resume: ResumeReceipt, accountId: string): ResumeReceipt {
  return {
    operation_id: resume.operation_id,
    previous_schedules: resume.previous_schedules.filter((row) => row.account_id === accountId),
    previous_rules: resume.previous_rules.filter((row) => row.account_id === accountId),
  };
}

export class CollectionIntakeService {
  constructor(private readonly pool: Pick<Pool, "getConnection">) {}

  async read() {
    const c = await this.pool.getConnection();
    try {
      await c.query("START TRANSACTION READ ONLY");
      const [[state]] = await c.query<RowDataPacket[]>(
        "SELECT (SELECT COUNT(*) FROM automatic_source_schedules WHERE is_enabled=1) enabled_schedules," +
          "(SELECT COUNT(*) FROM trend_monitoring_rules WHERE status='enabled') enabled_rules," +
          "(SELECT COUNT(*) FROM collection_tasks WHERE status IN ('queued','scheduled')) waiting_tasks," +
          "(SELECT GROUP_CONCAT(DISTINCT intake_scope ORDER BY intake_scope) FROM automatic_source_schedules WHERE is_enabled=1) intake_scopes",
      );
      const resume = await latestResume(c);
      const [primary] = resume
        ? await c.query<RowDataPacket[]>(
            "SELECT cut.primary_account_id FROM account_ownership_cutover cut JOIN users u ON u.id=cut.primary_account_id AND u.status='active' WHERE cut.slot='current' AND cut.contract_version=25",
          )
        : [[]];
      const selected =
        resume && primary[0] ? primaryResume(resume, String(primary[0].primary_account_id)) : null;
      return {
        automatic_enabled: Number(state!.enabled_schedules) > 0,
        intake_scope:
          Number(state!.enabled_schedules) === 0
            ? "disabled"
            : state!.intake_scopes === "all" || state!.intake_scopes === "amazon_product"
              ? state!.intake_scopes
              : "mixed",
        enabled_schedules: Number(state!.enabled_schedules),
        enabled_rules: Number(state!.enabled_rules),
        waiting_tasks: Number(state!.waiting_tasks),
        resume_operation_id: resume?.operation_id ?? null,
        restorable_schedules: resume?.previous_schedules.length ?? 0,
        restorable_rules: resume?.previous_rules.length ?? 0,
        primary_account_restore: {
          account_id: primary[0]?.primary_account_id ?? null,
          available: Boolean(selected?.previous_schedules.length),
          schedules: selected?.previous_schedules.length ?? 0,
          rules: selected?.previous_rules.length ?? 0,
          skipped_schedules:
            (resume?.previous_schedules.length ?? 0) - (selected?.previous_schedules.length ?? 0),
          skipped_rules:
            (resume?.previous_rules.length ?? 0) - (selected?.previous_rules.length ?? 0),
        },
      };
    } finally {
      await c.rollback();
      c.release();
    }
  }

  async update(
    body: {
      enabled: boolean;
      reason: string;
      resume_operation_id?: string;
      intake_scope?: "all" | "amazon_product";
      resume_account_scope?: "original" | "primary_account";
      resume_account_id?: string;
    },
    context: { actorId: string; requestId: string; traceId: string; idempotencyKey: string },
  ) {
    const scope = body.intake_scope ?? "all";
    const resumeScope = body.resume_account_scope ?? "original";
    if (
      (body.enabled && body.intake_scope === undefined) ||
      !["all", "amazon_product"].includes(scope) ||
      (!body.enabled && body.intake_scope !== undefined) ||
      !["original", "primary_account"].includes(resumeScope) ||
      (!body.enabled && body.resume_account_scope !== undefined) ||
      (resumeScope === "primary_account" &&
        (!body.enabled || !uuid.test(body.resume_account_id ?? ""))) ||
      (resumeScope !== "primary_account" && body.resume_account_id !== undefined)
    )
      throw new ApiError(
        400,
        "collection_intake_scope_invalid",
        "采集范围无效。",
        "关闭时不指定范围；开启时明确选择 Amazon 或所有来源。",
      );
    const digest = createHash("sha256")
      .update(JSON.stringify(["collection-intake", context.actorId, context.idempotencyKey]))
      .digest("hex");
    const operationId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    const input: IntakeOperation = { ...context, operationId, reason: body.reason.trim() };
    const c = await this.pool.getConnection();
    try {
      if (!body.enabled) return await disableCollectionIntake(c, input);
      return await withCollectionClaimFence(c, COLLECTION_CLAIM_PAUSE_FILE, async (paused) => {
        if (paused) throw conflict("collection_intake_maintenance_in_progress");
        await c.beginTransaction();
        try {
          const [owners] = await c.query<RowDataPacket[]>(
            "SELECT primary_account_id FROM account_ownership_cutover WHERE slot='current' AND contract_version=25 FOR UPDATE",
          );
          if (!owners[0]) throw conflict("collection_intake_account_mode_required");
          if (
            resumeScope === "primary_account" &&
            owners[0].primary_account_id !== body.resume_account_id
          )
            throw conflict(
              "collection_intake_primary_account_changed",
              "当前保留账号已变化，本次未开启。重新读取并核对账号恢复范围后再确认。",
            );
          const [previous] = await c.query<RowDataPacket[]>(
            "SELECT actor_id,action,metadata FROM platform_audit_events WHERE id=?",
            [operationId],
          );
          if (previous[0]) {
            const prior = metadata(previous[0].metadata);
            if (
              previous[0].actor_id !== input.actorId ||
              previous[0].action !== "platform.collection.automatic_enabled" ||
              prior.reason !== input.reason ||
              prior.source_operation_id !== body.resume_operation_id ||
              (prior.intake_scope ?? "all") !== scope ||
              (prior.resume_account_scope ?? "original") !== resumeScope ||
              (resumeScope === "primary_account" &&
                prior.resumed_account_id !== owners[0].primary_account_id)
            )
              throw conflict("collection_intake_idempotency_conflict");
            await c.commit();
            return { ...prior, replayed: true };
          }
          const originalResume = await latestResume(c);
          if (!originalResume || originalResume.operation_id !== body.resume_operation_id)
            throw conflict("collection_intake_resume_receipt_changed");
          const resume =
            resumeScope === "primary_account"
              ? primaryResume(originalResume, String(owners[0].primary_account_id))
              : originalResume;
          if (!resume.previous_schedules.length)
            throw conflict(
              "collection_intake_primary_schedule_missing",
              "原恢复清单没有当前保留账号的调度，本次未开启；不会新建、转移或恢复其他账号的配置。",
            );
          const [actors] = await c.query<RowDataPacket[]>(
            "SELECT id FROM users WHERE id=? AND status='active'",
            [input.actorId],
          );
          if (!actors[0]) throw conflict("collection_intake_actor_inactive");
          let amazonMarkets: string[] = [];
          let matchingAmazonRules = 0;
          if (scope === "amazon_product") {
            if ((await collectionTaskScope(c)) !== "account")
              throw conflict(
                "collection_intake_amazon_account_mode_required",
                "仅支持已完成账号模式迁移的运行端；不会以旧工作区规则启动。",
              );
            if (!resume.previous_rules.length)
              throw conflict(
                "collection_intake_amazon_rules_required",
                "Amazon 自动搜索需要原有非空关键词规则；不会编造搜索词。",
              );
            const [[enabled]] = await c.query<RowDataPacket[]>(
              "SELECT COUNT(*) n FROM automatic_source_schedules WHERE is_enabled=1",
            );
            const [[pending]] = await c.query<RowDataPacket[]>(
              "SELECT COUNT(*) n FROM collection_tasks WHERE status IN ('scheduled','queued','leased','running','parsing','validating','persisted','retry_scheduled','rate_limited')",
            );
            if (!enabled || !pending || Number(enabled.n) !== 0 || Number(pending.n) !== 0)
              throw conflict(
                "collection_intake_amazon_requires_idle",
                "先等待现有任务自然结束并核对关闭状态；不会取消或重放历史任务。",
              );
            const [providers] = await c.query<RowDataPacket[]>(
              "SELECT p.id,p.markets_json FROM providers p LEFT JOIN provider_runtime_circuits circuit ON circuit.provider_id=p.id WHERE p.code='amazon_product' AND p.status='enabled' AND p.terms_review_status='approved' AND CHAR_LENGTH(p.terms_version)>0 AND (p.terms_permanent=1 OR p.terms_expires_at>NOW(3)) AND COALESCE(circuit.state,'closed')='closed' LOCK IN SHARE MODE",
            );
            if (providers.length !== 1)
              throw conflict(
                "collection_intake_amazon_source_not_ready",
                "先完成 Amazon 来源验证及原审计恢复；本操作不会解除熔断。",
              );
            const markets =
              typeof providers[0]!.markets_json === "string"
                ? JSON.parse(providers[0]!.markets_json)
                : providers[0]!.markets_json;
            if (!Array.isArray(markets)) throw conflict("collection_intake_amazon_market_invalid");
            amazonMarkets = markets.map((value) => String(value).toUpperCase());
          }
          const schedules = resume.previous_schedules;
          for (const s of schedules) {
            const [rows] = await c.query<RowDataPacket[]>(
              "SELECT s.id FROM automatic_source_schedules s JOIN users u ON u.id=s.account_id AND u.status='active' WHERE s.id=? AND s.account_id=? AND s.is_enabled=0 FOR UPDATE",
              [s.id, s.account_id],
            );
            if (!rows[0])
              throw conflict(
                "collection_intake_schedule_changed",
                "原恢复清单中的调度已变化或所属账号已停用，本次未开启。请核对恢复范围；刷新或反复提交不会恢复停用账号。",
              );
          }
          for (const r of resume.previous_rules) {
            const [rows] = await c.query<RowDataPacket[]>(
              "SELECT r.id,r.market FROM trend_monitoring_rules r JOIN users u ON u.id=r.account_id AND u.status='active' WHERE r.id=? AND r.account_id=? AND r.status='paused' AND r.version=?" +
                (scope === "amazon_product"
                  ? " AND JSON_TYPE(r.include_keywords_json)='ARRAY' AND JSON_LENGTH(r.include_keywords_json)>0"
                  : "") +
                " FOR UPDATE",
              [r.id, r.account_id, r.paused_version],
            );
            if (!rows[0])
              throw conflict(
                "collection_intake_rule_changed",
                "原规则的账号、暂停版本或关键词条件已变化，本次未开启。请核对原规则；不会覆盖编辑结果或重新启用停用账号。",
              );
            if (scope === "amazon_product") {
              const market = String(rows[0].market).toUpperCase();
              if (
                market === "GLOBAL" ||
                amazonMarkets.includes("GLOBAL") ||
                amazonMarkets.includes(market)
              )
                matchingAmazonRules++;
            }
          }
          if (scope === "amazon_product" && matchingAmazonRules === 0)
            throw conflict(
              "collection_intake_amazon_rules_required",
              "原有关键词规则的市场与 Amazon 不匹配；不会编造规则或搜索词。",
            );
          const now = new Date();
          for (const s of schedules) {
            const [changed] = await c.query<ResultSetHeader>(
              "UPDATE automatic_source_schedules SET is_enabled=1,intake_scope=?,updated_at=? WHERE id=? AND account_id=? AND is_enabled=0",
              [scope, now, s.id, s.account_id],
            );
            if (changed.affectedRows !== 1) throw conflict("collection_intake_schedule_changed");
          }
          for (const r of resume.previous_rules) {
            const [changed] = await c.query<ResultSetHeader>(
              "UPDATE trend_monitoring_rules SET status='enabled',version=version+1,updated_at=? WHERE id=? AND account_id=? AND status='paused' AND version=?",
              [now, r.id, r.account_id, r.paused_version],
            );
            if (changed.affectedRows !== 1) throw conflict("collection_intake_rule_changed");
          }
          const result = {
            operation_id: operationId,
            automatic_enabled: true,
            intake_scope: scope,
            resume_account_scope: resumeScope,
            resumed_account_id:
              resumeScope === "primary_account" ? owners[0].primary_account_id : null,
            skipped_schedules: originalResume.previous_schedules.length - schedules.length,
            skipped_rules: originalResume.previous_rules.length - resume.previous_rules.length,
            enabled_schedules: schedules.length,
            resumed_rules: resume.previous_rules.length,
            source_operation_id: resume.operation_id,
            reason: input.reason,
            replayed_tasks: 0,
            recovered_sources: 0,
          };
          await appendPlatformAudit(
            c,
            "INSERT INTO platform_audit_events(id,organization_id,workspace_id,actor_id,action,resource_type,resource_id,outcome,request_id,trace_id,metadata,occurred_at,schema_version) VALUES(?,NULL,NULL,?,'platform.collection.automatic_enabled','collection_intake',?,'succeeded',?,?,?,?,1)",
            [
              operationId,
              input.actorId,
              operationId,
              input.requestId,
              input.traceId,
              JSON.stringify(result),
              now,
            ],
          );
          await c.commit();
          return result;
        } catch (e) {
          await c.rollback();
          throw e;
        }
      });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (e instanceof Error && e.message.startsWith("collection_intake_"))
        throw conflict(e.message);
      throw e;
    } finally {
      c.release();
    }
  }
}
