import {
  classifyProviderAdapterFailure,
  type AdapterHealthContext,
  type AdapterInvocationContext,
  type ProviderAdapter,
  type ProviderCollectRequest,
  type ProviderRawRecord,
} from "@scoutops/provider-adapters";
import { Lan1688ImageSearch } from "./lan-1688-image-search.js";

// User-supplied fixed image; the image and detail probe never persists offers.
export const LAN_1688_HEALTH_IMAGE =
  "https://m.media-amazon.com/images/I/71AsB3+OA-L._AC_SY300_SX300_QL70_FMwebp_.jpg";

export class Lan1688HealthAdapter implements ProviderAdapter {
  readonly key = "1688_search";
  readonly accessMode = "authenticated_browser" as const;
  readonly version = "1688-lan-health-adapter-v2";
  private readonly client: Lan1688ImageSearch;
  constructor(
    private readonly browserAdapter: ProviderAdapter,
    options: { token: string; timeoutMs: number; fetcher?: typeof fetch },
  ) {
    this.client = new Lan1688ImageSearch(options.token, options.timeoutMs, options.fetcher);
  }
  collect(request: ProviderCollectRequest, signal: AbortSignal) {
    return this.browserAdapter.collect(request, signal);
  }
  normalize(record: ProviderRawRecord, context: AdapterInvocationContext) {
    const value = this.browserAdapter.normalize(record, context);
    return { ...value, provenance: { ...value.provenance, adapter_version: this.version } };
  }
  async healthCheck(_context: AdapterHealthContext, signal: AbortSignal) {
    const started = Date.now();
    try {
      await this.client.checkPoolHealth(LAN_1688_HEALTH_IMAGE, signal);
      return {
        status: "ready" as const,
        latencyMs: Date.now() - started,
        errorCode: null,
        message: "1688 已通过真实图搜与同一货源的详情检查；样本不计为选品货源。",
      };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const failure = classifyProviderAdapterFailure(error);
      return {
        status: ["captcha", "login_required"].includes(failure.code)
          ? ("blocked" as const)
          : failure.status,
        latencyMs: Date.now() - started,
        errorCode: failure.code,
        message:
          failure.code === "captcha"
            ? "1688 节点要求人工验证；请在原管理后台完成验证后重新健康检查，保留来源保护。"
            : failure.code === "login_required"
              ? "1688 节点会话已失效；请在节点管理后台重新登录后重新健康检查。"
              : failure.code === "rate_limited"
                ? "1688 图搜或详情仍被限流；请等待冷却后再检查，不需要登录或验证。"
                : "1688 图搜与同一货源的详情未全部通过，保留来源保护。",
      };
    }
  }
}
