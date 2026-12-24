import { readFile } from "node:fs/promises";
import type { Pool } from "mysql2/promise";
import type { RuntimeConfig } from "@scoutops/config";
import { createRedisProbeConnection, inspectRedisResilience } from "@scoutops/redis";
import { RuntimeTopologyService } from "../runtime-topology-service.js";
import { MySqlRuntimeTopologyRepository } from "../mysql-runtime-topology-repository.js";
import { RuntimeHealthProbeMonitor } from "../runtime-health-probe.js";
import { MySqlRuntimeHealthProbeRepository } from "../mysql-runtime-health-probe-repository.js";
import { MySqlRedisResilienceRepository } from "../mysql-redis-resilience-repository.js";
import { MySqlResilienceProbe } from "../mysql-resilience-probe.js";
import { MySqlResilienceRepository } from "../mysql-resilience-repository.js";
import { MySqlResilienceService } from "../mysql-resilience-service.js";
import { FileResilienceProbe } from "../file-resilience-probe.js";
import { FileResilienceRepository } from "../file-resilience-repository.js";
import { FileResilienceService } from "../file-resilience-service.js";
import { CrawlerSchedulerService } from "../crawler-scheduler-service.js";
import { CrawlerSchedulerRepository } from "../crawler-scheduler-repository.js";
import { CrawlerSchedulerHostProbe } from "../crawler-scheduler-probe.js";
import { CapacityBoundaryService } from "../capacity-boundary-service.js";
import { CapacityBoundaryRepository } from "../capacity-boundary-repository.js";
import {
  RedisResilienceService,
  unavailableRedisResilienceSnapshot,
} from "../redis-resilience-service.js";

export function createOperationsRuntime(pool: Pool, config: RuntimeConfig, accountApiMode: string) {
  const runtimeTopologyRepository = new MySqlRuntimeTopologyRepository(
    pool,
    accountApiMode === "retired",
  );
  const runtimeHealthProbePolicy = {
    intervalMs: config.runtimeTopology.healthProbeIntervalMs,
    timeoutMs: config.runtimeTopology.healthProbeTimeoutMs,
    windowMinutes: config.runtimeTopology.healthProbeWindowMinutes,
    retentionHours: config.runtimeTopology.healthProbeRetentionHours,
  };
  const runtimeHealthProbeMonitor = new RuntimeHealthProbeMonitor(
    new MySqlRuntimeHealthProbeRepository(pool),
    runtimeHealthProbePolicy,
    async ({ path, signal, requestId, traceId }) => {
      const response = await fetch(`http://127.0.0.1:${config.app.port}${path}`, {
        signal,
        headers: { "x-request-id": requestId, "x-trace-id": traceId },
      });
      await response.body?.cancel();
      return { statusCode: response.status };
    },
  );
  const runtimeTopologyService = new RuntimeTopologyService(runtimeTopologyRepository, {
    expectedNodeId: config.runtimeTopology.nodeId,
    expectedHostId: config.runtimeTopology.hostId,
    staleAfterMs: config.runtimeTopology.staleAfterMs,
    restartAlertThreshold: config.runtimeTopology.restartAlertThreshold,
    healthProbePolicy: runtimeHealthProbePolicy,
    healthProbeSnapshot: () => runtimeHealthProbeMonitor.snapshot(),
    workerSchedulerStaleAfterMs: config.runtime.workerSchedulerStaleAfterMs,
    ...(config.runtime.workerSchedulerStateFile
      ? {
          workerSchedulerSnapshot: async () =>
            JSON.parse(await readFile(config.runtime.workerSchedulerStateFile, "utf8")),
        }
      : {}),
    ...(config.runtimeTopology.supervisorStateFile
      ? {
          supervisorSnapshot: async () =>
            JSON.parse(await readFile(config.runtimeTopology.supervisorStateFile, "utf8")),
        }
      : {}),
  });
  const redisResilienceService = new RedisResilienceService(
    {
      snapshot: async () => {
        const probeClient = createRedisProbeConnection(config);
        probeClient.on("error", () => {});
        try {
          await probeClient.connect();
          return await inspectRedisResilience(probeClient);
        } catch {
          return unavailableRedisResilienceSnapshot();
        } finally {
          if (probeClient.isOpen)
            await probeClient.quit().catch(() => {
              probeClient.destroy();
            });
        }
      },
    },
    new MySqlRedisResilienceRepository(pool),
    config.redisResilience,
  );
  const mysqlResilienceService = new MySqlResilienceService(
    new MySqlResilienceProbe(pool),
    new MySqlResilienceRepository(pool),
    config.mysqlResilience,
  );
  const fileResilienceService = new FileResilienceService(
    new FileResilienceProbe(
      pool,
      config.storage.evidenceRoot,
      config.storage.exportRoot,
      config.storage.runtimeTempRoot,
      config.fileResilience.checksumSampleLimit,
      config.fileResilience.maximumRecoveryDrillAgeDays,
    ),
    new FileResilienceRepository(pool),
    {
      usageWarningBasisPoints: config.fileResilience.usageWarningBasisPoints,
      usageStopBasisPoints: config.fileResilience.usageStopBasisPoints,
      maximumRecoveryDrillAgeDays: config.fileResilience.maximumRecoveryDrillAgeDays,
    },
  );
  const crawlerSchedulerService = new CrawlerSchedulerService(
    new CrawlerSchedulerRepository(pool),
    new CrawlerSchedulerHostProbe(config.storage.evidenceRoot),
    config.crawlerScheduler,
  );
  const capacityBoundaryService = new CapacityBoundaryService(
    new CapacityBoundaryRepository(pool),
    {
      readP95StopMs: config.capacityBoundary.readP95StopMs,
      writeP95StopMs: config.capacityBoundary.writeP95StopMs,
      errorRateStopBasisPoints: config.capacityBoundary.errorRateStopBasisPoints,
      asyncLagStopSeconds: config.capacityBoundary.asyncLagStopSeconds,
      maximumLoadBasisPoints: config.crawlerScheduler.maximumLoadBasisPoints,
      minimumAvailableMemoryMb: config.crawlerScheduler.minimumAvailableMemoryMb,
      minimumFreeDiskMb: config.crawlerScheduler.minimumFreeDiskMb,
      maximumEvidenceAgeMinutes: config.capacityBoundary.maximumEvidenceAgeMinutes,
    },
  );
  return {
    runtimeTopologyRepository,
    runtimeHealthProbeMonitor,
    runtimeTopologyService,
    redisResilienceService,
    mysqlResilienceService,
    fileResilienceService,
    crawlerSchedulerService,
    capacityBoundaryService,
  };
}
