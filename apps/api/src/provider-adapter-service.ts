import type {
  ProviderAdapterSummary,
  ProviderPageCompatibilityObservation,
} from "@scoutops/contracts";
import {
  classifyProviderAdapterFailure,
  type AdapterHealthSignal,
  type ProviderAccessMode,
  type ProviderAdapterRegistry,
  type ProviderRuntimeDefinition,
} from "@scoutops/provider-adapters";
import { CrawlerRuntimeError } from "./crawler-runtime-service.js";

export class ProviderAdapterServiceError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    readonly actionHint: string,
  ) {
    super(code);
    this.name = "ProviderAdapterServiceError";
  }
}

export interface AdapterProviderRecord extends ProviderRuntimeDefinition {
  definitionVersion?: number;
  name: string;
  status: "draft" | "disabled" | "enabled";
  circuitFailureThreshold: number;
}

export interface StoredAdapterHealth {
  providerId: string;
  adapterVersion: string | null;
  healthStatus: "unknown" | "ready" | "degraded" | "blocked";
  lastCheckedAt: string | null;
  lastLatencyMs: number | null;
  lastErrorCode: string | null;
  consecutiveFailures: number;
  version: number;
  updatedAt: string;
}

export interface AdapterRuntimeHealthWindow {
  latestCategory: "unknown" | "healthy" | "network" | "parser" | "login" | "empty" | "other";
  sampleCount: number;
  successRateBasisPoints: number | null;
  durationP95Ms: number | null;
  networkFailureCount: number;
  parserFailureCount: number;
  loginFailureCount: number;
  emptySuccessCount: number;
}

export interface AdapterRuntimeCircuit {
  state: "closed" | "open";
  consecutiveFailures: number;
  lastErrorCode: string | null;
  openedAt: string | null;
  recoveredAt: string | null;
  updatedAt: string | null;
}

const closedRuntimeCircuit = (): AdapterRuntimeCircuit => ({
  state: "closed",
  consecutiveFailures: 0,
  lastErrorCode: null,
  openedAt: null,
  recoveredAt: null,
  updatedAt: null,
});

const emptyRuntimeWindow = (): AdapterRuntimeHealthWindow => ({
  latestCategory: "unknown",
  sampleCount: 0,
  successRateBasisPoints: null,
  durationP95Ms: null,
  networkFailureCount: 0,
  parserFailureCount: 0,
  loginFailureCount: 0,
  emptySuccessCount: 0,
});

export interface ProviderAdapterRepository {
  listStatus?(): ReturnType<ProviderAdapterRepository["list"]>;
  list(): Promise<
    Array<{
      provider: AdapterProviderRecord;
      health: StoredAdapterHealth;
      runtime?: AdapterRuntimeHealthWindow;
      circuit?: AdapterRuntimeCircuit;
      compatibility?: ProviderPageCompatibilityObservation[];
      observationMode?: string;
      configurationChanged?: boolean;
    }>
  >;
  runtimeWindow?(providerId: string): Promise<AdapterRuntimeHealthWindow>;
  runtimeCircuit?(providerId: string): Promise<AdapterRuntimeCircuit>;
  compatibilityMatrix?(providerId: string): Promise<ProviderPageCompatibilityObservation[]>;
  getProvider(id: string): Promise<AdapterProviderRecord | null>;
  findReplay(input: {
    providerId: string;
    actorId: string;
    route: string;
    idempotencyKey: string;
  }): Promise<StoredAdapterHealth | null>;
  recordHealth(input: {
    provider: AdapterProviderRecord;
    signal: AdapterHealthSignal;
    adapterVersion: string | null;
    actorId: string;
    route: string;
    idempotencyKey: string;
    requestId: string;
    traceId: string;
    now: Date;
  }): Promise<StoredAdapterHealth>;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ProviderProbeContext {
  /** Private API-process recovery context; never accepted from HTTP input. */
  automaticCollectionTaskId?: string;
  actorId: string;
  idempotencyKey: string;
  requestId: string;
  traceId: string;
  sessionId?: string;
  organizationId?: string;
  workspaceId?: string;
}
export class ProviderAdapterService {
  constructor(
    private readonly repository: ProviderAdapterRepository,
    private readonly registry: ProviderAdapterRegistry,
    private readonly now: () => Date = () => new Date(),
    private readonly amazonBrowserProbe?: (
      provider: AdapterProviderRecord,
      context: ProviderProbeContext,
    ) => Promise<AdapterHealthSignal>,
  ) {}

  async list(): Promise<ProviderAdapterSummary[]> {
    const rows = await this.repository.list();
    return rows.map(({ provider, health, runtime, circuit, compatibility }) =>
      this.summary(provider, health, runtime, circuit, compatibility),
    );
  }

  async probe(providerId: string, context: ProviderProbeContext): Promise<ProviderAdapterSummary> {
    const { provider, stored } = await this.performProbe(providerId, context);
    return this.summary(
      provider,
      stored,
      await this.runtimeWindow(providerId),
      await this.runtimeCircuit(providerId),
      await this.compatibilityMatrix(providerId),
    );
  }

  /** Background observation records actual health only, without evidence-history scans or recovery. */
  async observe(providerId: string, context: ProviderProbeContext): Promise<StoredAdapterHealth> {
    return (await this.performProbe(providerId, context)).stored;
  }

  async status() {
    const rows = await (this.repository.listStatus?.() ?? this.repository.list());
    return rows.map(({ provider, health, circuit, observationMode, configurationChanged }) => {
      const s = this.summary(provider, health, emptyRuntimeWindow(), circuit);
      return {
        id: s.id,
        code: s.code,
        name: s.name,
        access_mode: s.access_mode,
        provider_status: s.provider_status,
        adapter_registered: s.adapter_registered,
        health_status: s.health_status,
        last_checked_at: s.last_checked_at,
        last_error_code: s.last_error_code,
        runtime_circuit_state: s.runtime_circuit_state,
        runtime_last_error_code: s.runtime_last_error_code,
        runtime_circuit_opened_at: s.runtime_circuit_opened_at,
        runtime_recovery_gate_met:
          s.runtime_recovery_gate_met &&
          !configurationChanged &&
          observationMode !== "terms_required",
        monitor_mode: !s.adapter_registered ? "unregistered" : (observationMode ?? "manual"),
        configuration_changed: configurationChanged === true,
      };
    });
  }

  private async performProbe(providerId: string, context: ProviderProbeContext) {
    if (!uuid.test(providerId))
      throw new ProviderAdapterServiceError("provider_id_invalid", 400, "刷新来源列表后重试。");
    const provider = await this.repository.getProvider(providerId);
    if (!provider)
      throw new ProviderAdapterServiceError("provider_not_found", 404, "刷新来源列表。");
    const route = `/platform/provider-adapters/${providerId}/health-check`;
    const replay = await this.repository.findReplay({
      providerId,
      actorId: context.actorId,
      route,
      idempotencyKey: context.idempotencyKey,
    });
    if (replay) return { provider, stored: replay };

    const registered = this.registry.has(provider.code, provider.accessMode);
    let signal: AdapterHealthSignal;
    let adapterVersion: string | null = null;
    if (!registered) {
      signal = {
        status: "blocked",
        latencyMs: 0,
        errorCode: "adapter_not_registered",
        message: "该来源尚未注册真实适配器实现。",
      };
    } else {
      adapterVersion =
        this.registry.describe().find((item) => item.key === provider.code)?.version ?? null;
      const started = Date.now();
      try {
        signal =
          provider.code === "amazon_product" && this.amazonBrowserProbe
            ? await this.amazonBrowserProbe(provider, context)
            : await this.registry.healthCheck({
                provider,
                requestId: context.requestId,
                traceId: context.traceId,
              });
      } catch (error) {
        if (error instanceof CrawlerRuntimeError && error.code === "crawler_claims_paused")
          throw new ProviderAdapterServiceError(error.code, error.statusCode, error.actionHint);
        const failure = classifyProviderAdapterFailure(error);
        signal = {
          status: failure.status,
          latencyMs: Math.max(0, Date.now() - started),
          errorCode: failure.code,
          message: failure.retryable
            ? "适配器依赖暂不可用，可按退避策略重试。"
            : "适配器合同受阻，需要修复配置或实现。",
        };
      }
    }
    const stored = await this.repository.recordHealth({
      provider,
      signal,
      adapterVersion,
      route,
      ...context,
      now: this.now(),
    });
    return { provider, stored };
  }

  private async runtimeWindow(providerId: string): Promise<AdapterRuntimeHealthWindow> {
    return this.repository.runtimeWindow?.(providerId) ?? emptyRuntimeWindow();
  }

  private async runtimeCircuit(providerId: string): Promise<AdapterRuntimeCircuit> {
    return this.repository.runtimeCircuit?.(providerId) ?? closedRuntimeCircuit();
  }

  private async compatibilityMatrix(providerId: string) {
    return this.repository.compatibilityMatrix?.(providerId) ?? [];
  }

  private summary(
    provider: AdapterProviderRecord,
    health: StoredAdapterHealth,
    runtime = emptyRuntimeWindow(),
    circuit = closedRuntimeCircuit(),
    compatibility: ProviderPageCompatibilityObservation[] = [],
  ): ProviderAdapterSummary {
    const registeredAdapter = this.registry
      .describe()
      .find((item) => item.key === provider.code && item.access_mode === provider.accessMode);
    const recoveryGateMet = Boolean(
      circuit.state === "open" &&
      circuit.openedAt &&
      health.healthStatus === "ready" &&
      health.lastCheckedAt &&
      Date.parse(health.lastCheckedAt) > Date.parse(circuit.openedAt),
    );
    return {
      id: provider.id,
      code: provider.code,
      name: provider.name,
      access_mode: provider.accessMode,
      provider_status: provider.status,
      adapter_registered: Boolean(registeredAdapter),
      adapter_version: health.adapterVersion ?? registeredAdapter?.version ?? null,
      health_status: health.healthStatus,
      last_checked_at: health.lastCheckedAt,
      last_latency_ms: health.lastLatencyMs,
      last_error_code: health.lastErrorCode,
      consecutive_failures: health.consecutiveFailures,
      latest_runtime_category: runtime.latestCategory,
      runtime_sample_count_24h: runtime.sampleCount,
      runtime_success_rate_basis_points_24h: runtime.successRateBasisPoints,
      runtime_duration_p95_ms_24h: runtime.durationP95Ms,
      runtime_network_failure_count_24h: runtime.networkFailureCount,
      runtime_parser_failure_count_24h: runtime.parserFailureCount,
      runtime_login_failure_count_24h: runtime.loginFailureCount,
      runtime_empty_success_count_24h: runtime.emptySuccessCount,
      runtime_circuit_state: circuit.state,
      runtime_consecutive_failures: circuit.consecutiveFailures,
      runtime_failure_threshold: provider.circuitFailureThreshold,
      runtime_error_budget_remaining: Math.max(
        0,
        provider.circuitFailureThreshold - circuit.consecutiveFailures,
      ),
      runtime_last_error_code: circuit.lastErrorCode,
      runtime_circuit_opened_at: circuit.openedAt,
      runtime_last_recovered_at: circuit.recoveredAt,
      runtime_recovery_gate_met: recoveryGateMet,
      compatibility_matrix: compatibility,
      version: health.version,
      updated_at: health.updatedAt,
    };
  }
}

export function toRuntimeProvider(row: Record<string, unknown>): AdapterProviderRecord {
  const parse = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.map(String)
      : typeof value === "string"
        ? (JSON.parse(value) as string[])
        : [];
  return {
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
    accessMode: row.access_mode as ProviderAccessMode,
    targetUrl: String(row.target_url),
    parserVersion: String(row.parser_version),
    timeoutMs: Number(row.timeout_ms),
    fields: parse(row.fields_json),
    status: row.status as AdapterProviderRecord["status"],
    circuitFailureThreshold: Number(row.circuit_failure_threshold),
    ...(Number.isSafeInteger(Number(row.version)) && Number(row.version) > 0
      ? { definitionVersion: Number(row.version) }
      : {}),
  };
}
