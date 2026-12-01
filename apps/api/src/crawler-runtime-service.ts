import { randomUUID } from "node:crypto";
import { createLeaseToken, hashLeaseToken } from "@scoutops/playwright-crawler";

export type CrawlerRuntimeStatus =
  "running" | "succeeded" | "succeeded_empty" | "blocked" | "failed" | "timed_out" | "cancelled";
export interface CrawlerRunSummary {
  id: string;
  organization_id?: string;
  workspace_id?: string;
  account_id?: string;
  provider_id: string;
  crawler_profile_id: string;
  status: CrawlerRuntimeStatus;
  page_count: number;
  item_count: number;
  detail_count: number;
  duration_ms: number | null;
  error_code: string | null;
  request_id: string;
  trace_id: string;
  started_at: string;
  finished_at: string | null;
}
export interface CrawlerProfileRuntime {
  id: string;
  code: string;
  name: string;
  provider_id: string;
  provider_name: string;
  status: string;
  target_domain: string;
  credential_expires_at: string | null;
  login_status: "valid" | "expired" | "unknown";
  last_failure: null | { status: string; error_code: string | null; occurred_at: string };
  lease: null | {
    run_id: string;
    lease_owner: string;
    leased_at: string;
    heartbeat_at: string;
    expires_at: string;
  };
}
export interface CrawlerRuntimeSnapshot {
  profiles: CrawlerProfileRuntime[];
  runs: CrawlerRunSummary[];
  run_metrics: {
    total: number;
    abnormal: number;
    duplicate_risk: number;
  };
  pagination: {
    page: number;
    page_size: number;
    total: number;
    total_pages: number;
  };
  filters: {
    status: CrawlerRuntimeStatus | null;
    query: string | null;
  };
  observed_at: string;
}
export interface CrawlerRuntimeQuery {
  page: number;
  pageSize: number;
  status: CrawlerRuntimeStatus | null;
  query: string | null;
}
export interface BrowserCollectionAssignment {
  job: {
    id: string;
    collection_task_id: string;
    collection_subquery_id: string;
    provider_id: string;
    provider_code: string;
    execution_request: Record<string, unknown>;
  };
  run: CrawlerRunSummary;
  profile: { id: string; locale: string; timezone: string };
  credential: {
    asset_id: string;
    asset_version: number;
    kind: "browser_profile" | "cookie_bundle";
    key_version: string;
    ciphertext_base64: string;
    nonce_base64: string;
    auth_tag_base64: string;
  };
}
export interface RuntimeContext {
  actorId: string;
  requestId: string;
  traceId: string;
}
export interface CrawlerCompletionSpoolStatus {
  pendingCount: number;
  pendingBytes: number;
  quarantinedCount: number;
  quarantinedBytes: number;
  oldestPendingAt: Date | null;
  retentionDays: number;
  maxBytes: number;
  minimumFreeDiskMb: number;
  freeDiskMb: number;
}
export type CrawlerAcquireScope =
  | { organizationId: string; workspaceId: string; accountId?: never; automaticTaskId?: never }
  | { accountId: string; automaticTaskId?: string; organizationId?: never; workspaceId?: never };
export type AcquireInput = RuntimeContext &
  CrawlerAcquireScope & {
    profileId: string;
    leaseOwner: string;
    idempotencyKey: string;
    leaseSeconds: number;
  };
export interface CrawlerRuntimeRepository {
  list(
    input: CrawlerRuntimeQuery,
  ): Promise<Omit<CrawlerRuntimeSnapshot, "observed_at" | "filters">>;
  acquire(
    input: AcquireInput & {
      runId: string;
      leaseId: string;
      leaseTokenHash: string;
      now: Date;
      expiresAt: Date;
    },
  ): Promise<{ run: CrawlerRunSummary; replayed: boolean }>;
  heartbeat(input: {
    runId: string;
    profileId: string;
    leaseTokenHash: string;
    actorId: string;
    requestId: string;
    traceId: string;
    now: Date;
    expiresAt: Date;
  }): Promise<void>;
  finish(input: {
    runId: string;
    profileId: string;
    leaseTokenHash: string;
    actorId: string;
    requestId: string;
    traceId: string;
    now: Date;
    status: Exclude<CrawlerRuntimeStatus, "running">;
    pageCount: number;
    itemCount: number;
    detailCount: number;
    durationMs: number;
    errorCode: string | null;
  }): Promise<void>;
  recoverExpired(
    input: RuntimeContext & { now: Date; idempotencyKey: string },
  ): Promise<{ recovered: number }>;
  acquireJob(
    input: RuntimeContext & {
      leaseOwner: string;
      leaseSeconds: number;
      runId: string;
      leaseId: string;
      leaseTokenHash: string;
      completionSpool: CrawlerCompletionSpoolStatus;
      now: Date;
      expiresAt: Date;
    },
  ): Promise<BrowserCollectionAssignment | null>;
  heartbeatJob(
    input: RuntimeContext & {
      jobId: string;
      runId: string;
      profileId: string;
      leaseTokenHash: string;
      now: Date;
      expiresAt: Date;
    },
  ): Promise<void>;
  finishJob(
    input: RuntimeContext & {
      jobId: string;
      runId: string;
      profileId: string;
      leaseTokenHash: string;
      now: Date;
      status: Exclude<CrawlerRuntimeStatus, "running">;
      pageCount: number;
      itemCount: number;
      detailCount: number;
      durationMs: number;
      errorCode: string | null;
      result: Record<string, unknown>;
    },
  ): Promise<void>;
}
export class CrawlerRuntimeError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    readonly actionHint: string,
  ) {
    super(code);
    this.name = "CrawlerRuntimeError";
  }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const runtimeStatuses = new Set<CrawlerRuntimeStatus>([
  "running",
  "succeeded",
  "succeeded_empty",
  "blocked",
  "failed",
  "timed_out",
  "cancelled",
]);
const spoolInteger = (value: unknown, minimum: number, maximum: number) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
};
function completionSpool(value: unknown): CrawlerCompletionSpoolStatus {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {},
    record = source as Record<string, unknown>,
    pendingCount = spoolInteger(record.pending_count, 0, 4_294_967_295),
    pendingBytes = spoolInteger(record.pending_bytes, 0, 1_099_511_627_776),
    quarantinedCount = spoolInteger(record.quarantined_count, 0, 4_294_967_295),
    quarantinedBytes = spoolInteger(record.quarantined_bytes, 0, 1_099_511_627_776),
    retentionDays = spoolInteger(record.retention_days, 1, 3650),
    maxBytes = spoolInteger(record.max_bytes, 1_048_576, 1_099_511_627_776),
    minimumFreeDiskMb = spoolInteger(record.minimum_free_disk_mb, 128, 1_048_576),
    freeDiskMb = spoolInteger(record.free_disk_mb, 0, 4_294_967_295),
    oldestPendingAt =
      record.oldest_pending_at == null ? null : new Date(String(record.oldest_pending_at)),
    allowed = new Set([
      "pending_count",
      "pending_bytes",
      "quarantined_count",
      "quarantined_bytes",
      "oldest_pending_at",
      "retention_days",
      "max_bytes",
      "minimum_free_disk_mb",
      "free_disk_mb",
    ]);
  if (
    Object.keys(record).some((key) => !allowed.has(key)) ||
    [
      pendingCount,
      pendingBytes,
      quarantinedCount,
      quarantinedBytes,
      retentionDays,
      maxBytes,
      minimumFreeDiskMb,
      freeDiskMb,
    ].some((item) => item === null) ||
    (oldestPendingAt !== null && !Number.isFinite(oldestPendingAt.getTime()))
  )
    throw new CrawlerRuntimeError(
      "crawler_completion_spool_invalid",
      400,
      "按受限完成回执目录合同提交计数、容量、保留期和磁盘水位。",
    );
  return {
    pendingCount: pendingCount!,
    pendingBytes: pendingBytes!,
    quarantinedCount: quarantinedCount!,
    quarantinedBytes: quarantinedBytes!,
    oldestPendingAt,
    retentionDays: retentionDays!,
    maxBytes: maxBytes!,
    minimumFreeDiskMb: minimumFreeDiskMb!,
    freeDiskMb: freeDiskMb!,
  };
}
export class CrawlerRuntimeService {
  constructor(
    private readonly repository: CrawlerRuntimeRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly pageSize = 25,
  ) {}
  async list(input: Record<string, unknown> = {}): Promise<CrawlerRuntimeSnapshot> {
    const pageValue = String(input.page ?? "1").trim(),
      statusValue = String(input.status ?? "all").trim(),
      queryValue = String(input.q ?? "").trim();
    if (!/^\d{1,6}$/.test(pageValue) || Number(pageValue) < 1)
      throw new CrawlerRuntimeError(
        "crawler_runtime_page_invalid",
        400,
        "提交有效的运行记录页码。",
      );
    if (statusValue !== "all" && !runtimeStatuses.has(statusValue as CrawlerRuntimeStatus))
      throw new CrawlerRuntimeError(
        "crawler_runtime_status_invalid",
        400,
        "选择页面提供的运行状态后重试。",
      );
    if (queryValue.length > 160 || /[\u0000-\u001f\u007f]/.test(queryValue))
      throw new CrawlerRuntimeError(
        "crawler_runtime_query_invalid",
        400,
        "搜索内容应为不超过 160 个字符的运行标识、错误码或链路标识。",
      );
    const query = {
      page: Number(pageValue),
      pageSize: this.pageSize,
      status: statusValue === "all" ? null : (statusValue as CrawlerRuntimeStatus),
      query: queryValue || null,
    };
    let result: Awaited<ReturnType<CrawlerRuntimeRepository["list"]>>;
    try {
      result = await this.repository.list(query);
    } catch (error) {
      if (error instanceof CrawlerRuntimeError) throw error;
      throw new CrawlerRuntimeError(
        "crawler_runtime_dependency_unavailable",
        503,
        "数据库或采集运行依赖暂不可用，请稍后重试。",
      );
    }
    return {
      ...result,
      filters: { status: query.status, query: query.query },
      observed_at: this.now().toISOString(),
    };
  }
  async acquire(input: AcquireInput) {
    if (
      (input.accountId !== undefined
        ? !uuid.test(input.accountId) ||
          (input.automaticTaskId !== undefined && !uuid.test(input.automaticTaskId)) ||
          input.leaseOwner !== "amazon-public-health"
        : !uuid.test(input.organizationId) || !uuid.test(input.workspaceId)) ||
      !uuid.test(input.profileId)
    )
      throw new CrawlerRuntimeError("crawler_scope_invalid", 400, "刷新组织、工作区与档案后重试。");
    if (!/^[A-Za-z0-9._:-]{2,160}$/.test(input.leaseOwner))
      throw new CrawlerRuntimeError(
        "crawler_lease_owner_invalid",
        400,
        "使用稳定的 Crawler 实例标识。",
      );
    if (
      !Number.isInteger(input.leaseSeconds) ||
      input.leaseSeconds < 30 ||
      input.leaseSeconds > 600
    )
      throw new CrawlerRuntimeError("crawler_lease_ttl_invalid", 400, "租约时长应为 30–600 秒。");
    const now = this.now(),
      lease = createLeaseToken(),
      result = await this.repository.acquire({
        ...input,
        runId: randomUUID(),
        leaseId: lease.id,
        leaseTokenHash: hashLeaseToken(lease.token),
        now,
        expiresAt: new Date(now.getTime() + input.leaseSeconds * 1000),
      });
    return { ...result, lease_token: result.replayed ? null : lease.token };
  }
  async heartbeat(
    input: {
      runId: string;
      profileId: string;
      leaseToken: string;
      leaseSeconds: number;
    } & RuntimeContext,
  ) {
    if (
      !uuid.test(input.runId) ||
      !uuid.test(input.profileId) ||
      typeof input.leaseToken !== "string" ||
      input.leaseToken.length < 32 ||
      !Number.isInteger(input.leaseSeconds) ||
      input.leaseSeconds < 30 ||
      input.leaseSeconds > 600
    )
      throw new CrawlerRuntimeError(
        "crawler_heartbeat_invalid",
        400,
        "使用当前运行的有效租约并保持 30–600 秒心跳时长。",
      );
    const now = this.now();
    await this.repository.heartbeat({
      ...input,
      leaseTokenHash: hashLeaseToken(input.leaseToken),
      now,
      expiresAt: new Date(now.getTime() + input.leaseSeconds * 1000),
    });
  }
  async finish(
    input: {
      runId: string;
      profileId: string;
      leaseToken: string;
      status: Exclude<CrawlerRuntimeStatus, "running">;
      pageCount: number;
      itemCount: number;
      detailCount: number;
      durationMs: number;
      errorCode: string | null;
    } & RuntimeContext,
  ) {
    if (
      !uuid.test(input.runId) ||
      !uuid.test(input.profileId) ||
      typeof input.leaseToken !== "string" ||
      input.leaseToken.length < 32 ||
      !["succeeded", "succeeded_empty", "blocked", "failed", "timed_out", "cancelled"].includes(
        input.status,
      ) ||
      ![input.pageCount, input.itemCount, input.detailCount, input.durationMs].every(
        (value) => Number.isSafeInteger(value) && value >= 0 && value <= 4294967295,
      ) ||
      (input.errorCode !== null && !/^[A-Za-z0-9._:-]{1,80}$/.test(input.errorCode))
    )
      throw new CrawlerRuntimeError(
        "crawler_result_invalid",
        400,
        "按浏览器运行结果合同提交计数、状态与错误码。",
      );
    await this.repository.finish({
      ...input,
      leaseTokenHash: hashLeaseToken(input.leaseToken),
      now: this.now(),
    });
  }
  recoverExpired(context: RuntimeContext & { idempotencyKey: string }) {
    return this.repository.recoverExpired({ ...context, now: this.now() });
  }
  async acquireJob(
    input: { leaseOwner: string; leaseSeconds: number; completionSpool: unknown } & RuntimeContext,
  ) {
    if (!/^[A-Za-z0-9._:-]{2,160}$/.test(input.leaseOwner))
      throw new CrawlerRuntimeError(
        "crawler_lease_owner_invalid",
        400,
        "使用稳定的 Crawler 实例标识。",
      );
    if (
      !Number.isInteger(input.leaseSeconds) ||
      input.leaseSeconds < 30 ||
      input.leaseSeconds > 600
    )
      throw new CrawlerRuntimeError("crawler_lease_ttl_invalid", 400, "租约时长应为 30–600 秒。");
    const now = this.now(),
      lease = createLeaseToken(),
      assignment = await this.repository.acquireJob({
        ...input,
        completionSpool: completionSpool(input.completionSpool),
        runId: randomUUID(),
        leaseId: lease.id,
        leaseTokenHash: hashLeaseToken(lease.token),
        now,
        expiresAt: new Date(now.getTime() + input.leaseSeconds * 1000),
      });
    return assignment ? { ...assignment, lease_token: lease.token } : null;
  }
  async heartbeatJob(
    input: {
      jobId: string;
      runId: string;
      profileId: string;
      leaseToken: string;
      leaseSeconds: number;
    } & RuntimeContext,
  ) {
    if (
      !uuid.test(input.jobId) ||
      !uuid.test(input.runId) ||
      !uuid.test(input.profileId) ||
      typeof input.leaseToken !== "string" ||
      input.leaseToken.length < 32 ||
      !Number.isInteger(input.leaseSeconds) ||
      input.leaseSeconds < 30 ||
      input.leaseSeconds > 600
    )
      throw new CrawlerRuntimeError(
        "crawler_heartbeat_invalid",
        400,
        "使用当前浏览器作业的有效租约。",
      );
    const now = this.now();
    await this.repository.heartbeatJob({
      ...input,
      leaseTokenHash: hashLeaseToken(input.leaseToken),
      now,
      expiresAt: new Date(now.getTime() + input.leaseSeconds * 1000),
    });
  }
  async finishJob(
    input: {
      jobId: string;
      runId: string;
      profileId: string;
      leaseToken: string;
      status: Exclude<CrawlerRuntimeStatus, "running">;
      pageCount: number;
      itemCount: number;
      detailCount: number;
      durationMs: number;
      errorCode: string | null;
      result: Record<string, unknown>;
    } & RuntimeContext,
  ) {
    if (
      !uuid.test(input.jobId) ||
      !uuid.test(input.runId) ||
      !uuid.test(input.profileId) ||
      typeof input.leaseToken !== "string" ||
      input.leaseToken.length < 32 ||
      !["succeeded", "succeeded_empty", "blocked", "failed", "timed_out", "cancelled"].includes(
        input.status,
      ) ||
      ![input.pageCount, input.itemCount, input.detailCount, input.durationMs].every(
        (value) => Number.isSafeInteger(value) && value >= 0 && value <= 4294967295,
      ) ||
      (input.errorCode !== null && !/^[A-Za-z0-9._:-]{1,80}$/.test(input.errorCode)) ||
      !input.result ||
      typeof input.result !== "object" ||
      Array.isArray(input.result) ||
      Buffer.byteLength(JSON.stringify(input.result)) > 2_000_000
    )
      throw new CrawlerRuntimeError(
        "crawler_result_invalid",
        400,
        "按浏览器作业合同提交受限结果。",
      );
    await this.repository.finishJob({
      ...input,
      leaseTokenHash: hashLeaseToken(input.leaseToken),
      now: this.now(),
    });
  }
}
