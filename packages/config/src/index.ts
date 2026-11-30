import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

export type RuntimeTarget = "api" | "worker";
export class ConfigError extends Error {
  readonly code = "invalid_runtime_config";
  constructor(
    readonly key: string,
    message: string,
  ) {
    super(`${key}: ${message}`);
    this.name = "ConfigError";
  }
}
export interface RuntimeConfig {
  target: RuntimeTarget;
  nodeEnv: "development" | "test" | "production";
  app: {
    host: string;
    port: number;
    version: string;
    buildSha: string;
    webOrigin: string;
    accountScopeMode?: "retired";
  };
  database: {
    host: string;
    port: number;
    name: string;
    user: string;
    password: string;
    writeHost?: string;
    readHost?: string;
  };
  redis: {
    host: string;
    port: number;
    password: string;
    connectTimeoutMs: number;
  };
  redisResilience: {
    memoryWarningBasisPoints: number;
    memoryStopBasisPoints: number;
    connectionWarningBasisPoints: number;
    connectionStopBasisPoints: number;
    productionEvidenceFile: string;
    maximumEvidenceAgeMinutes: number;
  };
  mysqlResilience: {
    connectionWarningBasisPoints: number;
    connectionStopBasisPoints: number;
    dataWarningBasisPoints: number;
    dataStopBasisPoints: number;
    slowQueryWarningPerMinute: number;
    slowQueryStopPerMinute: number;
    bufferPoolHitWarningBasisPoints: number;
    maximumRecoveryDrillAgeDays: number;
    maximumRpoMinutes: number;
    maximumRtoMinutes: number;
    productionEvidenceFile: string;
    maximumEvidenceAgeMinutes: number;
  };
  fileResilience: {
    usageWarningBasisPoints: number;
    usageStopBasisPoints: number;
    checksumSampleLimit: number;
    maximumRecoveryDrillAgeDays: number;
    productionEvidenceFile: string;
    maximumEvidenceAgeMinutes: number;
  };
  crawlerScheduler: {
    maximumWorkers: 1;
    maximumCrawlers: 1;
    maximumProviderConcurrency: 1;
    maximumLoadBasisPoints: number;
    minimumAvailableMemoryMb: number;
    minimumFreeDiskMb: number;
    staleAfterSeconds: number;
    productionEvidenceFile: string;
    maximumEvidenceAgeMinutes: number;
  };
  capacityBoundary: {
    readP95StopMs: number;
    writeP95StopMs: number;
    errorRateStopBasisPoints: number;
    asyncLagStopSeconds: number;
    productionEvidenceFile: string;
    maximumEvidenceAgeMinutes: number;
    stageSeconds: number;
  };
  ai: {
    baseUrl: string;
    model: string;
    apiKey: string;
    timeoutMs: number;
    retryLimit: number;
    pollMs: number;
    leaseSeconds: number;
  };
  storage: {
    evidenceRoot: string;
    exportRoot: string;
    runtimeTempRoot: string;
    credentialTempRoot: string;
  };
  security: {
    sessionSecret: string;
    credentialsMasterKey: string;
    credentialsMasterKeyVersion: string;
    evidenceDownloadSigningKey: string;
    releaseProbeSigningKey: string;
    crawlerServiceToken: string;
  };
  providerAdapters: {
    healthMonitorEnabled: boolean;
    healthMonitorPollMs: number;
    healthMonitorIntervalMs: number;
    amazonPublicRecoveryEnabled: boolean;
    amazonHandoffRecoveryEnabled: boolean;
    amazonPublicRecoveryPollMs: number;
    amazonPublicRecoveryCooldownMs: number;
    publicRssRecoveryEnabled: boolean;
    publicRssRecoveryPollMs: number;
    publicRssRecoveryCooldownMs: number;
    amazonBrowserProfileId: string;
    amazonPublicDeliveryPostalCode: string;
    amazonBrowserNavigationTimeoutMs: number;
    amazonBrowserNavigationTransport: "browser" | "request";
    lan1688RecoveryEnabled: boolean;
    lan1688RecoveryPollMs: number;
    lan1688RecoveryCooldownMs: number;
    lan1688Token: string;
    lan1688TimeoutMs: number;
    healthTimeoutMs: number;
    maxResponseBytes: number;
    maxItemsPerBatch: number;
    proxy?: {
      url: string;
      username: string;
      password: string;
      connectTimeoutMs: number;
    };
  };
  playwright: {
    browser: "chromium";
    executablePath?: string;
    headless: boolean;
    navigationTimeoutMs: number;
    actionTimeoutMs: number;
    runTimeoutSeconds: number;
    maxPages: number;
    maxScrolls: number;
    maxDetails: number;
    maxArchiveBytes: number;
    maxExtractedBytes: number;
    maxArchiveFiles: number;
  };
  auth: {
    argon2MemoryKib: number;
    argon2TimeCost: number;
    argon2Parallelism: number;
    passwordMinLength: number;
    passwordMaxLength: number;
    sessionTtlMinutes: number;
    actionTokenTtlMinutes: number;
    maxFailedAttempts: number;
    lockMinutes: number;
    outboxPollMs: number;
  };
  authEmail: {
    deliveryMode: "placeholder" | "qq_smtp";
    qqSmtpUsername: string;
    qqSmtpAuthCode: string;
    fromName: string;
    timeoutMs: number;
  };
  mfa: {
    issuer: string;
    totpPeriodSeconds: number;
    totpDigits: number;
    totpWindow: number;
    challengeTtlMinutes: number;
    maxAttempts: number;
    recoveryCodeCount: number;
  };
  identity: { workerId: string; crawlerId: string; crawlerActorId: string };
  runtime: {
    workerHeartbeatMs: number;
    crawlerHeartbeatSeconds: number;
    workerMaxConcurrency: number;
    workerSchedulerTickMs: number;
    workerSchedulerStateFile: string;
    workerSchedulerStaleAfterMs: number;
  };
  runtimeTopology: {
    mode: "single_host";
    nodeId: string;
    hostId: string;
    region: string;
    zone: string;
    heartbeatMs: number;
    staleAfterMs: number;
    restartAlertThreshold: number;
    healthProbeIntervalMs: number;
    healthProbeTimeoutMs: number;
    healthProbeWindowMinutes: number;
    healthProbeRetentionHours: number;
    supervisorStateFile: string;
    productionEvidenceFile: string;
  };
  collectionTasks: { pollMs: number; leaseSeconds: number };
  automaticSources: {
    pollMs: number;
    batchSize: number;
    tenantActiveTaskBudget: number;
    queueBacklogLimit: number;
    systemActorId: string;
  };
  automaticSelection: { pollMs: number; leaseSeconds: number };
  trends: { projectionPollMs: number; projectionLeaseSeconds: number };
  opportunities: { refreshPollMs: number; refreshLeaseSeconds: number };
  scoring: { pollMs: number; leaseSeconds: number };
  profit: { pollMs: number; leaseSeconds: number };
  competitorMonitor: { pollMs: number; leaseSeconds: number; refreshIntervalSeconds: number };
  sourcing: { pollMs: number; leaseSeconds: number };
  businessTasks: { pollMs: number; leaseSeconds: number };
  approvals: { escalationPollMs: number; escalationLeaseSeconds: number };
  notifications: {
    outboxPollMs: number;
    outboxLeaseSeconds: number;
    retryLimit: number;
    emailDeliveryMode: "placeholder";
  };
  realtime: {
    pollMs: number;
    heartbeatMs: number;
    replayLimit: number;
    maxConnectionSeconds: number;
    maxConnections: number;
  };
  automations: {
    pollMs: number;
    leaseSeconds: number;
    retryLimit: number;
    defaultRateLimit: number;
  };
  reports: {
    pollMs: number;
    leaseSeconds: number;
    retryLimit: number;
    exportTtlHours: number;
    maxRows: number;
    exportRoot: string;
  };
  organizationAdmin: {
    invitationTtlHours: number;
    tokenDefaultTtlDays: number;
    tokenMaxActive: number;
  };
  platformDashboard: {
    defaultWindow: "15m" | "24h" | "7d" | "30d";
    queueWarning: number;
    errorLimit: number;
    apiCoverageReportFile: string;
  };
  collectionConsole: { recentLimit: number };
  securityOperations: { defaultWindow: "24h" | "7d" | "30d"; recentLimit: number };
  openPlatform: {
    clientTtlDays: number;
    defaultQuotaPerMinute: number;
    maxQuotaPerMinute: number;
    timestampToleranceSeconds: number;
    nonceTtlSeconds: number;
    webhookPollMs: number;
    webhookLeaseSeconds: number;
    webhookTimeoutMs: number;
  };
  commercial: { recentLimit: number };
  backupRecovery: {
    primaryRegion: string;
    recoveryRegion: string;
    rpoMinutes: number;
    rtoMinutes: number;
    maximumDrillAgeDays: number;
  };
  releaseRollout: {
    minimumObservationSeconds: number;
    maximumEvidenceAgeMinutes: number;
    errorRateStopPercent: number;
    readP95StopMs: number;
    writeP95StopMs: number;
    asyncLagStopSeconds: number;
    probeTimestampToleranceSeconds: number;
    lockName: string;
    sourceLocalSha: string;
    sourceRemoteSha: string;
    sourceRemoteBranch: string;
    sourceRepository: string;
    sourceMigrationVersion: string;
  };
  selectionAcceptance: { deadlineMs: number };
  evidence: { maxRawBytes: number; downloadGrantSeconds: number };
  configFingerprint: string;
}
export interface PlatformSeedConfig {
  email: string;
  password: string;
}
const text = (env: NodeJS.ProcessEnv, key: string, fallback = "") => env[key]?.trim() || fallback;
function integer(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number) {
  const value = Number(text(env, key, String(fallback)));
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new ConfigError(key, `must be an integer from ${min} to ${max}`);
  return value;
}
function httpUrl(env: NodeJS.ProcessEnv, key: string, fallback: string) {
  try {
    const value = new URL(text(env, key, fallback));
    if (!["http:", "https:"].includes(value.protocol)) throw new Error();
    return value.toString().replace(/\/$/, "");
  } catch {
    throw new ConfigError(key, "must be an absolute http(s) URL");
  }
}
function providerProxy(env: NodeJS.ProcessEnv) {
  const rawUrl = text(env, "PROVIDER_PROXY_URL"),
    username = text(env, "PROVIDER_PROXY_USERNAME"),
    password = env.PROVIDER_PROXY_PASSWORD ?? "",
    connectTimeoutMs = integer(env, "PROVIDER_PROXY_CONNECT_TIMEOUT_MS", 5000, 100, 10000);
  if (!rawUrl) {
    if (username || password)
      throw new ConfigError(
        "PROVIDER_PROXY_URL",
        "is required when Provider proxy credentials are configured",
      );
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConfigError("PROVIDER_PROXY_URL", "must be an absolute HTTP URL");
  }
  if (
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  )
    throw new ConfigError(
      "PROVIDER_PROXY_URL",
      "must be an HTTP origin without credentials, path, query or fragment",
    );
  if (!username)
    throw new ConfigError("PROVIDER_PROXY_USERNAME", "is required when Provider proxy is enabled");
  if (!password)
    throw new ConfigError("PROVIDER_PROXY_PASSWORD", "is required when Provider proxy is enabled");
  return { url: url.toString(), username, password, connectTimeoutMs };
}
function secret(env: NodeJS.ProcessEnv, key: string, production: boolean, minimum: number) {
  const value = text(env, key);
  if (production && value.length < minimum)
    throw new ConfigError(key, `must contain at least ${minimum} characters in production`);
  return value;
}
export function loadRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
  target: RuntimeTarget = "api",
  cwd = process.cwd(),
): RuntimeConfig {
  const rawNodeEnv = text(env, "NODE_ENV", "development");
  if (!["development", "test", "production"].includes(rawNodeEnv))
    throw new ConfigError("NODE_ENV", "must be development, test or production");
  const nodeEnv = rawNodeEnv as RuntimeConfig["nodeEnv"];
  const production = nodeEnv === "production";
  const accountScopeMode = text(env, "ACCOUNT_SCOPE_MODE", "legacy");
  if (accountScopeMode !== "legacy" && (accountScopeMode !== "retired" || !production))
    throw new ConfigError(
      "ACCOUNT_SCOPE_MODE",
      "must be legacy, or retired in a coordinated production cutover",
    );
  const evidenceRoot = resolve(cwd, text(env, "EVIDENCE_ROOT", "./runtime/evidence"));
  const exportRoot = resolve(cwd, text(env, "EXPORT_ROOT", "./runtime/exports"));
  const runtimeTempRoot = resolve(cwd, text(env, "RUNTIME_TMP_ROOT", "./runtime/tmp"));
  const credentialTempRoot = resolve(
    cwd,
    text(env, "CREDENTIAL_TEMP_ROOT", "./runtime/credential-tmp"),
  );
  const playwrightExecutablePath = text(env, "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH");
  const amazonBrowserProfileId = text(env, "AMAZON_PUBLIC_BROWSER_PROFILE_ID");
  const amazonPublicDeliveryPostalCode = text(env, "AMAZON_PUBLIC_DELIVERY_POSTAL_CODE", "94404");
  if (!/^\d{5}$/.test(amazonPublicDeliveryPostalCode))
    throw new ConfigError(
      "AMAZON_PUBLIC_DELIVERY_POSTAL_CODE",
      "must be a five-digit US observation postal code",
    );
  if (
    amazonBrowserProfileId &&
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
      amazonBrowserProfileId,
    )
  )
    throw new ConfigError(
      "AMAZON_PUBLIC_BROWSER_PROFILE_ID",
      "must be an existing anonymous profile UUID",
    );
  const authEmailDeliveryMode = text(env, "AUTH_EMAIL_DELIVERY_MODE", "placeholder");
  if (authEmailDeliveryMode !== "placeholder" && authEmailDeliveryMode !== "qq_smtp")
    throw new ConfigError("AUTH_EMAIL_DELIVERY_MODE", "must be placeholder or qq_smtp");
  const qqSmtpUsername = text(env, "QQ_SMTP_USERNAME");
  const qqSmtpAuthCode = text(env, "QQ_SMTP_AUTH_CODE");
  const authEmailFromName = text(env, "AUTH_EMAIL_FROM_NAME", "ScoutOps");
  if (authEmailFromName.length > 80 || /[\r\n]/.test(authEmailFromName))
    throw new ConfigError("AUTH_EMAIL_FROM_NAME", "must be a single line of at most 80 characters");
  if (authEmailDeliveryMode === "qq_smtp") {
    if (!/^[^\s@]+@qq\.com$/i.test(qqSmtpUsername))
      throw new ConfigError(
        "QQ_SMTP_USERNAME",
        "must be a QQ Mail address when qq_smtp is enabled",
      );
    if (!/^[A-Za-z]{16}$/.test(qqSmtpAuthCode))
      throw new ConfigError(
        "QQ_SMTP_AUTH_CODE",
        "must be the 16-character QQ Mail authorization code when qq_smtp is enabled",
      );
  }
  if (playwrightExecutablePath && !isAbsolute(playwrightExecutablePath))
    throw new ConfigError("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH", "must be an absolute path");
  if (evidenceRoot === exportRoot)
    throw new ConfigError("EXPORT_ROOT", "must not equal EVIDENCE_ROOT");
  if (runtimeTempRoot === evidenceRoot || runtimeTempRoot === exportRoot)
    throw new ConfigError("RUNTIME_TMP_ROOT", "must not equal EVIDENCE_ROOT or EXPORT_ROOT");
  const configuredProviderProxy = providerProxy(env);
  const base = {
    target,
    nodeEnv,
    app: {
      host: text(env, "APP_HOST", "127.0.0.1"),
      port: integer(env, "APP_PORT", 4101, 1, 65535),
      version: text(env, "APP_VERSION", "0.1.0"),
      buildSha: text(env, "BUILD_SHA", "development"),
      webOrigin: httpUrl(env, "WEB_ORIGIN", "http://127.0.0.1:5173"),
      ...(accountScopeMode === "retired" ? { accountScopeMode: "retired" as const } : {}),
    },
    database: {
      host: text(env, "DB_HOST", "127.0.0.1"),
      port: integer(env, "DB_PORT", 3306, 1, 65535),
      name: text(env, "DB_NAME", "product_scout"),
      user: text(env, "DB_USER", "product_scout"),
      password: secret(env, "DB_PASSWORD", production, 12),
      ...(text(env, "DB_WRITE_HOST") ? { writeHost: text(env, "DB_WRITE_HOST") } : {}),
      ...(text(env, "DB_READ_HOST") ? { readHost: text(env, "DB_READ_HOST") } : {}),
    },
    redis: {
      host: text(env, "REDIS_HOST", "127.0.0.1"),
      port: integer(env, "REDIS_PORT", 6379, 1, 65535),
      password: text(env, "REDIS_PASSWORD"),
      connectTimeoutMs: integer(env, "REDIS_CONNECT_TIMEOUT_MS", 3000, 100, 30000),
    },
    redisResilience: {
      memoryWarningBasisPoints: integer(env, "REDIS_MEMORY_WARNING_PERCENT", 75, 1, 99) * 100,
      memoryStopBasisPoints: integer(env, "REDIS_MEMORY_STOP_PERCENT", 90, 2, 100) * 100,
      connectionWarningBasisPoints:
        integer(env, "REDIS_CONNECTION_WARNING_PERCENT", 75, 1, 99) * 100,
      connectionStopBasisPoints: integer(env, "REDIS_CONNECTION_STOP_PERCENT", 90, 2, 100) * 100,
      productionEvidenceFile: resolve(
        cwd,
        text(
          env,
          "REDIS_RESILIENCE_PRODUCTION_EVIDENCE_FILE",
          "./.artifacts/verification/m08-02-redis-resilience-production-evidence.json",
        ),
      ),
      maximumEvidenceAgeMinutes: integer(
        env,
        "REDIS_RESILIENCE_EVIDENCE_MAX_AGE_MINUTES",
        60,
        1,
        1440,
      ),
    },
    mysqlResilience: {
      connectionWarningBasisPoints:
        integer(env, "MYSQL_CONNECTION_WARNING_PERCENT", 75, 1, 99) * 100,
      connectionStopBasisPoints: integer(env, "MYSQL_CONNECTION_STOP_PERCENT", 90, 2, 100) * 100,
      dataWarningBasisPoints: integer(env, "MYSQL_DATA_WARNING_PERCENT", 75, 1, 99) * 100,
      dataStopBasisPoints: integer(env, "MYSQL_DATA_STOP_PERCENT", 90, 2, 100) * 100,
      slowQueryWarningPerMinute: integer(env, "MYSQL_SLOW_QUERY_WARNING_PER_MINUTE", 5, 0, 100000),
      slowQueryStopPerMinute: integer(env, "MYSQL_SLOW_QUERY_STOP_PER_MINUTE", 20, 1, 100000),
      bufferPoolHitWarningBasisPoints:
        integer(env, "MYSQL_BUFFER_POOL_HIT_WARNING_PERCENT", 99, 1, 100) * 100,
      maximumRecoveryDrillAgeDays: integer(env, "MYSQL_RECOVERY_DRILL_MAX_AGE_DAYS", 90, 1, 365),
      maximumRpoMinutes: integer(env, "MYSQL_RECOVERY_RPO_MAX_MINUTES", 15, 1, 1440),
      maximumRtoMinutes: integer(env, "MYSQL_RECOVERY_RTO_MAX_MINUTES", 240, 1, 10080),
      productionEvidenceFile: resolve(
        cwd,
        text(
          env,
          "MYSQL_RESILIENCE_PRODUCTION_EVIDENCE_FILE",
          "./.artifacts/verification/m08-03-mysql-resilience-production-evidence.json",
        ),
      ),
      maximumEvidenceAgeMinutes: integer(
        env,
        "MYSQL_RESILIENCE_EVIDENCE_MAX_AGE_MINUTES",
        60,
        1,
        1440,
      ),
    },
    fileResilience: {
      usageWarningBasisPoints: integer(env, "FILE_STORAGE_WARNING_PERCENT", 75, 1, 99) * 100,
      usageStopBasisPoints: integer(env, "FILE_STORAGE_STOP_PERCENT", 90, 2, 100) * 100,
      checksumSampleLimit: integer(env, "FILE_STORAGE_CHECKSUM_SAMPLE_LIMIT", 20, 1, 100),
      maximumRecoveryDrillAgeDays: integer(
        env,
        "FILE_STORAGE_RECOVERY_DRILL_MAX_AGE_DAYS",
        90,
        1,
        365,
      ),
      productionEvidenceFile: resolve(
        cwd,
        text(
          env,
          "FILE_STORAGE_PRODUCTION_EVIDENCE_FILE",
          "./.artifacts/verification/m08-04-file-resilience-production-evidence.json",
        ),
      ),
      maximumEvidenceAgeMinutes: integer(env, "FILE_STORAGE_EVIDENCE_MAX_AGE_MINUTES", 60, 1, 1440),
    },
    crawlerScheduler: {
      maximumWorkers: 1 as const,
      maximumCrawlers: 1 as const,
      maximumProviderConcurrency: 1 as const,
      maximumLoadBasisPoints: integer(env, "CRAWLER_SCHEDULER_MAX_LOAD_PERCENT", 85, 1, 100) * 100,
      minimumAvailableMemoryMb: integer(
        env,
        "CRAWLER_SCHEDULER_MIN_AVAILABLE_MEMORY_MB",
        1024,
        128,
        1048576,
      ),
      minimumFreeDiskMb: integer(env, "CRAWLER_SCHEDULER_MIN_FREE_DISK_MB", 4096, 128, 1073741824),
      staleAfterSeconds: integer(env, "CRAWLER_SCHEDULER_STALE_AFTER_SECONDS", 90, 30, 600),
      productionEvidenceFile: resolve(
        cwd,
        text(
          env,
          "CRAWLER_SCHEDULER_PRODUCTION_EVIDENCE_FILE",
          "./.artifacts/verification/m08-05-crawler-scheduler-production-evidence.json",
        ),
      ),
      maximumEvidenceAgeMinutes: integer(
        env,
        "CRAWLER_SCHEDULER_EVIDENCE_MAX_AGE_MINUTES",
        60,
        1,
        1440,
      ),
    },
    capacityBoundary: {
      readP95StopMs: integer(env, "CAPACITY_BOUNDARY_READ_P95_MS", 300, 1, 60000),
      writeP95StopMs: integer(env, "CAPACITY_BOUNDARY_WRITE_P95_MS", 600, 1, 60000),
      errorRateStopBasisPoints:
        integer(env, "CAPACITY_BOUNDARY_ERROR_RATE_PERCENT", 1, 1, 100) * 100,
      asyncLagStopSeconds: integer(env, "CAPACITY_BOUNDARY_ASYNC_LAG_SECONDS", 60, 1, 86400),
      productionEvidenceFile: resolve(
        cwd,
        text(
          env,
          "CAPACITY_BOUNDARY_PRODUCTION_EVIDENCE_FILE",
          "./.artifacts/verification/m08-06-capacity-boundary-production-evidence.json",
        ),
      ),
      maximumEvidenceAgeMinutes: integer(
        env,
        "CAPACITY_BOUNDARY_EVIDENCE_MAX_AGE_MINUTES",
        60,
        1,
        1440,
      ),
      stageSeconds: integer(env, "CAPACITY_BOUNDARY_STAGE_SECONDS", 60, 60, 3600),
    },
    ai: {
      baseUrl: httpUrl(env, "AI_BASE_URL", "http://192.168.1.203:8588/v1"),
      model: text(env, "AI_MODEL", "Qwen3.5-9B-AWQ-4bit"),
      apiKey: text(env, "AI_API_KEY"),
      timeoutMs: integer(env, "AI_TIMEOUT_MS", 30000, 1000, 300000),
      retryLimit: integer(env, "AI_RETRY_LIMIT", 3, 0, 10),
      pollMs: integer(env, "AI_ANALYSIS_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "AI_ANALYSIS_LEASE_SECONDS", 120, 30, 3600),
    },
    storage: { evidenceRoot, exportRoot, runtimeTempRoot, credentialTempRoot },
    security: {
      sessionSecret: secret(env, "SESSION_SECRET", production, 32),
      credentialsMasterKey: secret(env, "CREDENTIALS_MASTER_KEY", production, 32),
      credentialsMasterKeyVersion: text(env, "CREDENTIALS_MASTER_KEY_VERSION", "v1"),
      evidenceDownloadSigningKey: secret(env, "EVIDENCE_DOWNLOAD_SIGNING_KEY", production, 32),
      releaseProbeSigningKey: secret(
        env,
        "RELEASE_PROBE_SIGNING_KEY",
        production && target === "api",
        32,
      ),
      crawlerServiceToken: secret(env, "CRAWLER_SERVICE_TOKEN", production && target === "api", 32),
    },
    providerAdapters: {
      healthMonitorEnabled: text(env, "PROVIDER_HEALTH_MONITOR_ENABLED", "true") === "true",
      healthMonitorPollMs: integer(env, "PROVIDER_HEALTH_MONITOR_POLL_MS", 1000, 1000, 60000),
      healthMonitorIntervalMs: integer(
        env,
        "PROVIDER_HEALTH_MONITOR_INTERVAL_MS",
        300000,
        60000,
        86400000,
      ),
      amazonPublicRecoveryEnabled:
        text(env, "AMAZON_PUBLIC_AUTO_RECOVERY_ENABLED", "true") === "true",
      amazonHandoffRecoveryEnabled:
        text(env, "AMAZON_PUBLIC_HANDOFF_RECOVERY_ENABLED", "false") === "true",
      amazonPublicRecoveryPollMs: integer(
        env,
        "AMAZON_PUBLIC_AUTO_RECOVERY_POLL_MS",
        60000,
        1000,
        3600000,
      ),
      amazonPublicRecoveryCooldownMs: integer(
        env,
        "AMAZON_PUBLIC_AUTO_RECOVERY_COOLDOWN_MS",
        300000,
        1000,
        86400000,
      ),
      publicRssRecoveryEnabled: text(env, "PUBLIC_RSS_AUTO_RECOVERY_ENABLED", "true") === "true",
      publicRssRecoveryPollMs: integer(
        env,
        "PUBLIC_RSS_AUTO_RECOVERY_POLL_MS",
        60000,
        1000,
        3600000,
      ),
      publicRssRecoveryCooldownMs: integer(
        env,
        "PUBLIC_RSS_AUTO_RECOVERY_COOLDOWN_MS",
        300000,
        1000,
        86400000,
      ),
      amazonBrowserProfileId,
      amazonPublicDeliveryPostalCode,
      amazonBrowserNavigationTransport: text(
        env,
        "AMAZON_PUBLIC_BROWSER_NAVIGATION_TRANSPORT",
        "browser",
      ) as "browser" | "request",
      amazonBrowserNavigationTimeoutMs: integer(
        env,
        "AMAZON_PUBLIC_BROWSER_NAVIGATION_TIMEOUT_MS",
        60000,
        1000,
        120000,
      ),
      lan1688RecoveryEnabled: text(env, "LAN_1688_AUTO_RECOVERY_ENABLED", "true") === "true",
      lan1688RecoveryPollMs: integer(env, "LAN_1688_AUTO_RECOVERY_POLL_MS", 60000, 1000, 3600000),
      lan1688RecoveryCooldownMs: integer(
        env,
        "LAN_1688_AUTO_RECOVERY_COOLDOWN_MS",
        300000,
        1000,
        86400000,
      ),
      lan1688Token: text(env, "LAN_1688_TOKEN"),
      lan1688TimeoutMs: integer(env, "LAN_1688_TIMEOUT_MS", 45000, 1000, 60000),
      healthTimeoutMs: integer(env, "PROVIDER_ADAPTER_HEALTH_TIMEOUT_MS", 10000, 100, 120000),
      maxResponseBytes: integer(
        env,
        "PROVIDER_ADAPTER_MAX_RESPONSE_BYTES",
        5242880,
        1024,
        100000000,
      ),
      maxItemsPerBatch: integer(env, "PROVIDER_ADAPTER_MAX_ITEMS_PER_BATCH", 500, 1, 5000),
      ...(configuredProviderProxy ? { proxy: configuredProviderProxy } : {}),
    },
    playwright: {
      browser: "chromium" as const,
      ...(playwrightExecutablePath ? { executablePath: playwrightExecutablePath } : {}),
      headless: text(env, "PLAYWRIGHT_HEADLESS", "true") === "true",
      navigationTimeoutMs: integer(env, "PLAYWRIGHT_NAVIGATION_TIMEOUT_MS", 30000, 1000, 120000),
      actionTimeoutMs: integer(env, "PLAYWRIGHT_ACTION_TIMEOUT_MS", 10000, 500, 60000),
      runTimeoutSeconds: integer(env, "PLAYWRIGHT_RUN_TIMEOUT_SECONDS", 180, 10, 600),
      maxPages: integer(env, "PLAYWRIGHT_MAX_PAGES", 10, 1, 100),
      maxScrolls: integer(env, "PLAYWRIGHT_MAX_SCROLLS", 20, 0, 100),
      maxDetails: integer(env, "PLAYWRIGHT_MAX_DETAILS", 20, 0, 100),
      maxArchiveBytes: integer(
        env,
        "PLAYWRIGHT_PROFILE_ARCHIVE_MAX_BYTES",
        104857600,
        1024,
        1073741824,
      ),
      maxExtractedBytes: integer(
        env,
        "PLAYWRIGHT_PROFILE_EXTRACTED_MAX_BYTES",
        524288000,
        1024,
        2147483647,
      ),
      maxArchiveFiles: integer(env, "PLAYWRIGHT_PROFILE_MAX_FILES", 5000, 1, 50000),
    },
    auth: {
      argon2MemoryKib: integer(env, "AUTH_ARGON2_MEMORY_KIB", 19456, 19456, 1048576),
      argon2TimeCost: integer(env, "AUTH_ARGON2_TIME_COST", 2, 2, 20),
      argon2Parallelism: integer(env, "AUTH_ARGON2_PARALLELISM", 1, 1, 16),
      passwordMinLength: integer(env, "AUTH_PASSWORD_MIN_LENGTH", 12, 8, 128),
      passwordMaxLength: integer(env, "AUTH_PASSWORD_MAX_LENGTH", 128, 12, 1024),
      sessionTtlMinutes: integer(env, "AUTH_SESSION_TTL_MINUTES", 43200, 5, 43200),
      actionTokenTtlMinutes: integer(env, "AUTH_ACTION_TOKEN_TTL_MINUTES", 15, 5, 1440),
      maxFailedAttempts: integer(env, "AUTH_MAX_FAILED_ATTEMPTS", 5, 2, 20),
      lockMinutes: integer(env, "AUTH_LOCK_MINUTES", 15, 1, 1440),
      outboxPollMs: integer(env, "AUTH_OUTBOX_POLL_MS", 5000, 1000, 60000),
    },
    authEmail: {
      deliveryMode: authEmailDeliveryMode as "placeholder" | "qq_smtp",
      qqSmtpUsername,
      qqSmtpAuthCode,
      fromName: authEmailFromName,
      timeoutMs: integer(env, "AUTH_EMAIL_TIMEOUT_MS", 15000, 1000, 60000),
    },
    mfa: {
      issuer: text(env, "MFA_ISSUER", "ScoutOps"),
      totpPeriodSeconds: integer(env, "MFA_TOTP_PERIOD_SECONDS", 30, 15, 120),
      totpDigits: integer(env, "MFA_TOTP_DIGITS", 6, 6, 8),
      totpWindow: integer(env, "MFA_TOTP_WINDOW", 1, 0, 2),
      challengeTtlMinutes: integer(env, "MFA_CHALLENGE_TTL_MINUTES", 5, 1, 10),
      maxAttempts: integer(env, "MFA_MAX_ATTEMPTS", 5, 2, 10),
      recoveryCodeCount: integer(env, "MFA_RECOVERY_CODE_COUNT", 8, 4, 20),
    },
    identity: {
      workerId: text(env, "WORKER_ID", "worker-local"),
      crawlerId: text(env, "CRAWLER_ID", "crawler-local"),
      crawlerActorId: text(env, "CRAWLER_ACTOR_ID"),
    },
    runtime: {
      workerHeartbeatMs: integer(env, "WORKER_HEARTBEAT_MS", 30000, 5000, 60000),
      crawlerHeartbeatSeconds: integer(env, "CRAWLER_HEARTBEAT_SECONDS", 30, 5, 60),
      workerMaxConcurrency: integer(env, "WORKER_MAX_CONCURRENCY", 4, 1, 32),
      workerSchedulerTickMs: integer(env, "WORKER_SCHEDULER_TICK_MS", 250, 100, 5000),
      workerSchedulerStateFile: text(
        env,
        "WORKER_SCHEDULER_STATE_FILE",
        "./runtime/worker-scheduler.json",
      ),
      workerSchedulerStaleAfterMs:
        integer(env, "WORKER_SCHEDULER_STALE_AFTER_SECONDS", 90, 15, 600) * 1000,
    },
    runtimeTopology: {
      mode: text(env, "RUNTIME_TOPOLOGY_MODE", "single_host") as "single_host",
      nodeId: text(env, "RUNTIME_NODE_ID", "api-primary"),
      hostId: text(env, "RUNTIME_HOST_ID", "huizhou-single-host"),
      region: text(env, "RUNTIME_NODE_REGION", "惠州"),
      zone: text(env, "RUNTIME_NODE_ZONE", "primary"),
      heartbeatMs: integer(env, "RUNTIME_NODE_HEARTBEAT_MS", 30000, 5000, 60000),
      staleAfterMs: integer(env, "RUNTIME_NODE_STALE_AFTER_SECONDS", 90, 30, 600) * 1000,
      restartAlertThreshold: integer(env, "BACKEND_RESTART_CIRCUIT_THRESHOLD", 5, 2, 50),
      healthProbeIntervalMs: integer(env, "RUNTIME_HEALTH_PROBE_INTERVAL_MS", 30000, 10000, 300000),
      healthProbeTimeoutMs: integer(env, "RUNTIME_HEALTH_PROBE_TIMEOUT_MS", 5000, 500, 30000),
      healthProbeWindowMinutes: integer(env, "RUNTIME_HEALTH_PROBE_WINDOW_MINUTES", 60, 5, 1440),
      healthProbeRetentionHours: integer(env, "RUNTIME_HEALTH_PROBE_RETENTION_HOURS", 72, 1, 720),
      supervisorStateFile: text(env, "BACKEND_SUPERVISOR_STATE_FILE"),
      productionEvidenceFile: text(
        env,
        "SINGLE_SERVER_PRODUCTION_EVIDENCE_FILE",
        "./.artifacts/verification/m08-01-single-server-production-evidence.json",
      ),
    },
    collectionTasks: {
      pollMs: integer(env, "COLLECTION_TASK_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "COLLECTION_TASK_LEASE_SECONDS", 120, 30, 3600),
    },
    automaticSources: {
      pollMs: integer(env, "AUTOMATIC_SOURCE_SCHEDULER_POLL_MS", 30000, 5000, 300000),
      batchSize: integer(env, "AUTOMATIC_SOURCE_BATCH_SIZE", 16, 1, 100),
      tenantActiveTaskBudget: integer(env, "AUTOMATIC_SOURCE_TENANT_ACTIVE_TASK_BUDGET", 2, 1, 100),
      queueBacklogLimit: integer(env, "AUTOMATIC_SOURCE_QUEUE_BACKLOG_LIMIT", 1000, 1, 100000),
      systemActorId: text(env, "AUTOMATIC_SOURCE_SYSTEM_ACTOR_ID"),
    },
    automaticSelection: {
      pollMs: integer(env, "AUTOMATIC_SELECTION_EVALUATION_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "AUTOMATIC_SELECTION_EVALUATION_LEASE_SECONDS", 120, 30, 3600),
    },
    trends: {
      projectionPollMs: integer(env, "TREND_PROJECTION_POLL_MS", 2000, 250, 60000),
      projectionLeaseSeconds: integer(env, "TREND_PROJECTION_LEASE_SECONDS", 120, 30, 3600),
    },
    opportunities: {
      refreshPollMs: integer(env, "OPPORTUNITY_REFRESH_POLL_MS", 2000, 250, 60000),
      refreshLeaseSeconds: integer(env, "OPPORTUNITY_REFRESH_LEASE_SECONDS", 120, 30, 3600),
    },
    scoring: {
      pollMs: integer(env, "OPPORTUNITY_SCORING_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "OPPORTUNITY_SCORING_LEASE_SECONDS", 120, 30, 3600),
    },
    profit: {
      pollMs: integer(env, "PROFIT_CALCULATION_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "PROFIT_CALCULATION_LEASE_SECONDS", 120, 30, 3600),
    },
    competitorMonitor: {
      pollMs: integer(env, "COMPETITOR_MONITOR_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "COMPETITOR_MONITOR_LEASE_SECONDS", 120, 30, 3600),
      refreshIntervalSeconds: integer(
        env,
        "COMPETITOR_REFRESH_INTERVAL_SECONDS",
        3600,
        300,
        604800,
      ),
    },
    sourcing: {
      pollMs: integer(env, "SOURCING_PROJECTION_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "SOURCING_PROJECTION_LEASE_SECONDS", 120, 30, 3600),
    },
    businessTasks: {
      pollMs: integer(env, "BUSINESS_TASK_PROJECTION_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "BUSINESS_TASK_PROJECTION_LEASE_SECONDS", 120, 30, 3600),
    },
    approvals: {
      escalationPollMs: integer(env, "APPROVAL_ESCALATION_POLL_MS", 2000, 250, 60000),
      escalationLeaseSeconds: integer(env, "APPROVAL_ESCALATION_LEASE_SECONDS", 120, 30, 3600),
    },
    notifications: {
      outboxPollMs: integer(env, "NOTIFICATION_OUTBOX_POLL_MS", 2000, 250, 60000),
      outboxLeaseSeconds: integer(env, "NOTIFICATION_OUTBOX_LEASE_SECONDS", 120, 30, 3600),
      retryLimit: integer(env, "NOTIFICATION_OUTBOX_RETRY_LIMIT", 3, 1, 10),
      emailDeliveryMode: "placeholder" as const,
    },
    realtime: {
      pollMs: integer(env, "REALTIME_POLL_MS", 1000, 250, 10000),
      heartbeatMs: integer(env, "REALTIME_HEARTBEAT_MS", 15000, 5000, 60000),
      replayLimit: integer(env, "REALTIME_REPLAY_LIMIT", 100, 1, 1000),
      maxConnectionSeconds: integer(env, "REALTIME_MAX_CONNECTION_SECONDS", 55, 10, 300),
      maxConnections: integer(env, "REALTIME_MAX_CONNECTIONS", 200, 1, 2000),
    },
    automations: {
      pollMs: integer(env, "AUTOMATION_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "AUTOMATION_LEASE_SECONDS", 120, 30, 3600),
      retryLimit: integer(env, "AUTOMATION_RETRY_LIMIT", 3, 1, 10),
      defaultRateLimit: integer(env, "AUTOMATION_DEFAULT_RATE_LIMIT", 20, 1, 1000),
    },
    reports: {
      pollMs: integer(env, "REPORT_EXPORT_POLL_MS", 2000, 250, 60000),
      leaseSeconds: integer(env, "REPORT_EXPORT_LEASE_SECONDS", 120, 30, 3600),
      retryLimit: integer(env, "REPORT_EXPORT_RETRY_LIMIT", 3, 1, 10),
      exportTtlHours: integer(env, "REPORT_EXPORT_TTL_HOURS", 24, 1, 720),
      maxRows: integer(env, "REPORT_EXPORT_MAX_ROWS", 10000, 1, 100000),
      exportRoot: resolve(process.cwd(), text(env, "REPORT_EXPORT_ROOT", "./data/report-exports")),
    },
    organizationAdmin: {
      invitationTtlHours: integer(env, "ORG_INVITATION_TTL_HOURS", 72, 1, 720),
      tokenDefaultTtlDays: integer(env, "ORG_TOKEN_DEFAULT_TTL_DAYS", 90, 1, 365),
      tokenMaxActive: integer(env, "ORG_TOKEN_MAX_ACTIVE", 20, 1, 200),
    },
    platformDashboard: {
      defaultWindow: text(env, "PLATFORM_DASHBOARD_DEFAULT_WINDOW", "24h") as
        "15m" | "24h" | "7d" | "30d",
      queueWarning: integer(env, "PLATFORM_DASHBOARD_QUEUE_WARNING", 1000, 1, 1000000),
      errorLimit: integer(env, "PLATFORM_DASHBOARD_ERROR_LIMIT", 20, 1, 100),
      apiCoverageReportFile: resolve(
        process.cwd(),
        text(
          env,
          "SCOUTOPS_ACCEPTANCE_API_REPORT_FILE",
          "./.artifacts/verification/production-api-coverage.json",
        ),
      ),
    },
    collectionConsole: {
      recentLimit: integer(env, "COLLECTION_CONSOLE_RECENT_LIMIT", 50, 10, 200),
    },
    securityOperations: {
      defaultWindow: text(env, "SECURITY_OPERATIONS_DEFAULT_WINDOW", "24h") as "24h" | "7d" | "30d",
      recentLimit: integer(env, "SECURITY_OPERATIONS_RECENT_LIMIT", 50, 10, 200),
    },
    openPlatform: {
      clientTtlDays: integer(env, "OPEN_API_CLIENT_TTL_DAYS", 90, 1, 365),
      defaultQuotaPerMinute: integer(env, "OPEN_API_DEFAULT_QUOTA_PER_MINUTE", 60, 1, 10000),
      maxQuotaPerMinute: integer(env, "OPEN_API_MAX_QUOTA_PER_MINUTE", 1000, 1, 10000),
      timestampToleranceSeconds: integer(env, "OPEN_API_TIMESTAMP_TOLERANCE_SECONDS", 300, 30, 900),
      nonceTtlSeconds: integer(env, "OPEN_API_NONCE_TTL_SECONDS", 600, 60, 3600),
      webhookPollMs: integer(env, "WEBHOOK_DELIVERY_POLL_MS", 2000, 250, 60000),
      webhookLeaseSeconds: integer(env, "WEBHOOK_DELIVERY_LEASE_SECONDS", 60, 30, 3600),
      webhookTimeoutMs: integer(env, "WEBHOOK_DELIVERY_TIMEOUT_MS", 10000, 1000, 30000),
    },
    commercial: { recentLimit: integer(env, "COMMERCIAL_RECENT_LIMIT", 100, 10, 500) },
    backupRecovery: {
      primaryRegion: text(env, "BACKUP_PRIMARY_REGION", "惠州"),
      recoveryRegion: text(env, "BACKUP_RECOVERY_REGION", "惠州"),
      rpoMinutes: integer(env, "BACKUP_RPO_MINUTES", 15, 1, 1440),
      rtoMinutes: integer(env, "BACKUP_RTO_MINUTES", 240, 1, 10080),
      maximumDrillAgeDays: integer(env, "BACKUP_MAX_DRILL_AGE_DAYS", 90, 1, 365),
    },
    releaseRollout: {
      minimumObservationSeconds: integer(env, "RELEASE_CANARY_OBSERVE_SECONDS", 1800, 1, 86400),
      maximumEvidenceAgeMinutes: integer(env, "RELEASE_EVIDENCE_MAX_AGE_MINUTES", 30, 1, 1440),
      errorRateStopPercent: integer(env, "RELEASE_5XX_STOP_BASIS_POINTS", 100, 1, 10000) / 100,
      readP95StopMs: integer(env, "RELEASE_READ_P95_STOP_MS", 300, 1, 60000),
      writeP95StopMs: integer(env, "RELEASE_WRITE_P95_STOP_MS", 600, 1, 60000),
      asyncLagStopSeconds: integer(env, "RELEASE_ASYNC_LAG_STOP_SECONDS", 60, 1, 3600),
      probeTimestampToleranceSeconds: integer(
        env,
        "RELEASE_PROBE_TIMESTAMP_TOLERANCE_SECONDS",
        60,
        10,
        300,
      ),
      lockName: text(env, "RELEASE_ROLLOUT_LOCK_NAME", "scoutops:m07-05:release-rollout"),
      sourceLocalSha: text(env, "RELEASE_SOURCE_LOCAL_SHA", text(env, "BUILD_SHA", "development")),
      sourceRemoteSha: text(
        env,
        "RELEASE_SOURCE_REMOTE_SHA",
        text(env, "BUILD_SHA", "development"),
      ),
      sourceRemoteBranch: text(env, "RELEASE_SOURCE_REMOTE_BRANCH", "main"),
      sourceRepository: text(
        env,
        "RELEASE_SOURCE_REPOSITORY",
        "18Mozhi/midou-ai-Product-Selection",
      ),
      sourceMigrationVersion: text(env, "RELEASE_SOURCE_MIGRATION_VERSION"),
    },
    selectionAcceptance: {
      deadlineMs: integer(env, "SELECTION_ACCEPTANCE_DEADLINE_MS", 180000, 180000, 180000),
    },
    evidence: {
      maxRawBytes: integer(env, "EVIDENCE_MAX_RAW_BYTES", 10485760, 1024, 104857600),
      downloadGrantSeconds: integer(env, "EVIDENCE_DOWNLOAD_GRANT_SECONDS", 120, 1, 300),
    },
  };
  if (base.auth.passwordMaxLength < base.auth.passwordMinLength)
    throw new ConfigError(
      "AUTH_PASSWORD_MAX_LENGTH",
      "must be greater than or equal to AUTH_PASSWORD_MIN_LENGTH",
    );
  if (!["15m", "24h", "7d", "30d"].includes(base.platformDashboard.defaultWindow))
    throw new ConfigError("PLATFORM_DASHBOARD_DEFAULT_WINDOW", "must be 15m, 24h, 7d or 30d");
  if (!["24h", "7d", "30d"].includes(base.securityOperations.defaultWindow))
    throw new ConfigError("SECURITY_OPERATIONS_DEFAULT_WINDOW", "must be 24h, 7d or 30d");
  if (base.openPlatform.defaultQuotaPerMinute > base.openPlatform.maxQuotaPerMinute)
    throw new ConfigError(
      "OPEN_API_DEFAULT_QUOTA_PER_MINUTE",
      "must not exceed OPEN_API_MAX_QUOTA_PER_MINUTE",
    );
  if (base.runtimeTopology.mode !== "single_host")
    throw new ConfigError("RUNTIME_TOPOLOGY_MODE", "must be single_host");
  if (
    base.runtimeTopology.healthProbeWindowMinutes >
    base.runtimeTopology.healthProbeRetentionHours * 60
  )
    throw new ConfigError(
      "RUNTIME_HEALTH_PROBE_WINDOW_MINUTES",
      "must not exceed RUNTIME_HEALTH_PROBE_RETENTION_HOURS",
    );
  if (base.redisResilience.memoryWarningBasisPoints >= base.redisResilience.memoryStopBasisPoints)
    throw new ConfigError(
      "REDIS_MEMORY_WARNING_PERCENT",
      "must be less than REDIS_MEMORY_STOP_PERCENT",
    );
  if (
    base.redisResilience.connectionWarningBasisPoints >=
    base.redisResilience.connectionStopBasisPoints
  )
    throw new ConfigError(
      "REDIS_CONNECTION_WARNING_PERCENT",
      "must be less than REDIS_CONNECTION_STOP_PERCENT",
    );
  if (
    base.mysqlResilience.connectionWarningBasisPoints >=
    base.mysqlResilience.connectionStopBasisPoints
  )
    throw new ConfigError(
      "MYSQL_CONNECTION_WARNING_PERCENT",
      "must be less than MYSQL_CONNECTION_STOP_PERCENT",
    );
  if (base.mysqlResilience.dataWarningBasisPoints >= base.mysqlResilience.dataStopBasisPoints)
    throw new ConfigError(
      "MYSQL_DATA_WARNING_PERCENT",
      "must be less than MYSQL_DATA_STOP_PERCENT",
    );
  if (base.mysqlResilience.slowQueryWarningPerMinute >= base.mysqlResilience.slowQueryStopPerMinute)
    throw new ConfigError(
      "MYSQL_SLOW_QUERY_WARNING_PER_MINUTE",
      "must be less than MYSQL_SLOW_QUERY_STOP_PER_MINUTE",
    );
  if (base.fileResilience.usageWarningBasisPoints >= base.fileResilience.usageStopBasisPoints)
    throw new ConfigError(
      "FILE_STORAGE_WARNING_PERCENT",
      "must be less than FILE_STORAGE_STOP_PERCENT",
    );
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/.test(base.runtimeTopology.nodeId))
    throw new ConfigError("RUNTIME_NODE_ID", "must be a stable 2-80 character identifier");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/.test(base.runtimeTopology.hostId))
    throw new ConfigError("RUNTIME_HOST_ID", "must be a stable 2-80 character identifier");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,79}$/.test(base.runtimeTopology.zone))
    throw new ConfigError("RUNTIME_NODE_ZONE", "must be a stable 2-80 character identifier");
  if (production && (!env.RUNTIME_NODE_ID?.trim() || !env.RUNTIME_HOST_ID?.trim()))
    throw new ConfigError(
      "RUNTIME_NODE_ID",
      "and RUNTIME_HOST_ID are required in single-host production",
    );
  if (
    production &&
    target === "api" &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      base.identity.crawlerActorId,
    )
  )
    throw new ConfigError(
      "CRAWLER_ACTOR_ID",
      "must be the UUID of the dedicated crawler service user in production",
    );
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(base.security.credentialsMasterKeyVersion))
    throw new ConfigError(
      "CREDENTIALS_MASTER_KEY_VERSION",
      "must contain only letters, numbers, dot, underscore or hyphen",
    );
  if (!["true", "false"].includes(text(env, "PLAYWRIGHT_HEADLESS", "true")))
    throw new ConfigError("PLAYWRIGHT_HEADLESS", "must be true or false");
  if (!["true", "false"].includes(text(env, "AMAZON_PUBLIC_HANDOFF_RECOVERY_ENABLED", "false")))
    throw new ConfigError("AMAZON_PUBLIC_HANDOFF_RECOVERY_ENABLED", "must be true or false");
  if (
    !["browser", "request"].includes(
      text(env, "AMAZON_PUBLIC_BROWSER_NAVIGATION_TRANSPORT", "browser"),
    )
  )
    throw new ConfigError(
      "AMAZON_PUBLIC_BROWSER_NAVIGATION_TRANSPORT",
      "must be browser or request",
    );
  if (text(env, "NOTIFICATION_EMAIL_DELIVERY_MODE", "placeholder") !== "placeholder")
    throw new ConfigError(
      "NOTIFICATION_EMAIL_DELIVERY_MODE",
      "must be placeholder until a real provider contract is configured",
    );
  const safe = {
    ...base,
    database: { ...base.database, password: Boolean(base.database.password) },
    redis: { ...base.redis, password: Boolean(base.redis.password) },
    ai: { ...base.ai, apiKey: Boolean(base.ai.apiKey) },
    authEmail: {
      ...base.authEmail,
      qqSmtpAuthCode: Boolean(base.authEmail.qqSmtpAuthCode),
    },
    security: {
      sessionSecret: Boolean(base.security.sessionSecret),
      credentialsMasterKey: Boolean(base.security.credentialsMasterKey),
      credentialsMasterKeyVersion: base.security.credentialsMasterKeyVersion,
      evidenceDownloadSigningKey: Boolean(base.security.evidenceDownloadSigningKey),
      releaseProbeSigningKey: Boolean(base.security.releaseProbeSigningKey),
      crawlerServiceToken: Boolean(base.security.crawlerServiceToken),
    },
    providerAdapters: {
      ...base.providerAdapters,
      lan1688Token: Boolean(base.providerAdapters.lan1688Token),
      ...(base.providerAdapters.proxy
        ? {
            proxy: {
              ...base.providerAdapters.proxy,
              username: Boolean(base.providerAdapters.proxy.username),
              password: Boolean(base.providerAdapters.proxy.password),
            },
          }
        : {}),
    },
  };
  return {
    ...base,
    configFingerprint: createHash("sha256").update(JSON.stringify(safe)).digest("hex"),
  };
}

export function loadPlatformSeedConfig(env: NodeJS.ProcessEnv = process.env): PlatformSeedConfig {
  const email = text(env, "PLATFORM_ADMIN_SEED_EMAIL").toLowerCase(),
    password = env.PLATFORM_ADMIN_SEED_PASSWORD ?? "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new ConfigError("PLATFORM_ADMIN_SEED_EMAIL", "must be a valid email");
  if (password.length < 12 || password.length > 1024)
    throw new ConfigError("PLATFORM_ADMIN_SEED_PASSWORD", "must contain 12 to 1024 characters");
  return { email, password };
}
