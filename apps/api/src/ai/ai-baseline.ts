import {
  AI_ROUTE_REVISION,
  DEFAULT_AI_PROVIDER,
  MEGASEEK_BACKGROUND_DEGRADE_RATIO,
  MEGASEEK_BACKGROUND_STOP_RATIO,
  MEGASEEK_DAILY_GROUP,
  MEGASEEK_DAILY_TOKEN_LIMIT,
  MEGASEEK_HARD_RPM_LIMIT,
  MEGASEEK_MAX_CONCURRENCY,
  MEGASEEK_MODEL,
  MEGASEEK_RPM_LIMIT,
  extendedAiScopesEnabled,
  megaseekBackgroundRpmLimit,
} from "./ai-config.js";
import { readAiOpsSwitches, type AiOpsSwitches } from "./ai-ops-switches.js";
import {
  providerConfigurationStatuses,
  type ProviderConfigurationStatus,
} from "./ai-provider-registry.js";
import { providerOrder } from "./ai-router.js";

export type OutboundAiEntrypoint = {
  id: string;
  layer: "api_public" | "api_internal" | "api_service" | "worker_queue";
  entry: string;
  gatewayMethod: string;
  task: string;
  dataClass: "public_market" | "restricted_local_only";
  notes: string;
};

export const OUTBOUND_AI_ENTRYPOINTS: readonly OutboundAiEntrypoint[] = [
  {
    id: "api_read_item",
    layer: "api_public",
    entry: "POST /ai/items/:id/read -> AiSystemService.readItem",
    gatewayMethod: "ProductAiService.execute(product_identification)",
    task: "complex_analysis",
    dataClass: "public_market",
    notes: "Public marketplace listing facts only; images stripped on text-only MegaSeek.",
  },
  {
    id: "api_chat",
    layer: "api_public",
    entry: "POST /ai/chat -> AiSystemService.chat",
    gatewayMethod: "AiGatewayService.executeJson",
    task: "assistant_chat",
    dataClass: "public_market",
    notes: "Anonymous/public market context only; private activity/ledger/messages stripped and hard-guarded.",
  },
  {
    id: "api_image_analysis",
    layer: "api_internal",
    entry: "POST /ai/image-analysis -> AiSystemService.analyzeImages",
    gatewayMethod: "ProductAiService.execute(image_analysis)",
    task: "image_analysis",
    dataClass: "public_market",
    notes: "Requires verified item image URLs and vision-capable provider; deferred when MegaSeek-only.",
  },
  {
    id: "api_internal_execute",
    layer: "api_internal",
    entry: "POST /ai/internal/execute -> AiController.executeInternal",
    gatewayMethod: "AiGatewayService.executeJson",
    task: "dynamic_whitelisted",
    dataClass: "public_market",
    notes: "Worker internal token required; passes K02 egress guard and K05 global admission.",
  },
  {
    id: "api_internal_product_execute",
    layer: "api_internal",
    entry: "POST /ai/internal/product/execute -> AiController.executeProductInternal",
    gatewayMethod: "ProductAiService.execute",
    task: "product_ai_operation",
    dataClass: "public_market",
    notes: "Worker internal token required; used by classification, china-market matching, procurement review.",
  },
  {
    id: "api_internal_filler",
    layer: "api_internal",
    entry: "POST /ai/internal/filler/run -> AiFillerService.runFillerCycle",
    gatewayMethod: "ProductAiService.execute / AiGatewayService.executeJson",
    task: "backfill|deep_analysis|duplicate_detection|market_content",
    dataClass: "public_market",
    notes: "Background idle filler; respects AI_BACKGROUND_DISABLED, AI_ADOPT_DISABLED, AI_SPRINT_DISABLED, 80%/95% gates.",
  },
  {
    id: "api_analysis_translate",
    layer: "api_service",
    entry: "POST /analysis/translate -> AnalysisService.translate",
    gatewayMethod: "ProductAiService.execute(translation)",
    task: "translation",
    dataClass: "public_market",
    notes: "Batch title translation; content-hash idempotent and excludes price fields.",
  },
  {
    id: "api_analysis_item",
    layer: "api_service",
    entry: "GET /analysis/item/:id -> AnalysisService.itemTranslation",
    gatewayMethod: "ProductAiService.execute(translation)",
    task: "translation",
    dataClass: "public_market",
    notes: "Detail + sourceData field translation; respects manual locks and input digest.",
  },
  {
    id: "api_analysis_price_judgement",
    layer: "api_service",
    entry: "AnalysisService.marketAnalysis",
    gatewayMethod: "ProductAiService.execute(price_judgement)",
    task: "market_analysis",
    dataClass: "public_market",
    notes: "Deterministic tie-break only; rule engine remains authoritative when AI unavailable.",
  },
  {
    id: "api_analysis_seller",
    layer: "api_service",
    entry: "AnalysisService.sellerAnalysis",
    gatewayMethod: "AiGatewayService.executeJson",
    task: "seller_analysis",
    dataClass: "public_market",
    notes: "Public seller catalogue facts only; falls back to deterministic template.",
  },
  {
    id: "api_negotiation_script",
    layer: "api_service",
    entry: "NegotiationScriptService.scriptForGroup",
    gatewayMethod: "AiGatewayService.executeJson",
    task: "bundle_negotiation",
    dataClass: "public_market",
    notes: "Draft JP/ZH script only; never auto-sends; falls back to local deterministic template.",
  },
  {
    id: "api_logistics_predict",
    layer: "api_service",
    entry: "LogisticsService.predictItem",
    gatewayMethod: "ProductAiService.execute(image_analysis)",
    task: "image_analysis",
    dataClass: "public_market",
    notes: "Public listing text & verified listing images only (purchaseAmount stripped by K02).",
  },
  {
    id: "api_logistics_explain",
    layer: "api_service",
    entry: "LogisticsService.plan",
    gatewayMethod: "AiGatewayService.executeJson",
    task: "logistics_analysis",
    dataClass: "restricted_local_only",
    notes: "Private logistics/profit context blocked from external egress by K02; deterministic plan always returned.",
  },
  {
    id: "api_refresh_memory",
    layer: "api_internal",
    entry: "POST /ai/internal/refresh-memory -> AiSystemService.refreshOperationalMemory",
    gatewayMethod: "AiGatewayService.executeJson",
    task: "market_analysis",
    dataClass: "restricted_local_only",
    notes: "Private purchase/favorite aggregates blocked from external egress by K02; SQL snapshots still run locally.",
  },
  {
    id: "worker_title_translation",
    layer: "worker_queue",
    entry: "BullMQ title-translation -> processTitleTranslation",
    gatewayMethod: "POST /analysis/translate",
    task: "translation",
    dataClass: "public_market",
    notes: "Guarded by AutomaticAiGuard + Redis semaphore + TITLE_TRANSLATION_RPM.",
  },
  {
    id: "worker_detail_translation",
    layer: "worker_queue",
    entry: "BullMQ item-detail-translation -> processDetailTranslation",
    gatewayMethod: "GET /analysis/item/:id",
    task: "translation",
    dataClass: "public_market",
    notes: "Guarded by AutomaticAiGuard + Redis semaphore + DETAIL_TRANSLATION_RPM.",
  },
  {
    id: "worker_image_classification",
    layer: "worker_queue",
    entry: "BullMQ image-classification -> processClassification",
    gatewayMethod: "POST /ai/internal/product/execute",
    task: "classification|image_analysis",
    dataClass: "public_market",
    notes: "Guarded by AutomaticAiGuard + IMAGE_CLASSIFICATION_RPM; vision deferred when MegaSeek-only.",
  },
  {
    id: "worker_ai_filler",
    layer: "worker_queue",
    entry: "BullMQ ai-filler -> processAiFiller",
    gatewayMethod: "POST /ai/internal/filler/run",
    task: "filler",
    dataClass: "public_market",
    notes: "Controlled by AI_FILLER_ENABLED, AI_BACKGROUND_DISABLED, AI_FILLER_RPM, AI_FILLER_CONCURRENCY.",
  },
  {
    id: "worker_market_intel",
    layer: "worker_queue",
    entry: "BullMQ market-intel-refresh -> processMarketIntel",
    gatewayMethod: "POST /ai/internal/execute",
    task: "translation",
    dataClass: "public_market",
    notes: "Public market news/forum translation.",
  },
  {
    id: "worker_china_market_ai",
    layer: "worker_queue",
    entry: "BullMQ china-market-comparison -> china-market/ai.ts",
    gatewayMethod: "POST /ai/internal/product/execute",
    task: "classification|cross_validation",
    dataClass: "public_market",
    notes: "Disabled by default (CHINA_MARKET_COMPARISON_ENABLED=false); deterministic matching works without AI.",
  },
];

export type PrimaryIdleReason =
  | "egress_kill_switch"
  | "provider_unconfigured"
  | "quota_exhausted"
  | "provider_cooldown"
  | "data_policy_blocked"
  | "vision_deferred_only"
  | "background_disabled"
  | "empty_supply"
  | "cache_saturated"
  | "rate_or_concurrency_limited"
  | "active_utilization";

export type IdleReasonInput = {
  egressDisabled: boolean;
  backgroundDisabled: boolean;
  providerConfigured: boolean;
  dailyUsedTokens: number;
  dailyTokenLimit: number;
  providerInCooldown: boolean;
  eligibleBacklogCount: number;
  attempted24h: number;
  succeeded24h: number;
  cached24h: number;
  visionDeferred24h: number;
  dataPolicyBlocked24h: number;
  rateOrConcurrencyErrors24h: number;
};

/**
 * Assigns one mutually-exclusive primary idle reason for 24h utilization diagnostics (K01).
 */
export function classifyPrimaryIdleReason(
  input: IdleReasonInput,
): PrimaryIdleReason {
  if (input.egressDisabled) return "egress_kill_switch";
  if (!input.providerConfigured) return "provider_unconfigured";
  if (
    input.dailyTokenLimit > 0 &&
    input.dailyUsedTokens >= input.dailyTokenLimit
  )
    return "quota_exhausted";
  if (input.providerInCooldown && input.succeeded24h === 0)
    return "provider_cooldown";
  if (input.dataPolicyBlocked24h > 0 && input.succeeded24h === 0)
    return "data_policy_blocked";
  if (input.visionDeferred24h > 0 && input.succeeded24h === 0)
    return "vision_deferred_only";
  if (input.backgroundDisabled && input.succeeded24h === 0)
    return "background_disabled";
  if (input.eligibleBacklogCount <= 0 && input.succeeded24h === 0) {
    return input.cached24h > 0 ? "cache_saturated" : "empty_supply";
  }
  if (
    input.cached24h > 0 &&
    input.attempted24h > 0 &&
    input.cached24h / input.attempted24h >= 0.9 &&
    input.succeeded24h === 0
  ) {
    return "cache_saturated";
  }
  if (input.rateOrConcurrencyErrors24h > 0)
    return "rate_or_concurrency_limited";
  if (input.providerInCooldown) return "provider_cooldown";
  return "active_utilization";
}

function intEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
) {
  const parsed = Number(env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export type RuntimeBaselineSummary = {
  generatedAt: string;
  runtimeSha: string;
  nodeEnv: string;
  routeRevision: string;
  defaultProvider: string;
  primaryModel: string;
  providerOrder: string[];
  configSources: string[];
  configConflicts: string[];
  providers: ProviderConfigurationStatus[];
  switches: AiOpsSwitches;
  limits: {
    dailyTokenLimit: number;
    hardRpmLimit: number;
    gatewayTotalRpmLimit: number;
    gatewayBackgroundRpmLimit: number;
    globalMaxConcurrency: number;
    backgroundMaxConcurrency: number;
    backgroundDegradeRatio: number;
    backgroundStopRatio: number;
    backgroundCooldownMs: number;
    workerQueueRpm: {
      imageClassification: number;
      titleTranslation: number;
      detailTranslation: number;
      aiFiller: number;
      chinaComparison: number;
    };
    batchSizes: {
      titleTranslation: number;
      detailTranslation: number;
      fillerBackfill: number;
      fillerDeepAnalysis: number;
      fillerDuplicateGroup: number;
    };
    backgroundModelTimeoutMs: number;
    backgroundModelTimeoutCeilingMs: number;
    gatewayDeadlineMs: number;
    extendedScopesEnabled: boolean;
    redisUrlConfigured: boolean;
  };
  cooldownTriggerPoints: readonly string[];
  knownBottlenecks: readonly string[];
  outboundEntrypoints: readonly OutboundAiEntrypoint[];
};

/**
 * Produces a secret-free operational baseline summary for K01 auditing.
 * Never includes raw API keys, tokens, or credential prefixes.
 */
export function buildRuntimeBaselineSummary(
  env: Record<string, string | undefined> = process.env,
  now = new Date(),
): RuntimeBaselineSummary {
  const switches = readAiOpsSwitches(env);
  const providers = providerConfigurationStatuses();
  const configConflicts: string[] = [];

  if (
    env.MEGASEEK_PRIVATE_DATA_AUTHORIZED?.trim().toLowerCase() === "true"
  ) {
    configConflicts.push(
      "MEGASEEK_PRIVATE_DATA_AUTHORIZED=true is ignored: K02 hard-blocks private data on external egress",
    );
  }
  if (env.ZHIPU_PRIVATE_DATA_AUTHORIZED?.trim().toLowerCase() === "true") {
    configConflicts.push(
      "ZHIPU_PRIVATE_DATA_AUTHORIZED=true is ignored for external egress under K02 hard isolation",
    );
  }
  if (env.AI_ALLOW_PAID_MODELS?.trim().toLowerCase() === "true") {
    configConflicts.push(
      "AI_ALLOW_PAID_MODELS=true detected: verify free-only policy compliance",
    );
  }
  if (
    env.AI_GLOBAL_ADMISSION_REDIS_REQUIRED?.trim().toLowerCase() === "true" &&
    !env.REDIS_URL?.trim()
  ) {
    configConflicts.push(
      "AI_GLOBAL_ADMISSION_REDIS_REQUIRED=true but REDIS_URL is empty: external AI dispatch will fail closed",
    );
  }

  const configuredDaily = intEnv(
    env,
    "MEGASEEK_DAILY_TOKEN_LIMIT",
    MEGASEEK_DAILY_TOKEN_LIMIT,
  );
  const dailyTokenLimit = Math.min(configuredDaily, MEGASEEK_DAILY_TOKEN_LIMIT);

  const runtimeSha =
    env.GIT_SHA?.trim() ||
    env.RENDER_GIT_COMMIT?.trim() ||
    env.SOURCE_COMMIT?.trim() ||
    env.APP_GIT_SHA?.trim() ||
    "unknown";

  const configSources = [
    "process.env",
    ...(env.NODE_ENV ? [`NODE_ENV=${env.NODE_ENV}`] : []),
    ...(env.RENDER ? ["render.yaml"] : ["infrastructure/docker-compose.yml"]),
  ];

  return {
    generatedAt: now.toISOString(),
    runtimeSha,
    nodeEnv: env.NODE_ENV?.trim() || "development",
    routeRevision: AI_ROUTE_REVISION,
    defaultProvider: DEFAULT_AI_PROVIDER,
    primaryModel: MEGASEEK_MODEL,
    providerOrder: providerOrder(),
    configSources,
    configConflicts,
    providers,
    switches,
    limits: {
      dailyTokenLimit,
      hardRpmLimit: MEGASEEK_HARD_RPM_LIMIT,
      gatewayTotalRpmLimit: MEGASEEK_RPM_LIMIT,
      gatewayBackgroundRpmLimit: megaseekBackgroundRpmLimit(env),
      globalMaxConcurrency: MEGASEEK_MAX_CONCURRENCY,
      backgroundMaxConcurrency: switches.backgroundMaxConcurrency,
      backgroundDegradeRatio: MEGASEEK_BACKGROUND_DEGRADE_RATIO,
      backgroundStopRatio: MEGASEEK_BACKGROUND_STOP_RATIO,
      backgroundCooldownMs: intEnv(env, "BACKGROUND_AI_COOLDOWN_MS", 600_000),
      workerQueueRpm: {
        imageClassification: intEnv(env, "IMAGE_CLASSIFICATION_RPM", 2),
        titleTranslation: intEnv(env, "TITLE_TRANSLATION_RPM", 3),
        detailTranslation: intEnv(env, "DETAIL_TRANSLATION_RPM", 2),
        aiFiller: Math.min(intEnv(env, "AI_FILLER_RPM", 9), 9),
        chinaComparison: Math.min(intEnv(env, "XIANYU_COMPARISON_RPM", 1), 10),
      },
      batchSizes: {
        titleTranslation: intEnv(env, "TITLE_TRANSLATION_BATCH_SIZE", 60),
        detailTranslation: intEnv(env, "DETAIL_TRANSLATION_BATCH_SIZE", 8),
        fillerBackfill: intEnv(env, "AI_FILLER_BACKFILL_BATCH_SIZE", 14),
        fillerDeepAnalysis: intEnv(
          env,
          "AI_FILLER_DEEP_ANALYSIS_BATCH_SIZE",
          14,
        ),
        fillerDuplicateGroup: intEnv(
          env,
          "AI_FILLER_DUPLICATE_GROUP_BATCH_SIZE",
          16,
        ),
      },
      backgroundModelTimeoutMs: intEnv(
        env,
        "AI_BACKGROUND_MODEL_TIMEOUT_MS",
        120_000,
      ),
      backgroundModelTimeoutCeilingMs: intEnv(
        env,
        "AI_BACKGROUND_MODEL_TIMEOUT_CEILING_MS",
        180_000,
      ),
      gatewayDeadlineMs: intEnv(env, "AI_GATEWAY_DEADLINE_MS", 240_000),
      extendedScopesEnabled: extendedAiScopesEnabled(),
      redisUrlConfigured: Boolean(env.REDIS_URL?.trim()),
    },
    cooldownTriggerPoints: [
      "workers/crawlers/src/background-ai-guard.ts:outageReason (HTTP 401/402/403/408/429/5xx or SHARED_OUTAGE_CODES -> pause default 600000ms or Retry-After)",
      "workers/crawlers/src/background-ai-guard.ts:transportFailure (network/timeout/abort -> pause default 600000ms)",
      "apps/api/src/ai/ai-gateway.service.ts:responseError (429 rate_limit -> Retry-After+jitter; 429 insufficient_quota -> lock until x-quota-reset/UTC midnight; 5xx -> AI_PROVIDER_5XX_COOLDOWN_MS)",
      "workers/crawlers/src/ai-filler.processor.ts (AI_BACKGROUND_QUOTA_STOPPED -> pause until quotaResetAt; no_pending_filler_work -> AI_FILLER_IDLE_BACKOFF_MS)",
    ],
    knownBottlenecks: [
      "BACKGROUND_AI_MAX_CONCURRENCY defaults to 2 (reserves >=1 of MegaSeek's 3 slots for realtime; may borrow 3rd slot when AI_IDLE_SLOT_BORROW_ENABLED=true and 60s realtime-idle + 15m 429-free; rollbackable via env)",
      "BACKGROUND_AI_COOLDOWN_MS default 600000ms cools all background workers on shared outage",
      "Per-queue BullMQ limiters (title=3, detail=2, image=2, filler<=9) and global 9 RPM / 8 BG RPM (rollbackable to 7) / <=3 in-flight ceiling",
      "Vision-only tasks (image_analysis) defer when only text-only MegaSeek is active",
    ],
    outboundEntrypoints: OUTBOUND_AI_ENTRYPOINTS,
  };
}

export type UsageFunnel24h = {
  windowHours: 24;
  since: string;
  generatedAt: string;
  eligibleBacklogCount: number;
  attempted: number;
  cached: number;
  succeeded: number;
  failed: number;
  running: number;
  totalTokensSettled: number;
  totalTokensUncertain: number;
  successRate: number | null;
  byStatus: Record<string, number>;
  byTask: Record<
    string,
    { requests: number; tokens: number; inputTokens: number; outputTokens: number }
  >;
  byErrorCode: Record<string, number>;
  primaryIdleReason: PrimaryIdleReason;
};

type FunnelPrismaLike = {
  aiRun?: {
    groupBy?: (args: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
  };
  aiProviderState?: {
    findMany?: (args: Record<string, unknown>) => Promise<Array<{ provider: string; cooldownUntil?: Date | null; lastErrorCode?: string | null }>>;
  };
  item?: {
    count?: (args: Record<string, unknown>) => Promise<number>;
  };
};

export async function buildUsageFunnel24h(
  prisma: FunnelPrismaLike,
  options: {
    now?: Date;
    providerConfigured: boolean;
    dailyUsedTokens: number;
    dailyTokenLimit: number;
    env?: Record<string, string | undefined>;
  },
): Promise<UsageFunnel24h> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - 24 * 60 * 60_000);
  const switches = readAiOpsSwitches(options.env);

  const [statusRows, taskRows, errorRows, providerStates, eligibleBacklogCount] =
    await Promise.all([
      typeof prisma.aiRun?.groupBy === "function"
        ? prisma.aiRun
            .groupBy({
              by: ["status"],
              where: { startedAt: { gte: since } },
              _count: { _all: true },
              _sum: {
                quotaReservation: true,
                inputTokens: true,
                outputTokens: true,
              },
            })
            .catch(() => [])
        : Promise.resolve([]),
      typeof prisma.aiRun?.groupBy === "function"
        ? prisma.aiRun
            .groupBy({
              by: ["task"],
              where: { startedAt: { gte: since }, quotaGroup: MEGASEEK_DAILY_GROUP },
              _count: { _all: true },
              _sum: {
                quotaReservation: true,
                inputTokens: true,
                outputTokens: true,
              },
            })
            .catch(() => [])
        : Promise.resolve([]),
      typeof prisma.aiRun?.groupBy === "function"
        ? prisma.aiRun
            .groupBy({
              by: ["errorCode"],
              where: { startedAt: { gte: since }, errorCode: { not: null } },
              _count: { _all: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
      typeof prisma.aiProviderState?.findMany === "function"
        ? prisma.aiProviderState
            .findMany({
              select: { provider: true, cooldownUntil: true, lastErrorCode: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
      typeof prisma.item?.count === "function"
        ? prisma.item
            .count({
              where: {
                archivedAt: null,
                deletedAt: null,
                ignored: false,
                purchaseRecord: null,
                status: { in: ["active", "unknown"] },
                OR: [{ titleZh: null }, { titleZh: "" }],
              },
            })
            .catch(() => 0)
        : Promise.resolve(0),
    ]);

  const byStatus: Record<string, number> = {};
  let totalTokensSettled = 0;
  let totalTokensUncertain = 0;
  for (const row of statusRows) {
    const status = String(row.status ?? "unknown");
    const count = Number((row._count as { _all?: number } | undefined)?._all ?? 0);
    byStatus[status] = count;
    const sum = row._sum as
      | { inputTokens?: number | null; outputTokens?: number | null; quotaReservation?: number | null }
      | undefined;
    const inTok = Number(sum?.inputTokens ?? 0);
    const outTok = Number(sum?.outputTokens ?? 0);
    const reserved = Number(sum?.quotaReservation ?? 0);
    if (status === "succeeded") {
      totalTokensSettled += inTok + outTok > 0 ? inTok + outTok : reserved;
    } else if (status === "failed") {
      const measured = inTok + outTok;
      if (measured > 0) {
        const settledPart = Math.min(reserved, measured);
        totalTokensSettled += settledPart;
        totalTokensUncertain += Math.max(0, reserved - settledPart);
      } else {
        totalTokensUncertain += reserved;
      }
    }
  }

  const byTask: UsageFunnel24h["byTask"] = {};
  for (const row of taskRows) {
    const task = String(row.task ?? "unknown");
    const sum = row._sum as
      | { quotaReservation?: number | null; inputTokens?: number | null; outputTokens?: number | null }
      | undefined;
    byTask[task] = {
      requests: Number((row._count as { _all?: number } | undefined)?._all ?? 0),
      tokens: Number(sum?.quotaReservation ?? 0),
      inputTokens: Number(sum?.inputTokens ?? 0),
      outputTokens: Number(sum?.outputTokens ?? 0),
    };
  }

  const byErrorCode: Record<string, number> = {};
  for (const row of errorRows) {
    if (typeof row.errorCode === "string" && row.errorCode) {
      byErrorCode[row.errorCode] = Number(
        (row._count as { _all?: number } | undefined)?._all ?? 0,
      );
    }
  }

  const cached = byStatus.cached ?? 0;
  const succeeded = byStatus.succeeded ?? 0;
  const failed = byStatus.failed ?? 0;
  const running = byStatus.running ?? 0;
  const attempted = cached + succeeded + failed + running;
  const upstreamAttempts = succeeded + failed;
  const successRate =
    upstreamAttempts > 0
      ? Number((succeeded / upstreamAttempts).toFixed(4))
      : null;
  const providerInCooldown = providerStates.some(
    (state) => Boolean(state.cooldownUntil && state.cooldownUntil > now),
  );
  const rateOrConcurrencyErrors24h =
    (byErrorCode.RATE_LIMIT ?? 0) +
    (byErrorCode.GATEWAY_DEADLINE ?? 0) +
    (byErrorCode.AI_ADMISSION_REDIS_UNAVAILABLE ?? 0);
  const visionDeferred24h =
    (byErrorCode.AI_VISION_DEFERRED ?? 0) +
    (byErrorCode.MODEL_CAPABILITY ?? 0);
  const dataPolicyBlocked24h =
    byErrorCode.AI_GATEWAY_DATA_POLICY_BLOCKED ?? 0;

  const primaryIdleReason = classifyPrimaryIdleReason({
    egressDisabled: switches.egressDisabled,
    backgroundDisabled: switches.backgroundDisabled,
    providerConfigured: options.providerConfigured,
    dailyUsedTokens: options.dailyUsedTokens,
    dailyTokenLimit: options.dailyTokenLimit,
    providerInCooldown,
    eligibleBacklogCount,
    attempted24h: attempted,
    succeeded24h: succeeded,
    cached24h: cached,
    visionDeferred24h,
    dataPolicyBlocked24h,
    rateOrConcurrencyErrors24h,
  });

  return {
    windowHours: 24,
    since: since.toISOString(),
    generatedAt: now.toISOString(),
    eligibleBacklogCount,
    attempted,
    cached,
    succeeded,
    failed,
    running,
    totalTokensSettled,
    totalTokensUncertain,
    successRate,
    byStatus,
    byTask,
    byErrorCode,
    primaryIdleReason,
  };
}
