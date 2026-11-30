import { randomUUID } from "node:crypto";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { createBuiltinSourceAdapters } from "@scoutops/provider-sources";
import type { ProviderAdapterService } from "./provider-adapter-service.js";

// All registered public HTTP contracts, including manually collected public sources.
// Never create the core Amazon/1688 browser runs or treat a placeholder as a real check.
export const monitoredProviderCodes = createBuiltinSourceAdapters()
  .filter(
    (s) =>
      s.key !== "amazon_product" &&
      ["public_rss", "public_api", "public_page"].includes(s.accessMode),
  )
  .map((s) => s.key);
export const providerHealthCandidateSql =
  "SELECT p.id FROM providers p JOIN users monitor_actor ON monitor_actor.id=? AND monitor_actor.status='active' " +
  "LEFT JOIN provider_adapter_health h ON h.provider_id=p.id " +
  "WHERE p.status IN ('enabled','disabled') AND p.terms_review_status='approved' AND p.terms_version<>'' " +
  "AND (p.terms_permanent=1 OR p.terms_expires_at>?) " +
  "AND p.access_mode IN ('public_rss','public_api','public_page') " +
  `AND p.code IN (${monitoredProviderCodes.map(() => "?").join(",")}) ` +
  "AND COALESCE(h.health_status,'unknown')<>'blocked' " +
  "AND (h.last_checked_at IS NULL OR h.last_checked_at<=? OR h.last_checked_at<p.updated_at) " +
  "ORDER BY COALESCE(h.last_checked_at,'1970-01-01'),p.id LIMIT 1";
export interface ProviderHealthMonitorOptions {
  enabled: boolean;
  actorId: string;
  pollMs: number;
  intervalMs: number;
}
type Result = { status: string; provider_id?: string };
/** One sequential observer inside the existing API; no task producer or source-recovery authority. */
export class ProviderHealthMonitor {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active: Promise<Result> | undefined;
  private running = false;
  private stopping = false;
  private lastTick: string | null = null;
  private lastProbe: string | null = null;
  private lastError: string | null = null;
  constructor(
    private readonly pool: Pick<Pool, "getConnection">,
    private readonly health: Pick<ProviderAdapterService, "observe">,
    private readonly options: ProviderHealthMonitorOptions,
    private readonly now = () => new Date(),
  ) {}
  snapshot() {
    return {
      status:
        !this.options.enabled || !this.options.actorId
          ? "disabled"
          : this.lastError
            ? "error"
            : this.running
              ? "running"
              : "stopped",
      interval_ms: this.options.intervalMs,
      last_tick_at: this.lastTick,
      last_probe_at: this.lastProbe,
      last_error_code: this.lastError,
    };
  }
  processOnce(): Promise<Result> {
    if (!this.options.enabled || !this.options.actorId || this.stopping)
      return Promise.resolve({ status: "disabled" });
    if (this.active) return Promise.resolve({ status: "busy" });
    this.lastTick = this.now().toISOString();
    const operation = this.run()
      .then((r) => {
        this.lastError = null;
        return r;
      })
      .catch((e) => {
        this.lastError = "provider_health_monitor_failed";
        throw e;
      });
    this.active = operation;
    void operation
      .finally(() => {
        if (this.active === operation) this.active = undefined;
      })
      .catch(() => {});
    return operation;
  }
  start() {
    if (this.running || !this.options.enabled || !this.options.actorId) return;
    this.running = true;
    this.stopping = false;
    const tick = async () => {
      try {
        await this.processOnce();
      } catch {
        /* safe code exposed by snapshot, no raw error/URL/Cookie */
      }
      if (this.running) {
        this.timer = setTimeout(() => void tick(), this.options.pollMs);
        this.timer.unref();
      }
    };
    void tick();
  }
  async stop() {
    this.running = false;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.active?.catch(() => {});
  }
  private async run(): Promise<Result> {
    const c = await this.pool.getConnection();
    let owned = false;
    try {
      const [[lock]] = await c.query<RowDataPacket[]>(
        "SELECT GET_LOCK('scoutops:provider-health-monitor:v1',0) acquired",
      );
      if (Number(lock?.acquired) !== 1) return { status: "standby" };
      owned = true;
      const now = this.now();
      const [rows] = await c.query<RowDataPacket[]>(
        { sql: providerHealthCandidateSql, timeout: 4000 },
        [
          this.options.actorId,
          now,
          ...monitoredProviderCodes,
          new Date(now.getTime() - this.options.intervalMs),
        ],
      );
      if (!rows[0]) return { status: "idle" };
      const id = String(rows[0].id),
        requestId = randomUUID();
      const checked = await this.health.observe(id, {
        actorId: this.options.actorId,
        requestId,
        traceId: requestId,
        idempotencyKey: `provider-monitor:${requestId}`,
      });
      this.lastProbe = checked.lastCheckedAt;
      return { status: checked.healthStatus, provider_id: id };
    } finally {
      if (owned) {
        try {
          const [[released]] = await c.query<RowDataPacket[]>(
            "SELECT RELEASE_LOCK('scoutops:provider-health-monitor:v1') released",
          );
          if (Number(released?.released) !== 1) {
            throw new Error("provider_health_monitor_lock_release_failed");
          }
        } catch (e) {
          c.destroy();
          throw e;
        }
      }
      c.release();
    }
  }
}
