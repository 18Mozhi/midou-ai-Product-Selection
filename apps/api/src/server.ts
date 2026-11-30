import { createAuthRuntime } from "./bootstrap/create-auth-runtime.js";
import { readInstalledQueryHistory } from "./historical-business-reads.js";
import { readInstalledSourcingHistory } from "./sourcing-task-lineage.js";
import { readInstalledTaskReferenceHistory } from "./retained-business-history.js";
import { CollectionIntakeService } from "./collection-intake-service.js";
import { Source1688Operator, withSource1688Lock } from "./source-1688-operator.js";
import { createProviderAdapterRuntime } from "./bootstrap/create-provider-adapter-runtime.js";
import { buildApp } from "./app.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadRuntimeConfig } from "@scoutops/config";
import { COLLECTION_CLAIM_PAUSE_FILE, createDatabasePool } from "@scoutops/database";
import {
  createRedisConnection,
  createRedisProbeConnection,
  inspectRedisResilience,
  ScopedRedisStore,
} from "@scoutops/redis";
import { TenancyService } from "@scoutops/tenancy";
import { MySqlTenancyRepository } from "./mysql-tenancy-repository.js";
import { AuthorizationService } from "@scoutops/authorization";
import { MySqlAuthorizationRepository } from "./mysql-authorization-repository.js";
import { ResourceGrantService } from "@scoutops/resource-grants";
import { MySqlResourceGrantRepository } from "./mysql-resource-grant-repository.js";
import { AuditQueryService } from "@scoutops/audit";
import { MySqlAuditRepository } from "./mysql-audit-repository.js";
import { UiPreferenceService } from "@scoutops/preferences";
import { MySqlUiPreferenceRepository } from "./mysql-ui-preference-repository.js";
import { DiscoveryService } from "./discovery-service.js";
import { MySqlDiscoveryRepository } from "./mysql-discovery-repository.js";
import { HomeDashboardService } from "./home-dashboard-service.js";
import { MySqlHomeDashboardRepository } from "./mysql-home-dashboard-repository.js";
import { ProviderRegistryService } from "./provider-registry-service.js";
import { MySqlProviderRegistryRepository } from "./mysql-provider-registry-repository.js";
import { CredentialAssetService } from "./credential-asset-service.js";
import { AmazonCookieSessionService } from "./amazon-cookie-session-service.js";
import { MySqlCredentialAssetRepository } from "./mysql-credential-asset-repository.js";
import { ProviderAdapterRegistry } from "@scoutops/provider-adapters";
import { CrawlerRuntimeService } from "./crawler-runtime-service.js";
import { browserHandoffRunLive } from "./browser-handoff-routes.js";
import { MySqlCrawlerRuntimeRepository } from "./mysql-crawler-runtime-repository.js";
import { CollectionTaskService } from "./collection-task-service.js";
import { MySqlCollectionTaskRepository } from "./mysql-collection-task-repository.js";
import {
  AUTOMATIC_PROVIDER_SOURCE_HOSTS,
  createBuiltinSourceAdapters,
  createProviderSourceFetch,
} from "@scoutops/provider-sources";
import { ProviderSourceService } from "./provider-source-service.js";
import { MySqlProviderSourceRepository } from "./mysql-provider-source-repository.js";
import { TrendService } from "./trend-service.js";
import {
  AccountRehearsalAuthorizationService,
  requireAccountReadRehearsal,
  resolveAccountApiMode,
} from "./account-read-rehearsal.js";
import { MySqlTrendRepository } from "./mysql-trend-repository.js";
import { OpportunityService } from "./opportunity-service.js";
import { MySqlOpportunityRepository } from "./mysql-opportunity-repository.js";
import { ErpProductImportService } from "./erp-product-import-service.js";
import { ScoringService } from "./scoring-service.js";
import { MySqlScoringRepository } from "./mysql-scoring-repository.js";
import { ProfitService } from "./profit-service.js";
import { MySqlProfitRepository } from "./mysql-profit-repository.js";
import { CompetitorService } from "./competitor-service.js";
import { MySqlCompetitorRepository } from "./mysql-competitor-repository.js";
import { SourcingService } from "./sourcing-service.js";
import { MySqlSourcingRepository } from "./mysql-sourcing-repository.js";
import { AiAnalysisService } from "./ai-analysis-service.js";
import { MySqlAiAnalysisRepository } from "./mysql-ai-analysis-repository.js";
import { SelectionJourneyService } from "./selection-journey-service.js";
import { MySqlSelectionJourneyRepository } from "./mysql-selection-journey-repository.js";
import { RuntimeTopologyService } from "./runtime-topology-service.js";
import { MySqlRuntimeTopologyRepository } from "./mysql-runtime-topology-repository.js";
import { RuntimeHealthProbeMonitor } from "./runtime-health-probe.js";
import { MySqlRuntimeHealthProbeRepository } from "./mysql-runtime-health-probe-repository.js";
import {
  RedisResilienceService,
  unavailableRedisResilienceSnapshot,
} from "./redis-resilience-service.js";
import { MySqlRedisResilienceRepository } from "./mysql-redis-resilience-repository.js";
import { MySqlResilienceProbe } from "./mysql-resilience-probe.js";
import { MySqlResilienceRepository } from "./mysql-resilience-repository.js";
import { MySqlResilienceService } from "./mysql-resilience-service.js";
import { FileResilienceProbe } from "./file-resilience-probe.js";
import { FileResilienceRepository } from "./file-resilience-repository.js";
import { FileResilienceService } from "./file-resilience-service.js";
import { CrawlerSchedulerService } from "./crawler-scheduler-service.js";
import { CrawlerSchedulerRepository } from "./crawler-scheduler-repository.js";
import { CrawlerSchedulerHostProbe } from "./crawler-scheduler-probe.js";
import { CapacityBoundaryService } from "./capacity-boundary-service.js";
import { CapacityBoundaryRepository } from "./capacity-boundary-repository.js";
import { registerWorkflowDomainRoutes } from "./bootstrap/register-workflow-domain.js";
import { registerPlatformDomainRoutes } from "./bootstrap/register-platform-domain.js";
import { registerOperationsDomainRoutes } from "./bootstrap/register-operations-domain.js";

const config = loadRuntimeConfig(process.env, "api");
const pool = createDatabasePool(config);
const accountApiMode = await resolveAccountApiMode(config, pool).catch(async (error) => {
  await pool.end().catch(() => {});
  throw error;
});
const accountReadRehearsal = accountApiMode !== "legacy";
const crawlerWritesIsolated = accountApiMode === "rehearsal";
const queryHistoryReads =
  accountApiMode === "retired" &&
  (await readInstalledQueryHistory(pool).catch(async (error) => {
    await pool.end().catch(() => {});
    throw error;
  }));
const sourcingHistoryReads =
  accountApiMode === "retired" &&
  (await readInstalledSourcingHistory(pool, queryHistoryReads).catch(async (error) => {
    await pool.end().catch(() => {});
    throw error;
  }));
const taskReferenceHistoryReads = await readInstalledTaskReferenceHistory(
  pool,
  queryHistoryReads,
).catch(async (error) => {
  await pool.end().catch(() => {});
  throw error;
});
const redisClient = createRedisConnection(config);
redisClient.on("error", () => {});
const redisStore = new ScopedRedisStore(redisClient);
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
const capacityBoundaryService = new CapacityBoundaryService(new CapacityBoundaryRepository(pool), {
  readP95StopMs: config.capacityBoundary.readP95StopMs,
  writeP95StopMs: config.capacityBoundary.writeP95StopMs,
  errorRateStopBasisPoints: config.capacityBoundary.errorRateStopBasisPoints,
  asyncLagStopSeconds: config.capacityBoundary.asyncLagStopSeconds,
  maximumLoadBasisPoints: config.crawlerScheduler.maximumLoadBasisPoints,
  minimumAvailableMemoryMb: config.crawlerScheduler.minimumAvailableMemoryMb,
  minimumFreeDiskMb: config.crawlerScheduler.minimumFreeDiskMb,
  maximumEvidenceAgeMinutes: config.capacityBoundary.maximumEvidenceAgeMinutes,
});
const { localAuth, mfa, idempotency, passwordHasher } = createAuthRuntime(pool, config);
const resourceGrants = accountReadRehearsal
  ? undefined
  : new ResourceGrantService(new MySqlResourceGrantRepository(pool));
const SessionAuthorization = accountReadRehearsal
  ? AccountRehearsalAuthorizationService
  : AuthorizationService;
const authorization = new SessionAuthorization(
  new MySqlAuthorizationRepository(pool, accountReadRehearsal),
  undefined,
  resourceGrants,
);
const tenancyService = accountReadRehearsal
  ? undefined
  : new TenancyService(new MySqlTenancyRepository(pool));
const audit = new AuditQueryService(new MySqlAuditRepository(pool));
const providerAdapterRegistry = new ProviderAdapterRegistry({
  healthTimeoutMs: config.providerAdapters.healthTimeoutMs,
  healthTimeoutMsByAdapter: { "1688_search": config.providerAdapters.lan1688TimeoutMs },
  maxResponseBytes: config.providerAdapters.maxResponseBytes,
  maxItemsPerBatch: config.providerAdapters.maxItemsPerBatch,
});
for (const adapter of createBuiltinSourceAdapters(
  createProviderSourceFetch(config.providerAdapters.proxy, {}, AUTOMATIC_PROVIDER_SOURCE_HOSTS),
  {
    lan1688: {
      token: config.providerAdapters.lan1688Token,
      timeoutMs: config.providerAdapters.lan1688TimeoutMs,
    },
  },
))
  providerAdapterRegistry.register(adapter);
const providerSourceService = new ProviderSourceService(
  new MySqlProviderSourceRepository(
    pool,
    Boolean(config.providerAdapters.lan1688Token),
    taskReferenceHistoryReads,
  ),
);
const {
  service: providerAdapterService,
  publicRssRecovery,
  providerHealthMonitor,
  publicAmazonRecovery,
  publicLan1688Recovery,
} = createProviderAdapterRuntime(pool, config, providerAdapterRegistry, authorization);
const app = buildApp({
  logger: true,
  version: config.app.version,
  buildSha: config.app.buildSha,
  configFingerprint: config.configFingerprint,
  readinessChecks: [
    {
      name: "mysql",
      check: async () => {
        try {
          await pool.query("SELECT 1");
          return "available";
        } catch {
          return "unavailable";
        }
      },
    },
    {
      name: "redis",
      check: async (requestId, traceId) => {
        try {
          await redisStore.connect();
          return (await redisStore.health(requestId, traceId)).status;
        } catch {
          return "unavailable";
        }
      },
    },
    ...(config.runtimeTopology.supervisorStateFile
      ? [
          {
            name: "supervisor" as const,
            check: async () => {
              try {
                const snapshot = JSON.parse(
                  await readFile(config.runtimeTopology.supervisorStateFile, "utf8"),
                );
                return snapshot?.status === "ready" &&
                  snapshot?.processes?.worker?.status === "running" &&
                  snapshot?.processes?.api?.status === "running"
                  ? ("available" as const)
                  : ("unavailable" as const);
              } catch {
                return "unavailable" as const;
              }
            },
          },
        ]
      : []),
  ],
  localAuth: {
    accountReadRehearsal,
    service: localAuth,
    mfa,
    idempotency,
    webOrigin: config.app.webOrigin,
    secureCookie: config.nodeEnv === "production",
    sessionTtlMinutes: config.auth.sessionTtlMinutes,
  },
  ...(tenancyService
    ? {
        tenancy: {
          service: tenancyService,
          auth: localAuth,
          idempotency,
          webOrigin: config.app.webOrigin,
          secureCookie: config.nodeEnv === "production",
        },
      }
    : {}),
  authorization: {
    ...(tenancyService ? { tenancy: tenancyService } : {}),
    service: authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    ...(accountReadRehearsal
      ? { accountRehearsalReady: () => requireAccountReadRehearsal(pool) }
      : {}),
  },
  ...(resourceGrants
    ? {
        resourceGrants: {
          service: resourceGrants,
          authorization,
          auth: localAuth,
          secureCookie: config.nodeEnv === "production",
        },
      }
    : {}),
  audit: {
    accountReadRehearsal,
    service: audit,
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
  },
  uiPreferences: {
    service: new UiPreferenceService(new MySqlUiPreferenceRepository(pool, accountReadRehearsal)),
    auth: localAuth,
    webOrigin: config.app.webOrigin,
    secureCookie: config.nodeEnv === "production",
  },
  discovery: {
    accountReadRehearsal,
    service: new DiscoveryService(new MySqlDiscoveryRepository(pool)),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
  },
  ...(!accountReadRehearsal
    ? {
        homeDashboard: {
          service: new HomeDashboardService(new MySqlHomeDashboardRepository(pool)),
          authorization,
          auth: localAuth,
          secureCookie: config.nodeEnv === "production",
        },
      }
    : {}),
  providerRegistry: {
    service: new ProviderRegistryService(new MySqlProviderRegistryRepository(pool)),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  credentialAssets: {
    amazonSessions: new AmazonCookieSessionService(
      pool,
      config.providerAdapters.amazonBrowserProfileId,
      config.security.credentialsMasterKey,
    ),
    service: new CredentialAssetService(
      new MySqlCredentialAssetRepository(pool),
      config.security.credentialsMasterKey,
      config.security.credentialsMasterKeyVersion,
    ),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  providerAdapters: {
    service: providerAdapterService,
    monitor: providerHealthMonitor,
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  collectionIntake: {
    service: new CollectionIntakeService(pool),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
    accountReadRehearsal: crawlerWritesIsolated,
  },
  source1688: {
    service: new Source1688Operator({
      token: config.providerAdapters.lan1688Token,
      secret: config.security.sessionSecret,
      root: join(config.storage.runtimeTempRoot, "source-1688-operator"),
      audit: async (e) => {
        try {
          await new MySqlAuditRepository(pool).append(e);
        } catch (error) {
          if ((error as { code?: string }).code !== "ER_DUP_ENTRY") throw error;
          const [rows] = await pool.query(
            "SELECT actor_id,action,resource_id FROM platform_audit_events WHERE id=?",
            [e.id],
          );
          const saved = (
            rows as Array<{ actor_id: string; action: string; resource_id: string }>
          )[0];
          if (
            !saved ||
            saved.actor_id !== e.actor_id ||
            saved.action !== e.action ||
            saved.resource_id !== e.resource_id
          )
            throw error;
        }
      },
      exclusive: (run) => withSource1688Lock(pool, run),
    }),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
    accountReadRehearsal: crawlerWritesIsolated,
  },
  crawlerRuntime: {
    accountReadRehearsal: crawlerWritesIsolated,
    retiredAccountMode: accountApiMode === "retired",
    ...(!crawlerWritesIsolated
      ? {
          handoff: {
            root: join(config.storage.runtimeTempRoot, "browser-handoffs"),
            isLive: (runId) => browserHandoffRunLive(pool, runId),
            audit: (event) => new MySqlAuditRepository(pool).append(event),
          },
        }
      : {}),
    service: new CrawlerRuntimeService(
      new MySqlCrawlerRuntimeRepository(
        pool,
        config.providerAdapters.amazonBrowserProfileId,
        "",
        config.nodeEnv === "production" ? COLLECTION_CLAIM_PAUSE_FILE : undefined,
      ),
    ),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
    serviceToken: config.security.crawlerServiceToken,
    serviceActorId: config.identity.crawlerActorId,
  },
  collectionTasks: {
    service: new CollectionTaskService(new MySqlCollectionTaskRepository(pool)),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  providerSources: {
    service: providerSourceService,
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  trends: {
    service: new TrendService(new MySqlTrendRepository(pool)),
    accountReadRehearsal,
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  opportunities: {
    accountReadRehearsal,
    service: new OpportunityService(new MySqlOpportunityRepository(pool, queryHistoryReads)),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  erpProductImport: {
    accountReadRehearsal,
    service: new ErpProductImportService(
      pool,
      config.storage.evidenceRoot,
      config.evidence.maxRawBytes,
    ),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  selectionJourneys: {
    accountReadRehearsal,
    service: new SelectionJourneyService(
      new MySqlSelectionJourneyRepository(pool, taskReferenceHistoryReads),
      config.selectionAcceptance.deadlineMs,
    ),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  scoring: {
    accountReadRehearsal,
    service: new ScoringService(new MySqlScoringRepository(pool)),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  profit: {
    accountReadRehearsal,
    service: new ProfitService(
      new MySqlProfitRepository(pool, undefined, accountApiMode === "retired"),
    ),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  competitors: {
    accountReadRehearsal,
    service: new CompetitorService(new MySqlCompetitorRepository(pool)),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  sourcing: {
    accountReadRehearsal,
    service: new SourcingService(
      new MySqlSourcingRepository(pool, accountApiMode === "retired", sourcingHistoryReads),
    ),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
  aiAnalysis: {
    accountReadRehearsal,
    service: new AiAnalysisService(new MySqlAiAnalysisRepository(pool)),
    authorization,
    auth: localAuth,
    secureCookie: config.nodeEnv === "production",
    webOrigin: config.app.webOrigin,
  },
});
const domainContext = {
  app,
  pool,
  config,
  accountReadRehearsal,
  authorization,
  auth: localAuth,
  secureCookie: config.nodeEnv === "production",
};
registerWorkflowDomainRoutes(domainContext);
registerPlatformDomainRoutes({ ...domainContext, passwordHasher });
registerOperationsDomainRoutes({
  ...domainContext,
  crawlerWritesIsolated,
  runtimeTopologyService,
  redisResilienceService,
  mysqlResilienceService,
  fileResilienceService,
  crawlerSchedulerService,
  capacityBoundaryService,
});
let runtimeHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
let runtimeHealthProbeTimer: ReturnType<typeof setInterval> | undefined;
const publishRuntimeHeartbeat = async (status: "ready" | "stopped") => {
  const correlation = `runtime-${config.runtimeTopology.nodeId}-${Date.now()}`;
  await runtimeTopologyRepository.heartbeat({
    nodeId: config.runtimeTopology.nodeId,
    hostId: config.runtimeTopology.hostId,
    region: config.runtimeTopology.region,
    zone: config.runtimeTopology.zone,
    buildSha: config.app.buildSha,
    version: config.app.version,
    status,
    requestId: correlation,
    traceId: correlation,
    observedAt: new Date(),
  });
};
app.addHook("onClose", async () => {
  await providerHealthMonitor.stop();
  if (runtimeHeartbeatTimer) clearInterval(runtimeHeartbeatTimer);
  if (runtimeHealthProbeTimer) clearInterval(runtimeHealthProbeTimer);
  await publicRssRecovery.stop();
  await publicAmazonRecovery.stop();
  await publicLan1688Recovery.stop();
  await runtimeHealthProbeMonitor.stop();
  try {
    await publishRuntimeHeartbeat("stopped");
  } catch (error) {
    app.log.warn({ error }, "runtime topology stop heartbeat failed");
  }
  await redisStore.close();
  await pool.end();
});
const { host, port } = config.app;

try {
  const sourceCatalog = await providerSourceService.ensureCatalog();
  app.log.info({ sourceCatalog }, "automatic hotspot source catalog synchronized");
  await app.listen({ host, port });
  try {
    await publishRuntimeHeartbeat("ready");
  } catch (error) {
    if (config.nodeEnv === "production") throw error;
    app.log.warn({ error }, "runtime topology startup heartbeat unavailable outside production");
  }
  runtimeHeartbeatTimer = setInterval(() => {
    void publishRuntimeHeartbeat("ready").catch((error) =>
      app.log.warn({ error }, "runtime topology heartbeat failed"),
    );
  }, config.runtimeTopology.heartbeatMs);
  runtimeHeartbeatTimer.unref();
  void runtimeHealthProbeMonitor
    .runCycle()
    .catch((error) => app.log.warn({ error }, "runtime health probe cycle failed"));
  runtimeHealthProbeTimer = setInterval(() => {
    void runtimeHealthProbeMonitor
      .runCycle()
      .catch((error) => app.log.warn({ error }, "runtime health probe cycle failed"));
  }, config.runtimeTopology.healthProbeIntervalMs);
  runtimeHealthProbeTimer.unref();
  publicRssRecovery.start();
  providerHealthMonitor.start();
  publicAmazonRecovery.start();
  publicLan1688Recovery.start();
} catch (error) {
  app.log.error({ error }, "API startup failed");
  try {
    await app.close();
  } catch (closeError) {
    app.log.error({ error: closeError }, "API startup cleanup failed");
  }
  process.exitCode = 1;
}
