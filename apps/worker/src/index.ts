import { loadRuntimeConfig } from "@scoutops/config";
import { PRIMARY_COST_APPROVER_EMAIL } from "@scoutops/auth";
import { Lan1688ImageSearch } from "./lan-1688-image-search.js";
import {
  assertAccountCutoverReady,
  COLLECTION_CLAIM_PAUSE_FILE,
  createCollectionClaimFence,
  createDatabasePool,
} from "@scoutops/database";
import { ProviderAdapterRegistry } from "@scoutops/provider-adapters";
import {
  AUTOMATIC_PROVIDER_SOURCE_HOSTS,
  createBuiltinSourceAdapters,
  createProviderSourceFetch,
} from "@scoutops/provider-sources";
import { createRedisConnection, ScopedRedisStore } from "@scoutops/redis";
import { MySqlAiAnalysisWorker } from "./ai-analysis-worker.js";
import {
  configuredAiStore,
  configuredIntelligenceClassifier,
  configuredAnalysisAdapter,
} from "./configured-ai-provider.js";
import { MySqlCompetitorTitleClassification } from "./competitor-title-classification.js";
import { ApprovalEscalationWorker } from "./approval-escalation-worker.js";
import {
  PendingMailProvider,
  processAuthDeliveryOnce,
  QqSmtpMailProvider,
} from "./auth-delivery-worker.js";
import { MySqlAuthenticatedBrowserJobClient } from "./authenticated-browser-job-client.js";
import { MySqlAutomaticSourceScheduler } from "./automatic-source-scheduler.js";
import { MySqlAutomaticSelectionEvaluationWorker } from "./automatic-selection-evaluation-worker.js";
import { AutomationWorker } from "./automation-worker.js";
import { projectBusinessTaskOnce } from "./business-task-projection-worker.js";
import {
  MySqlCollectionTaskWorkerRepository,
  processCollectionTaskOnce,
  ScopedRedisCollectionCoordinator,
} from "./collection-task-worker.js";
import { MySqlCompetitorMonitorWorker } from "./competitor-monitor-worker.js";
import { CoreCollectionProjectionWorker } from "./core-collection-projection-worker.js";
import { MySqlEvidencePersistence } from "./evidence-persistence.js";
import { NotificationOutboxWorker } from "./notification-outbox-worker.js";
import { MySqlOpportunityProfitWorker } from "./opportunity-profit-worker.js";
import { MySqlOpportunityRefreshWorker } from "./opportunity-refresh-worker.js";
import { MySqlOpportunityScoringWorker } from "./opportunity-scoring-worker.js";
import { ProviderSourceExecutor } from "./provider-source-executor.js";
import { QueueScheduler, createWorkerMaintenancePause } from "./queue-scheduler.js";
import { ReportExportWorker } from "./report-export-worker.js";
import { SingleHostResourceProbe } from "./single-host-resource-probe.js";
import { MySqlSourcingProjectionWorker } from "./sourcing-projection-worker.js";
import { MySqlTrendProjectionWorker } from "./trend-projection-worker.js";
import { WebhookDeliveryWorker } from "./webhook-delivery-worker.js";
import { assertWorkerDatabaseIsNotRehearsal, WorkerPollers } from "./worker-pollers.js";
import { workerQueues } from "./worker-queue-registry.js";
import { logWorkerHeartbeat, WorkerSchedulerStateWriter } from "./worker-scheduler-state.js";

const config = loadRuntimeConfig(process.env, "worker");
assertWorkerDatabaseIsNotRehearsal(config.database.name);
const pool = createDatabasePool(config);
if (config.app.accountScopeMode === "retired") {
  await assertAccountCutoverReady(config, pool, PRIMARY_COST_APPROVER_EMAIL).catch(
    async (error) => {
      await pool.end().catch(() => undefined);
      throw error;
    },
  );
}
const redisClient = createRedisConnection(config);
const redisStore = new ScopedRedisStore(redisClient);
const providerFetch = createProviderSourceFetch(
  config.providerAdapters.proxy,
  {},
  AUTOMATIC_PROVIDER_SOURCE_HOSTS,
);
const registry = new ProviderAdapterRegistry({
  healthTimeoutMs: config.providerAdapters.healthTimeoutMs,
  maxResponseBytes: config.providerAdapters.maxResponseBytes,
  maxItemsPerBatch: config.providerAdapters.maxItemsPerBatch,
});
for (const adapter of createBuiltinSourceAdapters(providerFetch)) registry.register(adapter);

const collectionRepository = new MySqlCollectionTaskWorkerRepository(pool);
const collectionClaimFence =
  config.nodeEnv === "production"
    ? createCollectionClaimFence(COLLECTION_CLAIM_PAUSE_FILE, () => pool.getConnection())
    : undefined;
const collectionResourceProbe = new SingleHostResourceProbe(
  config.storage.evidenceRoot,
  config.crawlerScheduler,
);
const coordinator = new ScopedRedisCollectionCoordinator(redisStore);
const executor = new ProviderSourceExecutor(
  pool,
  registry,
  new MySqlEvidencePersistence(pool, config.storage.evidenceRoot, config.evidence.maxRawBytes),
  config.identity.workerId,
  new MySqlAuthenticatedBrowserJobClient(
    pool,
    500,
    undefined,
    config.playwright.runTimeoutSeconds * 1000,
    config.providerAdapters.amazonPublicDeliveryPostalCode,
  ),
  providerFetch,
  new Lan1688ImageSearch(
    config.providerAdapters.lan1688Token,
    config.providerAdapters.lan1688TimeoutMs,
  ),
  new MySqlCompetitorTitleClassification(
    pool,
    configuredIntelligenceClassifier(
      configuredAiStore(config),
      Math.min(config.collectionTasks.leaseSeconds * 500, 60_000),
    ),
    config.identity.workerId,
  ),
  Boolean(config.providerAdapters.amazonBrowserProfileId),
);
const trendProjection = new MySqlTrendProjectionWorker(
  pool,
  config.identity.workerId,
  Math.max(config.trends.projectionLeaseSeconds, Math.ceil(config.ai.timeoutMs / 1000) + 30),
  () => new Date(),
  configuredIntelligenceClassifier(
    configuredAiStore(config),
    (Math.max(config.trends.projectionLeaseSeconds, Math.ceil(config.ai.timeoutMs / 1000) + 30) -
      30) *
      1000,
  ),
  config.competitorMonitor.refreshIntervalSeconds,
  config.automaticSources.queueBacklogLimit,
);
const opportunityRefresh = new MySqlOpportunityRefreshWorker(
  pool,
  config.identity.workerId,
  config.opportunities.refreshLeaseSeconds,
);
const opportunityScoring = new MySqlOpportunityScoringWorker(
  pool,
  config.identity.workerId,
  config.scoring.leaseSeconds,
);
const opportunityProfit = new MySqlOpportunityProfitWorker(
  pool,
  config.identity.workerId,
  config.profit.leaseSeconds,
);
const competitorMonitor = new MySqlCompetitorMonitorWorker(
  pool,
  config.identity.workerId,
  config.competitorMonitor.leaseSeconds,
);
const sourcingProjection = new MySqlSourcingProjectionWorker(
  pool,
  config.identity.workerId,
  config.sourcing.leaseSeconds,
);
const aiAnalysis = new MySqlAiAnalysisWorker(
  pool,
  config.identity.workerId,
  config.ai.leaseSeconds,
  config.ai.retryLimit,
  configuredAnalysisAdapter(configuredAiStore(config), config.ai.leaseSeconds * 500),
);
const approvalEscalation = new ApprovalEscalationWorker(
  pool,
  config.identity.workerId,
  config.approvals.escalationLeaseSeconds,
);
const notificationOutbox = new NotificationOutboxWorker(
  pool,
  config.notifications.outboxLeaseSeconds,
  config.notifications.retryLimit,
);
const authMailProvider =
  config.authEmail.deliveryMode === "qq_smtp"
    ? new QqSmtpMailProvider({
        username: config.authEmail.qqSmtpUsername,
        authCode: config.authEmail.qqSmtpAuthCode,
        fromName: config.authEmail.fromName,
        webOrigin: config.app.webOrigin,
        timeoutMs: config.authEmail.timeoutMs,
      })
    : new PendingMailProvider();
const automation = new AutomationWorker(
  pool,
  config.identity.workerId,
  config.automations.leaseSeconds,
  config.automations.retryLimit,
);
const reportExports = new ReportExportWorker(
  pool,
  config.identity.workerId,
  config.reports.exportRoot,
  config.reports.leaseSeconds,
  config.reports.retryLimit,
  config.reports.maxRows,
);
const webhookDeliveries = new WebhookDeliveryWorker(pool, {
  workerId: config.identity.workerId,
  masterKey: config.security.credentialsMasterKey,
  leaseSeconds: config.openPlatform.webhookLeaseSeconds,
  timeoutMs: config.openPlatform.webhookTimeoutMs,
  retrySeconds: [60, 300, 900],
});
const automaticSourceScheduler = new MySqlAutomaticSourceScheduler(
  pool,
  config.automaticSources.batchSize,
  undefined,
  {
    systemActorId: config.automaticSources.systemActorId,
    tenantActiveTaskBudget: config.automaticSources.tenantActiveTaskBudget,
    queueBacklogLimit: config.automaticSources.queueBacklogLimit,
  },
);
const automaticSelectionEvaluation = new MySqlAutomaticSelectionEvaluationWorker(
  pool,
  config.identity.workerId,
  config.automaticSources.systemActorId,
  config.automaticSelection.leaseSeconds,
  undefined,
  configuredIntelligenceClassifier(
    configuredAiStore(config),
    config.automaticSelection.leaseSeconds * 500,
  ),
);
const coreCollectionProjection = new CoreCollectionProjectionWorker(
  pool,
  config.identity.workerId,
  () => new Date(),
  config.automaticSources.queueBacklogLimit,
);
const pollers = new WorkerPollers();
const schedulerStateWriter = new WorkerSchedulerStateWriter(
  config.runtime.workerSchedulerStateFile,
);
let scheduler: QueueScheduler | null = null;

const persistSchedulerState = () =>
  scheduler ? schedulerStateWriter.writeBestEffort(scheduler.snapshot()) : Promise.resolve();

const heartbeat = () => {
  logWorkerHeartbeat(
    pollers.isStopping,
    config.identity.workerId,
    registry.describe().map((item) => item.key),
    scheduler?.snapshot() ?? null,
    config.configFingerprint,
  );
  void persistSchedulerState();
};

const queues = workerQueues(
  [
    [
      "collection_tasks",
      config.collectionTasks.pollMs,
      pollers.create("collection_tasks", async (signal) => {
        await redisStore.connect();
        return processCollectionTaskOnce({
          repository: collectionRepository,
          coordinator,
          executor,
          workerId: config.identity.workerId,
          leaseSeconds: config.collectionTasks.leaseSeconds,
          ...(collectionClaimFence ? { claimFence: collectionClaimFence } : {}),
          signal,
          resourceProbe: collectionResourceProbe,
        });
      }),
    ],
    [
      "auth_delivery",
      config.auth.outboxPollMs,
      pollers.create(
        "auth_delivery",
        () =>
          processAuthDeliveryOnce({
            pool,
            workerId: config.identity.workerId,
            masterKey: config.security.credentialsMasterKey,
            provider: authMailProvider,
          }),
        { enabled: () => Boolean(config.security.credentialsMasterKey) },
      ),
    ],
    [
      "business_task_projection",
      config.businessTasks.pollMs,
      pollers.create("business_task_projection", () =>
        projectBusinessTaskOnce(
          pool,
          config.identity.workerId,
          config.businessTasks.leaseSeconds,
          config,
        ),
      ),
    ],
    [
      "approval_escalation",
      config.approvals.escalationPollMs,
      pollers.create("approval_escalation", () => approvalEscalation.processOnce()),
    ],
    [
      "notification_outbox",
      config.notifications.outboxPollMs,
      pollers.create("notification_outbox", () => notificationOutbox.processOnce()),
    ],
    [
      "webhook_deliveries",
      config.openPlatform.webhookPollMs,
      pollers.create("webhook_deliveries", () => webhookDeliveries.runOnce(), {
        enabled: () => Boolean(config.security.credentialsMasterKey),
        logResult: false,
      }),
    ],
    [
      "automatic_selection_evaluation",
      config.automaticSelection.pollMs,
      pollers.create("automatic_selection_evaluation", () =>
        automaticSelectionEvaluation.processOnce(),
      ),
    ],
    [
      "opportunity_refresh",
      config.opportunities.refreshPollMs,
      pollers.create("opportunity_refresh", () => opportunityRefresh.processOnce()),
    ],
    [
      "opportunity_scoring",
      config.scoring.pollMs,
      pollers.create("opportunity_scoring", () => opportunityScoring.processOnce()),
    ],
    [
      "opportunity_profit",
      config.profit.pollMs,
      pollers.create("opportunity_profit", () => opportunityProfit.processOnce()),
    ],
    [
      "competitor_monitor",
      config.competitorMonitor.pollMs,
      pollers.create("competitor_monitor", () => competitorMonitor.processOnce()),
    ],
    [
      "sourcing_projection",
      config.sourcing.pollMs,
      pollers.create("sourcing_projection", () => sourcingProjection.processOnce()),
    ],
    [
      "trend_projection",
      config.trends.projectionPollMs,
      pollers.create("trend_projection", () => trendProjection.processOnce()),
    ],
    [
      "ai_analysis",
      config.ai.pollMs,
      pollers.create("ai_analysis", () => aiAnalysis.processOnce()),
    ],
    [
      "report_exports",
      config.reports.pollMs,
      pollers.create("report_exports", () => reportExports.processOnce()),
    ],
    [
      "automation_rules",
      config.automations.pollMs,
      pollers.create("automation_rules", () => automation.processOnce()),
    ],
    [
      "core_collection_projection",
      2_000,
      pollers.create("core_collection_projection", () => coreCollectionProjection.processOnce()),
    ],
    [
      "automatic_rule_sources",
      config.automaticSources.pollMs,
      pollers.create("automatic_rule_sources", () => automaticSourceScheduler.processRuleOnce()),
    ],
    [
      "automatic_full_sources",
      config.automaticSources.pollMs,
      pollers.create("automatic_full_sources", () => automaticSourceScheduler.processFullOnce()),
    ],
  ],
  config.playwright.runTimeoutSeconds * 1000,
);

scheduler = new QueueScheduler({
  ...(config.nodeEnv === "production"
    ? { dispatchPaused: createWorkerMaintenancePause(COLLECTION_CLAIM_PAUSE_FILE) }
    : {}),
  maxConcurrency: config.runtime.workerMaxConcurrency,
  tickMs: config.runtime.workerSchedulerTickMs,
  onSnapshot: (snapshot) => schedulerStateWriter.write(snapshot),
  onSnapshotError: (error) =>
    console.error(
      JSON.stringify({
        service: "product-scout-worker",
        status: "scheduler_state_write_failed",
        error: error instanceof Error ? error.message.slice(0, 240) : "unknown",
        observed_at: new Date().toISOString(),
      }),
    ),
});
for (const queue of queues) {
  // Historical analyses remain readable, but the legacy generation job needs retired scope columns.
  if (config.app.accountScopeMode === "retired" && queue.name === "ai_analysis") continue;
  scheduler.register(queue);
}
scheduler.start();
heartbeat();
const heartbeatTimer = setInterval(heartbeat, config.runtime.workerHeartbeatMs);

const stop = async (signal: string) => {
  if (pollers.isStopping) return;
  pollers.requestStop();
  clearInterval(heartbeatTimer);
  await scheduler?.stop();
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
process.once("SIGTERM", () => void stop("SIGTERM"));
process.once("SIGINT", () => void stop("SIGINT"));
