import type { Pool } from "mysql2/promise";
import type { RuntimeConfig } from "@scoutops/config";
import type { ScopedRedisStore } from "@scoutops/redis";
import type { ProviderAdapterRegistry } from "@scoutops/provider-adapters";
import type { WorkerPollers } from "./worker-pollers.js";
import type { QueueScheduler } from "./queue-scheduler.js";
import { logWorkerHeartbeat, WorkerSchedulerStateWriter } from "./worker-scheduler-state.js";

export function startWorkerLifecycle(
  config: RuntimeConfig,
  pool: Pick<Pool, "end">,
  redisStore: Pick<ScopedRedisStore, "close">,
  pollers: Pick<WorkerPollers, "isStopping" | "requestStop" | "waitForIdle">,
  registry: Pick<ProviderAdapterRegistry, "describe">,
  getScheduler: () => QueueScheduler | null,
  schedulerStateWriter: Pick<WorkerSchedulerStateWriter, "writeBestEffort">,
) {
  const persistSchedulerState = () =>
    getScheduler()
      ? schedulerStateWriter.writeBestEffort(getScheduler()!.snapshot())
      : Promise.resolve();

  const heartbeat = () => {
    logWorkerHeartbeat(
      pollers.isStopping,
      config.identity.workerId,
      registry.describe().map((item) => item.key),
      getScheduler()?.snapshot() ?? null,
      config.configFingerprint,
    );
    void persistSchedulerState();
  };

  heartbeat();
  const heartbeatTimer = setInterval(heartbeat, config.runtime.workerHeartbeatMs);

  const stop = async (signal: string) => {
    if (pollers.isStopping) return;
    pollers.requestStop();
    clearInterval(heartbeatTimer);
    await getScheduler()?.stop();
    await pollers.waitForIdle();
    await persistSchedulerState();
    await redisStore.close();
    await pool.end();
    console.log(
      JSON.stringify({
        service: "product-scout-worker",
        status: "stopped",
        signal,
        worker_id: config.identity.workerId,
        observed_at: new Date().toISOString(),
      }),
    );
  };
  return stop;
}
