import type { Pool } from "mysql2/promise";
import type { RowDataPacket } from "mysql2/promise";
import type { RuntimeConfig } from "@scoutops/config";
import type { AuthorizationService } from "@scoutops/authorization";
import type { ProviderAdapterRegistry } from "@scoutops/provider-adapters";
import {
  AUTOMATIC_PROVIDER_SOURCE_HOSTS,
  createProviderSourceFetch,
} from "@scoutops/provider-sources";
import { AmazonPublicBrowserHealth } from "../amazon-public-browser-health.js";
import { ProviderAdapterService, type ProviderProbeContext } from "../provider-adapter-service.js";
import { MySqlProviderAdapterRepository } from "../mysql-provider-adapter-repository.js";
import { CrawlerSchedulerRepository } from "../crawler-scheduler-repository.js";
import {
  amazonPublicRecoveryTarget,
  amazonPublicHandoffRecoveryTarget,
  amazonAccountRecoveryTarget,
  resolveAmazonPublicRecoveryScope,
} from "../amazon-public-recovery.js";
import { lan1688RecoveryTarget } from "../lan-1688-recovery.js";
import { PublicRssRecovery } from "../public-rss-recovery.js";
import { ProviderHealthMonitor } from "../provider-health-monitor.js";

export async function resolveAmazonProbeScope(
  pool: Pool,
  authorization: Pick<AuthorizationService, "resolveSession">,
  context: ProviderProbeContext,
  systemActorId: string,
  retired: boolean,
) {
  if (!context.sessionId)
    return resolveAmazonPublicRecoveryScope(pool, systemActorId, context, retired);
  // The platform route already authenticated this actor and checked
  // provider:configure. Never take the account from request data.
  if (retired) return { accountId: context.actorId };
  const resolved = await authorization.resolveSession(context.actorId, context.sessionId);
  return {
    organizationId: resolved.context.organization_id,
    workspaceId: resolved.context.workspace_id,
  };
}

export function createProviderAdapterRuntime(
  pool: Pool,
  config: RuntimeConfig,
  providerAdapterRegistry: ProviderAdapterRegistry,
  authorization: AuthorizationService,
) {
  const retired = config.app.accountScopeMode === "retired";
  const mayRecover = async () => {
    if (!retired) return true;
    const [rows] = await pool.query<RowDataPacket[]>(
      "SELECT s.id FROM automatic_source_schedules s JOIN users u ON u.id=s.account_id AND u.status='active' WHERE s.is_enabled=1 AND NOT EXISTS (SELECT 1 FROM automatic_source_schedules restricted_schedule WHERE restricted_schedule.is_enabled=1 AND restricted_schedule.intake_scope<>'all') LIMIT 1",
    );
    return Boolean(rows[0]);
  };
  const captchaHandoff =
    config.providerAdapters.amazonHandoffRecoveryEnabled &&
    config.playwright.runTimeoutSeconds >= 600;
  const service = new ProviderAdapterService(
    new MySqlProviderAdapterRepository(pool),
    providerAdapterRegistry,
    undefined,
    config.providerAdapters.amazonBrowserProfileId
      ? (provider, context) =>
          new AmazonPublicBrowserHealth(
            pool,
            config,
            createProviderSourceFetch(
              config.providerAdapters.proxy,
              {},
              AUTOMATIC_PROVIDER_SOURCE_HOSTS,
            ),
            (c) =>
              resolveAmazonProbeScope(
                pool,
                authorization,
                c,
                config.automaticSources.systemActorId,
                retired,
              ),
          ).probe(provider, context)
      : undefined,
  );
  const publicRssRecovery = new PublicRssRecovery(
    pool,
    service,
    new CrawlerSchedulerRepository(pool, retired),
    {
      enabled: config.nodeEnv === "production" && config.providerAdapters.publicRssRecoveryEnabled,
      actorId: config.automaticSources.systemActorId,
      pollMs: config.providerAdapters.publicRssRecoveryPollMs,
      cooldownMs: config.providerAdapters.publicRssRecoveryCooldownMs,
    },
    undefined,
    (code) => console.warn("public_rss_auto_recovery_failed", code),
    (result) =>
      console.info(
        JSON.stringify({
          service: "product-scout-api",
          event: "public_rss_auto_recovery",
          observed_at: new Date().toISOString(),
          ...result,
        }),
      ),
    undefined,
    mayRecover,
  );
  const publicAmazonRecovery = new PublicRssRecovery(
    pool,
    service,
    new CrawlerSchedulerRepository(pool, retired),
    {
      enabled:
        config.nodeEnv === "production" &&
        config.providerAdapters.amazonPublicRecoveryEnabled &&
        Boolean(config.providerAdapters.amazonBrowserProfileId),
      actorId: config.automaticSources.systemActorId,
      pollMs: config.providerAdapters.amazonPublicRecoveryPollMs,
      cooldownMs: config.providerAdapters.amazonPublicRecoveryCooldownMs,
    },
    undefined,
    () => console.warn("amazon_public_auto_recovery_failed"),
    (result) =>
      console.info(
        JSON.stringify({
          service: "product-scout-api",
          event: "amazon_public_auto_recovery",
          observed_at: new Date().toISOString(),
          ...result,
        }),
      ),
    retired
      ? amazonAccountRecoveryTarget(captchaHandoff)
      : captchaHandoff
        ? amazonPublicHandoffRecoveryTarget
        : amazonPublicRecoveryTarget,
    mayRecover,
  );
  const publicLan1688Recovery = new PublicRssRecovery(
    pool,
    service,
    new CrawlerSchedulerRepository(pool, retired),
    {
      enabled:
        config.nodeEnv === "production" &&
        config.providerAdapters.lan1688RecoveryEnabled &&
        Boolean(config.providerAdapters.lan1688Token),
      actorId: config.automaticSources.systemActorId,
      pollMs: config.providerAdapters.lan1688RecoveryPollMs,
      cooldownMs: config.providerAdapters.lan1688RecoveryCooldownMs,
    },
    undefined,
    () => console.warn("lan_1688_auto_recovery_failed"),
    (result) =>
      console.info(
        JSON.stringify({
          service: "product-scout-api",
          event: "lan_1688_auto_recovery",
          observed_at: new Date().toISOString(),
          ...result,
        }),
      ),
    lan1688RecoveryTarget,
    mayRecover,
  );
  const providerHealthMonitor = new ProviderHealthMonitor(pool, service, {
    enabled: config.nodeEnv === "production" && config.providerAdapters.healthMonitorEnabled,
    actorId: config.automaticSources.systemActorId,
    pollMs: config.providerAdapters.healthMonitorPollMs,
    intervalMs: config.providerAdapters.healthMonitorIntervalMs,
  });
  return {
    service,
    publicRssRecovery,
    publicAmazonRecovery,
    publicLan1688Recovery,
    providerHealthMonitor,
  };
}
